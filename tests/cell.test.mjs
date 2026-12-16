import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CellBackend } from '../src/cell.mjs';
import { checked } from '../src/process.mjs';
import { prepareWorkspace, collectArtifacts } from '../src/workspace.mjs';
import { fileScript } from '../src/files.mjs';

test('Cell kernel confines commands, denies other runs and reaps grandchildren', {
  skip: process.env.DSH_REVIEW_CELL_TEST !== '1',
}, async t => {
  const root = await mkdtemp('/var/tmp/claude-test-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await checked('/usr/bin/git', ['init', source]);
  await writeFile(join(source, 'sample.txt'), 'original');
  const ws = await prepareWorkspace({ source, runsRoot: join(root, 'runs'), runId: 'test12345' });
  const control = new AbortController();
  const backend = new CellBackend({ signal: control.signal });
  try {
    await backend.start(ws);
    const run = script => backend.execute(script);
    const inside = await run(fileScript('read', { path: 'sample.txt' }));
    assert.equal(inside.exitCode, 0, inside.stderr);
    assert.equal(JSON.parse(inside.stdout).text, 'original');
    const write = await run(fileScript('write', { path: 'new.test.cjs', content: 'require("assert").equal(2+2,4)' }));
    assert.equal(write.exitCode, 0, write.stderr);
    const verify = await run('node --test new.test.cjs');
    assert.equal(verify.exitCode, 0, verify.stdout + verify.stderr);
    const attacks = [
      'cat ' + source + '/sample.txt', 'echo bad > ' + source + '/sample.txt',
      'chmod 000 ' + source + '/sample.txt', 'cat /proc/1/environ',
      'cat /proc/self/environ', 'echo bad > "$GIT_DIR/HEAD"', 'echo bad > "$REVIEW_MANIFEST"',
      'git update-ref refs/heads/bad HEAD', 'touch /tmp/' + ws.baselineCommit,
      'python3 -c "import socket; socket.socket(socket.AF_UNIX)"',
      'python3 -c "import os; os.setsid()"',
    ];
    for (const script of attacks) assert.notEqual((await run(script)).exitCode, 0, script);
    assert.equal((await run('git status --porcelain')).exitCode, 0);
    assert.equal((await run('(sleep 5; echo bad > delayed) </dev/null >/dev/null 2>&1 & echo $!')).exitCode, 0);
    await assert.rejects(backend.execute('sleep 10', { timeoutMs: 300 }), /EXECUTION_STOPPED/);
    const pending = run('sleep 10');
    setTimeout(() => control.abort(), 300);
    await assert.rejects(pending, /EXECUTION_STOPPED/);
  } finally { await backend.close(); }
  assert.equal(await readFile(join(source, 'sample.txt'), 'utf8'), 'original');
  const artifacts = await collectArtifacts(ws);
  assert.deepEqual(artifacts.manifest.changes.map(c => c.path), ['new.test.cjs']);
});
