import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Config } from '../index.mjs';
import { resolveConfig } from '../src/manager.mjs';
import { POLICY, installPolicy, needsReminder, taskAnchor } from '../src/policy.mjs';
import { reserveRound, finishRound } from '../src/rounds.mjs';

test('policy defaults to one round, operators may lower the ceiling or disable guidance', () => {
  assert.deepEqual(Config({}).reviewPolicy, POLICY);
  assert.equal(Config({ reviewPolicy: { enabled: false } }).reviewPolicy.maxRounds, 3);
  for (const reviewPolicy of [{ defaultRounds: 2 }, { maxRounds: 4 }, { maxReminders: 2 }, { enabled: 1 }, { autoPay: true }]) {
    assert.throws(() => resolveConfig({ reviewPolicy }), /INVALID_REVIEW_POLICY/);
  }
  for (const policy of [{ enabled: false }, { maxReminders: 0 }, { remindBeforeStop: false }]) {
    let sections = 0;
    installPolicy({ systemPrompt: { section() { sections++; } } }, { ...POLICY, ...policy });
    assert.equal(sections, policy.enabled === false ? 0 : 1);
  }
});

test('reminder counts source edits only and notices small high-risk edits', () => {
  const change = path => ({ path, added: 1, deleted: 0 });
  assert.equal(needsReminder(['docs/auth.js', 'test/privacy.js', 'security.test.js', 'README.md', 'dist/auth.js'].map(change)), false);
  assert.equal(needsReminder(['src/auth.ts'].map(change)), true);
  assert.equal(needsReminder(['a.ts','b.ts','c.ts','d.ts'].map(change)), false);
  assert.equal(needsReminder(['a.ts','b.ts','c.ts','d.ts','e.ts'].map(change)), true);
  assert.equal(needsReminder([{ path: 'a.c', added: 100, deleted: 150 }]), true);
});

test('only lead gets instructions and at most one steer, including across reload', () => {
  const hooks = {}, messages = [], jobs = [];
  let section, summary, goal;
  const ctx = {
    on(name, fn) { hooks[name] = fn; },
    systemPrompt: { section(s) { section = s; } },
    get: name => ({ workspaceChanges: { summary: () => summary }, goals: { get: () => goal } })[name],
    jobs: { list: () => jobs }, sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
  };
  const session = { id: 'lead', header: {}, deriveMessages: () => messages };
  const agent = { session, inbox: { nextStep: [] }, steer: m => messages.push(m) };
  const stop = () => hooks['agent/turn-stopping']({ agent, turn: 1, signal: new AbortController().signal });
  const change = () => hooks['session/event'](session, { type: 'workspace/changes', data: { turn: 1 }, seq: 2 });
  installPolicy(ctx, POLICY);
  assert.match(section.text({ session }), /Default 1 round, hard maximum 3/);
  for (const header of [{ origin: 'subagent' }, { delegationDepth: 1 }]) {
    assert.equal(section.text({ session: { header } }), '');
  }
  change(); stop();
  summary = { files: [{ path: 'auth.py', added: 1, deleted: 0 }] };
  jobs.push({ status: 'running' }); stop(); jobs.pop();
  assert.equal(messages.length, 0);
  goal = { phase: 'active', id: 'goal' };
  const key = taskAnchor(ctx, agent);
  stop(); stop();
  assert.equal(messages.length, 1);
  messages.push({ source: { kind: 'user' }, id: 'new' });
  assert.equal(taskAnchor(ctx, agent), key);
  installPolicy(ctx, POLICY); change(); stop();
  assert.equal(messages.length, 2);
  goal.phase = 'complete';
  assert.notEqual(taskAnchor(ctx, agent), key);
  messages.push({ source: { kind: 'model' }, content: [{ type: 'tool-call', name: 'claude_review' }] });
  stop();
  assert.equal(messages.length, 3);
});

function ledger(t, maxRounds = 3) {
  const artifacts = fileURLToPath(new URL('./artifacts/', import.meta.url));
  mkdirSync(artifacts, { recursive: true });
  const runsRoot = mkdtempSync(join(artifacts, 'rounds-'));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const config = resolveConfig({ runsRoot, reviewPolicy: { maxRounds } });
  function start(sha, reason, anchor = 'a', base = 'head') {
    const runId = randomUUID();
    const workspace = { sourceFingerprint: { base }, manifest: { files: [{ path: 'a.js', sha256: sha }] } };
    const task = reserveRound({ runId, config, source: '/source', workspace, anchor, followUpReason: reason });
    return { task, runId };
  }
  function finish(run, verdict = 'FAIL', quota = false) {
    return finishRound(runsRoot, { ...run, result: { verdict }, status: quota ? 'failed' : 'completed',
      usage: { complete: !quota, estimatedUsd: quota ? null : 0.00002, requests: 1, totalTokens: 10 } }, quota);
  }
  return { runsRoot, start, finish };
}

test('rounds persist across new sessions, rephrasing and commits under one goal', t => {
  const { start, finish } = ledger(t);
  const a = start('1');
  assert.throws(() => start('2'), /ALREADY_RUNNING/);
  finish(a);
  assert.throws(() => start('1', 'changed brief', 'new user'), /DUPLICATE/);
  assert.throws(() => start('2'), /REASON_REQUIRED/);
  const b = start('2', 'fixed defect', 'new user');
  assert.equal(b.task.taskId, a.task.taskId);
  assert.equal(finish(b, 'NOT VERIFIED').totalTokens, 20);
  const c = start('2', 'unblocked test', 'new user', 'commit');
  assert.equal(c.task.remainingRounds, 0);
  assert.equal(finish(c).estimatedUsd, 0.00006);
  assert.throws(() => start('3', 'fourth', 'other session', 'commit'), /ROUND_LIMIT/);
  assert.equal(start('4', undefined, 'different task', 'new commit').task.round, 1);
});

test('pass, quota, operator limits and unsafe ledger paths stop further dispatch', t => {
  const pass = ledger(t);
  pass.finish(pass.start('1'), 'PASS');
  assert.throws(() => pass.start('2', 'speculation'), /ALREADY_PASSED/);
  const quota = ledger(t);
  assert.equal(quota.finish(quota.start('1'), null, true).estimatedUsd, null);
  assert.throws(() => quota.start('2', 'retry'), /QUOTA_EXHAUSTED/);
  const one = ledger(t, 1);
  one.finish(one.start('1'));
  assert.throws(() => one.start('2', 'retry'), /ROUND_LIMIT/);
  const unsafe = ledger(t);
  const file = join(unsafe.runsRoot, 'other');
  writeFileSync(file, 'secret');
  symlinkSync(file, join(unsafe.runsRoot, '.review-policy.sqlite'));
  assert.throws(() => unsafe.start('1'), /ELOOP/);
});
