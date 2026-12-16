// Executed in the DSH source root, never in the inspected repository.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm, realpath, mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Include from '@deepseek-ai/cordis-plugin-include';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import { Context } from '@deepseek-ai/cordis';
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit';
import { MockAdapter, textResponse, toolCallResponse } from './packages/core/agent-loop/tests/mock-adapter.ts';
import Subagents from '@deepseek-ai/dsh-subagent';
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import Approval from '@deepseek-ai/dsh-user-approval';
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import * as JobTools from './packages/jobs/tool-jobs/src/index.ts';
import Jobs from './packages/jobs/jobs-local/src/index.ts';
import * as ToolFs from '@deepseek-ai/dsh-tool-fs';

const plugin = await import(pathToFileURL(process.env.REVIEW_PLUGIN).href);
const ctx = new Context();
const root = await realpath(await mkdtemp(join(tmpdir(), 'native-review-')));
const source = join(root, 'sample');
const runsRoot = join(root, 'reviews');
const live = process.env.REVIEW_LIVE === 'sonnet';
const model = 'claude-sonnet-5-5';
try {
  await mkdir(source);
  execFileSync('/usr/bin/git', ['init', '-q', source]);
  const code = 'module.exports = (x, limit) => x >= limit ? limit - 1 : x;\n';
  await writeFile(join(source, 'cap.cjs'), code);
  const fixture = join(process.cwd(), 'packages/subagent/subagent/tests/fixtures/activation-presets');
  ctx.baseUrl = pathToFileURL(fixture).href + '/';
  await ctx.plugin(Loader);
  ctx.loader.builtins.include = Include;
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true });
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' });
  await ctx.plugin(Approval, { policy: 'never' });
  await ctx.plugin(AgentLoop, { agents: [] });
  await ctx.plugin(Persistence, { root: join(root, 'sessions') });
  await ctx.plugin(Subagents);
  await ctx.plugin(Spawn, { providerName: 'spawn' });
  await ctx.plugin(AgentPresets, { default: 'coding' });
  await ctx.agentPresets.register({ id: 'coding', plugins: [{ name: pathToFileURL(join(fixture, 'plugins/preset-tool.js')).href, config: { tool: 'parent_only' } }] });
  await ctx.plugin(ToolFs);
  await ctx.plugin(Jobs);
  await ctx.plugin(JobTools, { completionDelivery: 'quiet', inlineOutputBytes: 0 });
  const script = [];
  const adapter = new MockAdapter(script, { efforts: [{ id: 'low', name: 'Low' }] });
  if (live) {
    const { default: Credentials } = await import('@deepseek-ai/dsh-credentials-local');
    const pi = await import('@deepseek-ai/dsh-llm-pi-ai');
    await ctx.plugin(Credentials, { dshHome: '/state/dsh', watch: false });
    await ctx.plugin(pi, { providers: { 'litellm-anthropic': {
      api: 'anthropic-messages', apiKeyEnv: 'LITELLM_ANTHROPIC_API_KEY', baseURL: 'http://litellm:4000',
      retryPolicy: { mode: 'normal', maxRetries: 0 },
      models: [{ id: model, name: model, contextWindow: 1000000, maxTokens: 128000, reasoningEfforts: { low: 'low' } }],
    } } });
  } else ctx.llm.registerAdapter(['litellm-anthropic'], adapter);
  await ctx.plugin(plugin, { runsRoot, ...(process.env.DSH_REVIEW_TEST_IMAGE ? { image: process.env.DSH_REVIEW_TEST_IMAGE } : {}), effort: 'low', maxTurns: 4, maxBudgetUsd: 0.10, timeoutMs: 90000 });
  const { agent: parent } = await ctx.agents.create({ sessionId: 'test-parent', agentOptions: { provider: 'mock', model: 'parent' },
    meta: { cwd: source }, setup: async sub => void await ctx.agentPresets.mount(sub, 'coding') });
  setSandboxMode(parent.session, 'danger-full-access');
  const tool = ctx.tools.get('claude_review', parent);
  assert.ok(tool);
  const command = 'cat "$REVIEW_MANIFEST"; cat cap.cjs; node -e "const cap=require(\'./cap.cjs\'); for(const x of [5,10,15]) console.log(x,cap(x,10))"';
  const start = () => tool.execute({
    source, instructions: 'Verify cap.cjs returns min(x,limit). Use exactly one review_exec with this script: ' + command +
      '. Then immediately submit structured_output in English, with its executionId in executionIds, under 150 words.',
  }, { agent: parent, signal: new AbortController().signal, callId: 'call', rootCallId: 'call' });
  const settled = new Map();
  ctx.jobs.events.subscribe({ owners: 'scope' }, event => {
    if (event.type === 'settled') settled.set(event.job.id, event.job.status);
  });
  const collect = async ticket => {
    // jobs.wait() suppresses owner notification intentionally. Observe instead.
    const deadline = Date.now() + 100000;
    while (!settled.has(ticket.jobId) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    if (settled.get(ticket.jobId) === 'completed') {
      assert.ok(parent.inbox.nextStep.some(m => m.source.kind === 'tool-jobs'), 'owner notification missing');
    }
    const { text: result, job } = await ctx.tools.get('job_output', parent).execute({ job_id: ticket.jobId },
      { agent: parent, signal: new AbortController().signal });
    assert.ok(result, job.detail);
    const parsed = JSON.parse(result);
    console.log(parsed.childId, parsed.status, parsed.verdict, parsed.usage);
    if (!live && parsed.status !== 'completed') console.log(parsed.summary);
    return parsed;
  };
  if (!live) script.push(toolCallResponse('verify', 'review_exec', { script: command }), opts => {
    const result = JSON.parse(opts.messages.at(-1).content[0].text);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /10 9/);
    return toolCallResponse('finish', 'structured_output', {
      summary: 'Wrong boundary', gaps: '', remainingChanges: '', hypotheses: '',
      contracts: [{ contract: 'cap', expected: '10', observed: '9', status: 'FAIL', evidence: 'node exit 0', executionIds: [result.executionId] }],
    });
  });
  const ticket = await start();
  await assert.rejects(start(), /ALREADY_RUNNING/);
  const result = await collect(ticket);
  assert.equal(result.status, 'completed', result.summary);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.sourceUnchanged, true);
  assert.equal(await readFile(join(source, 'cap.cjs'), 'utf8'), code);
  assert.equal(ctx.sandboxPolicy.resolve({ session: parent.session }).mode, 'danger-full-access');
  assert.match(await readFile(result.reportPath, 'utf8'), /Reviewer verdict FAIL/);
  const ledger = JSON.parse(await readFile(result.usagePath, 'utf8'));
  assert.ok(ledger.complete && ledger.metered >= 2 && ledger.totalTokens > 0);
  assert.equal(ledger.totalTokens, result.usage.totalTokens);
  if (!live) {
    assert.equal(ledger.totalTokens, 30);
    assert.equal(adapter.requests[0].model, model);
    assert.deepEqual(adapter.requests[0].tools.map(t => t.name).sort(), ['review_exec','review_read','review_write','structured_output']);
    script.push(textResponse('OK'));
    const unstructured = await collect(await start());
    assert.equal(unstructured.status, 'failed');
    assert.equal(unstructured.usage.totalTokens, 12);
    assert.notEqual(result.childId, unstructured.childId);
    script.push('hang');
    const pending = await start();
    const deadline = Date.now() + 15000;
    while (adapter.requests.length < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(adapter.requests.length, 4);
    const kill = ctx.tools.get('job_kill', parent);
    await kill.execute({ job_id: pending.jobId }, { agent: parent, signal: new AbortController().signal });
    const cancelled = await collect(pending);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.usage.complete, false);
    assert.equal(cancelled.usage.requests, 1);
    assert.equal(cancelled.usage.metered, 0);
    assert.equal(cancelled.usage.estimatedUsd, null);
    assert.equal(JSON.parse(await readFile(cancelled.usagePath, 'utf8')).complete, false);
  }
  console.log('Native job lifecycle passed');
} finally {
  await ctx.fiber.dispose();
  await rm(root, { recursive: true, force: true });
}
