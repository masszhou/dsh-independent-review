import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { executeReview, resolveConfig, safeEvent } from '../src/manager.mjs';
import { apply, Config } from '../index.mjs';

const artifacts = fileURLToPath(new URL('./artifacts/', import.meta.url));
async function setup() {
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, 'manager-'));
  const source = path.join(root, 'source');
  const runRoot = path.join(root, 'runs', 'run12345');
  await mkdir(source); await mkdir(runRoot, { recursive: true });
  const calls = [];
  const workspace = { runRoot, baselineCommit: 'a'.repeat(40), manifest: { files: [] }, sourceFingerprint: { digest: 'before', base: 'head' } };
  return { root, source, runRoot, calls, workspace, dependencies: {
    prepareWorkspace: async () => { calls.push('prepare'); return workspace; },
    backend: { start: async () => { calls.push('start'); return { backend: 'fake' }; }, close: async () => { calls.push('close'); } },
    runClaude: async () => { calls.push('model'); return { text: 'mock review', models: ['claude-sonnet-5-5'] }; },
    collectArtifacts: async () => { calls.push('collect'); return { patchPath: 'mock.patch' }; },
    fingerprintSource: async () => ({ digest: 'before', base: 'head' }),
  } };
}

test('config limits and diagnostics fail closed', () => {
  for (const key of ['maxTurns', 'timeoutMs', 'maxBudgetUsd']) assert.throws(() => resolveConfig({ [key]: -1 }));
  assert.throws(() => resolveConfig({ runsRoot: 'relative' }));
  assert.throws(() => resolveConfig({ maxTurns: 1.5 }));
  assert.throws(() => resolveConfig({ model: 'sonnet' }));
  assert.match(JSON.stringify(safeEvent({ message: 'sk-ant-abcdefghijklmnop' })), /REDACTED/);
  assert.equal(safeEvent({ stage: 'a', text: 'x'.repeat(9000) }).truncated, true);
});

test('profile effort defaults to high and rejects unknown values', () => {
  assert.equal(Config({}).effort, 'high');
  assert.equal(resolveConfig().effort, 'high');
  for (const effort of ['low', 'medium', 'high']) {
    assert.equal(Config({ effort }).effort, effort);
    assert.equal(resolveConfig({ effort }).effort, effort);
  }
  assert.throws(() => Config({ effort: 'extreme' }));
  assert.throws(() => resolveConfig({ effort: 'extreme' }), /INVALID_REVIEW_EFFORT/);
});

test('manager forwards the profile model and effort and records the request', async () => {
  const f = await setup();
  const model = 'claude-opus-5-5';
  const effort = 'medium';
  f.dependencies.runClaude = async input => {
    assert.equal(input.config.model, model);
    assert.equal(input.config.effort, effort);
    return { text: 'mock review' };
  };
  const result = await executeReview({ anchor: 'unit', source: f.source, instructions: 'review', runId: 'run12345', config: { runsRoot: path.join(f.root, 'runs'), model, effort }, dependencies: f.dependencies });
  assert.equal(result.status, 'completed', result.summary);
  assert.equal(result.requestedModel, model);
  assert.equal(result.requestedEffort, effort);
  const report = JSON.parse(await readFile(result.evidencePath, 'utf8'));
  assert.equal(report.requestedEffort, effort);
});

test('manager always quiesces before collecting, preserves source observation', async () => {
  const f = await setup();
  const result = await executeReview({ anchor: 'unit', source: f.source, instructions: 'review', runId: 'run12345', config: { runsRoot: path.join(f.root, 'runs') }, dependencies: f.dependencies });
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.calls, ['prepare', 'start', 'model', 'close', 'collect']);
  assert.equal(result.sourceUnchanged, true);
  const report = JSON.parse(await readFile(result.evidencePath, 'utf8'));
  assert.equal(report.result.text, 'mock review');
});

test('cleanup uncertainty prevents collection and successful result', async () => {
  const f = await setup();
  f.dependencies.backend.close = async () => { throw new Error('CONTAINER_CLEANUP_UNKNOWN'); };
  const result = await executeReview({ anchor: 'unit', source: f.source, instructions: 'review', runId: 'run12345', config: { runsRoot: path.join(f.root, 'runs') }, dependencies: f.dependencies });
  assert.equal(result.status, 'cleanup-unknown');
  assert.equal(f.calls.includes('collect'), false);
});

test('model failure still retains artifacts and does not reset concurrent source changes', async () => {
  const f = await setup();
  f.dependencies.runClaude = async () => { throw new Error('CLAUDE_MODEL_MISMATCH'); };
  f.dependencies.fingerprintSource = async () => ({ digest: 'concurrent' });
  const result = await executeReview({ anchor: 'unit', source: f.source, instructions: 'review', runId: 'run12345', config: { runsRoot: path.join(f.root, 'runs') }, dependencies: f.dependencies });
  assert.equal(result.status, 'failed');
  assert.equal(result.sourceUnchanged, false);
  assert.ok(f.calls.includes('collect'));
});

test('plugin rejects restricted parents and explicit cwd/model injection before jobs start', async () => {
  let definition, starts = 0;
  const ctx = { on() {}, systemPrompt: { section() {} }, agentPresets: { register: async () => () => {} }, effect: fn => fn(), tools: { register: def => { definition = def; return () => {}; } },
    jobs: { start: () => { starts++; throw new Error('must not start'); } }, subprocess: {}, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) } };
  await apply(ctx);
  const exec = { agent: { id: 'session', session: {} }, signal: new AbortController().signal };
  await assert.rejects(definition.execute({ source: '/source', instructions: 'review' }, exec), /FULL_ACCESS/);
  ctx.sandboxPolicy.resolve = () => ({ mode: 'danger-full-access' });
  await assert.rejects(definition.execute({ source: '/source', instructions: 'review', cwd: '/main' }, exec), /INVALID_REVIEW_ARGUMENTS/);
  await assert.rejects(definition.execute({ source: '/source', instructions: 'review', model: 'other' }, exec), /INVALID_REVIEW_ARGUMENTS/);
  await assert.rejects(definition.execute({ source: '/source', instructions: 'review', effort: 'low' }, exec), /INVALID_REVIEW_ARGUMENTS/);
  assert.equal(starts, 0);
});
