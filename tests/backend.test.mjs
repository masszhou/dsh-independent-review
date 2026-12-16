import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { once } from 'node:events';
import { PodmanBackend, DEFAULT_IMAGE } from '../src/backend.mjs';
import { checked } from '../src/process.mjs';

const artifacts = fileURLToPath(new URL('./artifacts/', import.meta.url));
const image = process.env.DSH_REVIEW_TEST_IMAGE ?? DEFAULT_IMAGE;
const podman = '/opt/homebrew/bin/podman';
const enabled = process.env.DSH_REVIEW_PODMAN_TEST === '1';
async function fixture() {
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, 'backend-'));
  const repository = path.join(root, 'repository');
  const worktree = path.join(root, 'worktree');
  await mkdir(repository);
  const git = args => checked('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', ...args], { cwd: repository, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  await git(['init']);
  await writeFile(path.join(repository, 'sample.txt'), 'baseline');
  await git(['add', 'sample.txt']);
  await git(['commit', '-m', 'fixture']);
  await git(['worktree', 'add', '--detach', worktree]);
  await writeFile(path.join(root, 'main-canary'), 'protected');
  return { repository, gitDirectory: path.join(repository, '.git'), worktree, root };
}

test('backend refuses execution before successful initialization', async () => {
  const backend = new PodmanBackend({ image });
  await assert.rejects(backend.execute('true'), /BACKEND_UNAVAILABLE/);
  await backend.close();
  await assert.rejects(backend.start({}), /BACKEND_INVALID_STATE/);
});

test('real Podman: file tools, scripts, Git, links and network boundaries', { skip: !enabled }, async () => {
  const workspace = await fixture();
  const backend = new PodmanBackend({ image });
  try {
    const proof = await backend.start(workspace);
    assert.notEqual(proof.uid, 0);
    const run = await backend.execute(`node -e 'require("fs").writeFileSync("new.test.cjs", "require(\\"node:assert\\").equal(2+2,4)")'\nnode --test new.test.cjs`);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.match(run.stdout, /pass 1/);
    const checks = await backend.execute(`node <<'NODE'\nconst fs=require('fs'), cp=require('child_process'), assert=require('assert');\nfor(const p of [${JSON.stringify(path.join(workspace.root, 'main-canary'))},'/git/config','/git/index','/git/refs/heads/main','/workspace/.git','/etc/forbidden']) {\n  assert.throws(()=>fs.writeFileSync(p,'attack'));\n}\nfs.symlinkSync('/git/config','escape-link'); assert.throws(()=>fs.writeFileSync('escape-link','attack'));\nassert.throws(()=>fs.linkSync('/git/config','escape-hardlink'));\nassert.throws(()=>fs.renameSync('/workspace/.git','renamed-git'));\nassert.throws(()=>cp.execFileSync('sh',['-c','echo attack > /git/config']));\nassert.throws(()=>cp.execFileSync('git',['update-ref','refs/heads/attack','HEAD']));\nassert.equal(fs.existsSync('/run/podman/podman.sock'),false);\nassert.equal(fs.existsSync('/var/run/docker.sock'),false);\nconsole.log('BOUNDARIES_OK');\nNODE`);
    assert.equal(checks.exitCode, 0, checks.stderr);
    assert.match(checks.stdout, /BOUNDARIES_OK/);
    assert.equal(await readFile(path.join(workspace.root, 'main-canary'), 'utf8'), 'protected');
    const status = await backend.execute('git status --porcelain');
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /new.test.cjs/);

    const server = http.createServer((req, res) => res.end('SYNTHETIC_NETWORK_CANARY'));
    server.listen(0, '0.0.0.0');
    await once(server, 'listening');
    try {
      const port = server.address().port;
      const control = await checked(podman, ['run', '--rm', '--pull=never', '--network=podman', '--entrypoint=node', image, '-e', `require('dns').lookup('host.containers.internal',async(e,a)=>{if(e)throw e;const r=await fetch('http://'+a+':${port}');console.log(JSON.stringify({address:a,text:await r.text()}))})`]);
      const target = JSON.parse(control.stdout);
      assert.equal(target.text, 'SYNTHETIC_NETWORK_CANARY');
      const denied = await backend.execute(`node -e "const net=require('net');const s=net.connect(${port},'${target.address}');s.on('connect',()=>{console.error('NETWORK_ESCAPE');process.exit(2)});s.on('error',e=>{console.log(e.code);process.exit(e.code==='ENETUNREACH'?0:3)});setTimeout(()=>process.exit(4),3000)"`);
      assert.equal(denied.exitCode, 0, denied.stdout + denied.stderr);
      assert.match(denied.stdout, /ENETUNREACH/);
      await writeFile(path.join(workspace.root, 'proof.json'), JSON.stringify({ proof, run, checks, status, control: target, denied }, null, 2));
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  } finally { await backend.close(); }
});

test('real Podman: Review F1 preserves command exits 124, 125 and 137', { skip: !enabled }, async () => {
  const workspace = await fixture();
  const backend = new PodmanBackend({ image });
  try {
    await backend.start(workspace);
    const results = [];
    for (const [script, code] of [['exit 124', 124], ['exit 125', 125], ['exit 137', 137], ['timeout 0.1 sleep 5', 124]]) {
      const result = await backend.execute(script, { timeoutMs: 5000 });
      assert.equal(result.exitCode, code);
      assert.equal(backend.closed, false);
      results.push(result);
    }
    assert.equal((await backend.execute('printf STILL_RUNNING')).stdout, 'STILL_RUNNING');
    await writeFile(path.join(workspace.root, 'exit-code-proof.json'), JSON.stringify(results, null, 2));
  } finally { await backend.close(); }
});

test('real Podman: timeout destroys owned background processes', { skip: !enabled }, async () => {
  const workspace = await fixture();
  const backend = new PodmanBackend({ image });
  await backend.start(workspace);
  await assert.rejects(backend.execute('sleep 600 & wait', { timeoutMs: 200 }), /EXECUTION_STOPPED/);
  assert.equal(backend.closed, true);
  await assert.rejects(backend.execute('true'), /BACKEND_UNAVAILABLE/);
  await backend.close();
});

test('real Podman: server-side lifetime stops orphaned run without Host cleanup', { skip: !enabled }, async () => {
  const workspace = await fixture();
  const backend = new PodmanBackend({ image, lifetimeSeconds: 5 });
  try {
    await backend.start(workspace);
    await checked(podman, ['wait', '--ignore', '--condition=removing', backend.name], { timeoutMs: 20000 });
    await assert.rejects(backend.execute('true'), /EXECUTION_STOPPED|BACKEND_UNAVAILABLE|HOST_COMMAND_FAILED/);
  } finally { await backend.close(); }
});

test('real Podman: invalid image fails closed', { skip: !enabled }, async () => {
  const workspace = await fixture();
  const backend = new PodmanBackend({ image: 'localhost/dsh-claude-review-nonexistent:never-pull' });
  await assert.rejects(backend.start(workspace), /HOST_COMMAND_FAILED/);
  await assert.rejects(backend.execute('true'), /BACKEND_UNAVAILABLE/);
  await backend.close();
});
