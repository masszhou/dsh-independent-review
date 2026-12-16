import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { command } from '../src/process.mjs';
import { executeReview } from '../src/manager.mjs';

const artifacts = fileURLToPath(new URL('./artifacts/', import.meta.url));
async function fixture() {
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, 'review-runtime-'));
  const runRoot = path.join(root, 'runs', 'runtime-review-test');
  await mkdir(runRoot, { recursive: true });
  const workspace = { runRoot, baselineCommit: 'a'.repeat(40), manifest: { files: [] }, sourceFingerprint: { digest: 'before', base: 'head' } };
  const dependencies = { prepareWorkspace: async () => workspace,
    backend: { start: async () => ({}), close: async () => {} },
    runClaude: async () => ({ text: 'ok', models: ['claude-sonnet-5-5'] }),
    collectArtifacts: async () => ({ patchPath: 'p' }),
    fingerprintSource: async () => ({ digest: 'before', base: 'head' }) };
  return { root, source: path.join(root, 'source'), dependencies };
}
const run = (f, config = {}, signal) => executeReview({ anchor: 'unit', source: f.source, instructions: 'review', runId: 'runtime-review-test',
  config: { runsRoot: path.join(f.root, 'runs'), ...config }, dependencies: f.dependencies, signal });

for (const kind of ['changed', 'unverifiable']) {
  test(`Review2 F3: ${kind} source cannot be marked completed`, async () => {
    const f = await fixture();
    f.dependencies.fingerprintSource = async () => { if (kind === 'unverifiable') throw new Error('fixture failure'); return { digest: 'changed' }; };
    const result = await run(f);
    assert.notEqual(result.status, 'completed');
    assert.equal(result.sourceUnchanged, kind === 'changed' ? false : null);
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8'));
    assert.equal(evidence.result.text, 'ok');
    assert.ok(evidence.artifacts);
  });
}

test('Review2 F4: deadline is a timeout rather than user cancellation', async () => {
  const f = await fixture();
  f.dependencies.runClaude = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('CLAUDE_RUN_CANCELLED')), { once: true }));
  const result = await run(f, { timeoutMs: 1000 });
  assert.equal(result.status, 'timed-out');
});

test('Review2 F4 control: explicit user abort remains cancelled', async () => {
  const f = await fixture();
  const controller = new AbortController();
  f.dependencies.runClaude = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('CLAUDE_RUN_CANCELLED')), { once: true });
    controller.abort();
  });
  assert.equal((await run(f, {}, controller.signal)).status, 'cancelled');
});

for (const text of ['漢'.repeat(12000), '\\"\n'.repeat(12000), '🙂'.repeat(12000)]) {
  test(`Review2 F5: bounded complete JSON for ${JSON.stringify(text.slice(0, 4))}`, async () => {
    const f = await fixture();
    f.dependencies.runClaude = async () => ({ text });
    const result = await run(f);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12000);
    assert.equal(result.status, 'completed');
    assert.ok(!result.summary.includes('\uFFFD'));
    assert.equal(JSON.parse(await readFile(result.evidencePath, 'utf8')).result.text, text);
  });
}

test('Review2 F5: oversized artifact metadata moves behind the evidence reference', async () => {
  const f = await fixture();
  f.dependencies.collectArtifacts = async () => ({ filesRoot: 'x'.repeat(20000), patchPath: 'p' });
  const result = await run(f);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12000);
  assert.equal(result.artifacts, null);
  assert.equal(result.detailsOmitted, true);
  assert.equal(JSON.parse(await readFile(result.evidencePath, 'utf8')).artifacts.filesRoot.length, 20000);
});

test('Review2 F6: output decoding preserves characters across stdout and stderr chunks', async () => {
  const script = "const b=Buffer.from('€漢🙂');for(const stream of [process.stdout,process.stderr]){stream.write(b.subarray(0,1));setTimeout(()=>stream.write(b.subarray(1)),100)}";
  const result = await command(process.execPath, ['-e', script]);
  assert.equal(result.stdout, '€漢🙂');
  assert.equal(result.stderr, '€漢🙂');
});

test('Review2 F6: command capture preserves a literal BOM', async () => {
  const result = await command(process.execPath, ['-e', "process.stdout.write('\\uFEFFhello')"]);
  assert.equal(result.stdout, '\uFEFFhello');
});

test('Review2 F6: truncation omits an incomplete terminal UTF-8 character', async () => {
  const result = await command(process.execPath, ['-e', "process.stdout.write('A€B')"], { maxBytes: 3 });
  assert.equal(result.stdout, 'A');
  assert.equal(result.truncated, true);
});
