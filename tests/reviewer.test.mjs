import test from 'node:test';
import assert from 'node:assert/strict';
import { meter } from '../src/usage.mjs';
import { createReviewer, PRESET, validateReport } from '../src/reviewer.mjs';
import { resolveConfig } from '../src/manager.mjs';

const cfg = resolveConfig();
const accept = () => {};
const frames = (...usages) => async function* () {
  for (const usage of usages) yield { type: 'usage', usage };
  yield { type: 'finish', reason: { kind: 'stop' } };
};
const consume = async stream => { for await (const _ of stream) { /* drain */ } };

test('actual two-call cache counters reconcile to gateway without counting cumulative frames twice', async () => {
  const meter1 = meter(cfg.model);
  await consume(meter1.track(frames({ inputTokens: 4, outputTokens: 1 },
    { inputTokens: 4, outputTokens: 147, cacheWriteTokens: 2129, totalTokens: 2280 }), accept));
  await consume(meter1.track(frames({ inputTokens: 2, outputTokens: 479, cacheReadTokens: 2129,
    cacheWriteTokens: 743, totalTokens: 3353 }), accept));
  const result = meter1.snapshot();
  assert.equal(result.requests, 2);
  assert.equal(result.totalTokens, 5633);
  assert.equal(result.estimatedUsd, 0.0136649);
  assert.equal(result.complete, true);
});

test('missing, corrupt and partial usage cannot silently count as free reviews', async () => {
  for (const u of [{ inputTokens: -1, outputTokens: 2 }, { inputTokens: 1, outputTokens: 2, totalTokens: 2 }]) {
    const usage = meter(cfg.model);
    await assert.rejects(consume(usage.track(frames(u), accept)), /TOKEN_USAGE/);
    assert.equal(usage.snapshot().complete, false);
    assert.equal(usage.snapshot().estimatedUsd, null);
  }
  const usage = meter(cfg.model);
  await consume(usage.track(frames({ inputTokens: 1, outputTokens: 2 }), accept));
  await consume(usage.track(frames(), accept));
  assert.equal(usage.snapshot().totalTokens, 3);
  assert.equal(usage.snapshot().metered, 1);
  assert.equal(usage.snapshot().complete, false);
});

const check = { contract: 'A', observed: 'B', expected: 'B', evidence: 'file:1', executionIds: ['a'], status: 'PASS' };
const report = (...contracts) => ({ contracts, summary: 'reviewed' });
const evidence = new Map([['a', { tool: 'review_read', exitCode: 0 }]]);
test('verdict is derived from all checks and limited to observed evidence IDs', () => {
  assert.throws(() => validateReport(report(), evidence));
  assert.throws(() => validateReport(report(check), new Map()), /INVALID_REVIEW_EVIDENCE/);
  for (const bad of [{ tool: 'review_write' }, { tool: 'review_exec', commandStartUncertain: true }]) {
    assert.throws(() => validateReport(report(check), new Map([['a', bad]])), /EVIDENCE_REQUIRED/);
  }
  assert.equal(validateReport(report(check), evidence).verdict, 'PASS');
  const blocked = { ...check, executionIds: [], status: 'NOT VERIFIED' };
  assert.equal(validateReport(report(check, blocked), evidence).verdict, 'NOT VERIFIED');
  assert.equal(validateReport(report(blocked, { ...check, status: 'FAIL' }), evidence).verdict, 'FAIL');
});

function fixture() {
  const hooks = {};
  const ctx = {
    on: (name, fn) => { hooks[name] = fn; },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/copy' }) },
    workingDirectory: { get: () => '/copy' }, approval: { overrideOf: () => 'never' }, subagents: {},
  };
  const names = ['structured_output'];
  const session = { id: 'claude-review-test', header: { agentPreset: PRESET, parentSession: 'parent', origin: 'subagent', isSeeded: false }, append: accept };
  const agent = { session, ctx: { systemPrompt: { section: accept }, tools: {
    register: tool => names.push(tool.name), guard: accept, restrict: mask => assert.deepEqual(mask.allow, []),
  } } };
  const reviewer = createReviewer(ctx);
  const request = () => ({ sessionId: session.id, tools: names.map(name => ({ name })), model: cfg.model, provider: cfg.provider, reasoningEffort: cfg.effort });
  const start = (callback, config = cfg) => {
    ctx.subagents.startActivation = async spec => {
      assert.equal(spec.provider, 'spawn');
      assert.equal(spec.agentPreset, PRESET);
      assert.equal(spec.cwd, '/copy');
      assert.equal(spec.delivery, 'caller');
      hooks['agent/created']({ agent });
      return { result: callback(hooks['llm/stream'], request()), dispose: async () => {} };
    };
    return reviewer({ config, signal: new AbortController().signal, childId: session.id,
      cwd: '/copy', parent: { id: 'parent' }, prompt: 'verify', usage: meter(cfg.model), record: accept });
  };
  return { hooks, ctx, start, agent };
}

test('rejects unsolicited or restored review sessions without affecting unrelated traffic', () => {
  const { hooks, agent } = fixture();
  assert.throws(() => hooks['agent/created']({ agent }), /FRESH_SPAWN/);
  assert.equal(hooks['llm/stream']({ sessionId: 'other' }, () => 'unchanged'), 'unchanged');
  assert.throws(() => hooks['llm/stream']({ sessionId: agent.session.id }, accept), /NOT_ACTIVE/);
});

test('enforces route, tools and child policy before provider I/O', async () => {
  for (const mutate of [
    (_, req) => { req.model = 'other'; }, (_, req) => { req.provider = 'other'; },
    (_, req) => { req.reasoningEffort = 'other'; }, (_, req) => { req.tools.push({ name: 'bash' }); },
    ctx => { ctx.workingDirectory.get = () => '/main'; }, ctx => { ctx.approval.overrideOf = () => 'ask'; },
  ]) {
    const { ctx, start } = fixture();
    let reached = false;
    await assert.rejects(start(async (stream, req) => {
      mutate(ctx, req);
      stream(req, () => { reached = true; });
    }), /MISMATCH/);
    assert.equal(reached, false);
  }
});

test('call and budget limits are checked before the next dispatch', async () => {
  for (const [config, limit] of [[{ maxTurns: 1 }, /TURN_LIMIT/], [{ maxBudgetUsd: 0.01 }, /BUDGET_LIMIT/]]) {
    const { start, hooks } = fixture();
    await assert.rejects(start(async (stream, req) => {
      const headers = new Headers();
      hooks['llm-pi-ai/request-headers'](req, headers, accept);
      assert.equal(headers.get('x-litellm-session-id'), req.sessionId);
      await consume(stream(req, frames({ inputTokens: 10000, outputTokens: 1 })));
      stream(req, () => assert.fail('second dispatch'));
    }, resolveConfig(config)), limit);
  }
});

test('zero usage followed by quota stops reviewer retries and leaves other agents alone', async () => {
  const { start, hooks, agent } = fixture();
  const failure = { code: 'QUOTA' };
  const handle = hooks['agent/request-error'];
  assert.equal(await handle({ agent, failure }, () => 'normal'), 'normal');
  await assert.rejects(start(async (stream, req) => {
    await consume(stream(req, async function* () {
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } };
      yield { type: 'finish', reason: { kind: 'error', failure } };
    }));
    assert.equal(await handle({ agent, failure }, () => assert.fail('unexpected retry')), undefined);
    stream(req, () => assert.fail('second dispatch'));
  }), /QUOTA_EXHAUSTED/);
});
