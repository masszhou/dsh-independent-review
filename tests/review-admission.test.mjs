import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.mjs';

// Adapted from independent Review 1 CX9; no work starts for malformed requests.
test('review F6: validate bounded instructions and absolute source before job admission', async () => {
  let definition, starts = 0;
  const ctx = { on() {}, systemPrompt: { section() {} }, agentPresets: { register: async () => () => {} }, effect: fn => fn(), tools: { register: def => { definition = def; return () => {}; } },
    jobs: { start: () => { starts++; return 'job-1'; } }, subprocess: {}, sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) } };
  await apply(ctx);
  const exec = { agent: { id: 'agent', session: {} }, signal: new AbortController().signal, callId: 'c', rootCallId: 'r' };
  for (const args of [{ source: '/abs', instructions: 'x'.repeat(30001) }, { source: 'relative', instructions: 'x' }, { source: '/abs', instructions: '  ' }, { source: '/' + 'x'.repeat(1000000), instructions: 'x' }, { source: '/' + '漢'.repeat(2000), instructions: 'x' }]) {
    await assert.rejects(definition.execute(args, exec), /INVALID_REVIEW_ARGUMENTS/);
  }
  const args = { source: '/abs', instructions: 'review' };
  for (const extra of [{ followUpReason: ' ' }, { followUpReason: 1 }, { taskId: 'new' }, { round: 1 }]) {
    await assert.rejects(definition.execute({ ...args, ...extra }, exec), /INVALID_REVIEW_ARGUMENTS/);
  }
  exec.agent.session.header = { origin: 'subagent' };
  await assert.rejects(definition.execute(args, exec), /MAIN_AGENT_REQUIRED/);
  assert.equal(starts, 0);
});
