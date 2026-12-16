import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { prepareWorkspace, collectArtifacts, fingerprintSource as observeSource } from '../src/workspace.mjs';

function fingerprintSource(source) {
  return observeSource(source, { scratchRoot: path.join(path.dirname(source), 'fingerprints') });
}

const artifactsRoot = fileURLToPath(new URL('./artifacts/', import.meta.url));
const hash = (data) => createHash('sha256').update(data).digest('hex');
const gitEnv = {
  PATH: '/usr/bin:/bin', HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost',
};
function git(cwd, args, options = {}) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', ...args],
  { cwd, env: gitEnv, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options });
}
async function put(root, relative, content, mode) {
  const target = path.join(root, relative);
  assert.ok(target.startsWith(`${root}${path.sep}`));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, mode ? { mode } : undefined);
  if (mode) await fs.chmod(target, mode);
  return target;
}
async function fixture() {
  await fs.mkdir(artifactsRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(artifactsRoot, 'workspace-'));
  const source = path.join(root, 'source');
  const runsRoot = path.join(root, 'runs');
  await fs.mkdir(source);
  git(source, ['init', '--template=', '--object-format=sha1', '.']);
  await put(source, 'tracked.txt', 'original\n');
  await put(source, 'deleted.txt', 'delete me\n');
  git(source, ['add', '--', 'tracked.txt', 'deleted.txt']);
  git(source, ['commit', '-m', 'synthetic baseline']);
  return { root, source, runsRoot };
}
async function prepare(f, extra = {}) { return prepareWorkspace({ ...f, runId: 'run', ...extra }); }
async function absent(target) { await assert.rejects(fs.lstat(target), { code: 'ENOENT' }); }

// Fixtures are intentionally retained for audit. No test writes outside tests/artifacts/.
test('snapshot captures current tracked bytes, staged changes, deletion, and permitted untracked files', async () => {
  const f = await fixture();
  await put(f.source, 'tracked.txt', 'unstaged current\n');
  await fs.unlink(path.join(f.source, 'deleted.txt'));
  await put(f.source, 'staged.txt', 'index version\n');
  git(f.source, ['add', '--', 'staged.txt']);
  await put(f.source, 'staged.txt', 'worktree version\n');
  await put(f.source, 'tests/new.test.mjs', 'export const test = true;\n');
  await put(f.source, 'tool.sh', '#!/bin/sh\nexit 0\n', 0o755);
  const before = await fingerprintSource(f.source);
  const workspace = await prepare(f);
  assert.equal(await fs.readFile(path.join(workspace.worktree, 'tracked.txt'), 'utf8'), 'unstaged current\n');
  assert.equal(await fs.readFile(path.join(workspace.worktree, 'staged.txt'), 'utf8'), 'worktree version\n');
  await absent(path.join(workspace.worktree, 'deleted.txt'));
  assert.ok(workspace.manifest.deleted.includes('deleted.txt'));
  assert.ok(workspace.manifest.files.some((file) => file.path === 'tests/new.test.mjs'));
  assert.equal(workspace.manifest.files.find((file) => file.path === 'tool.sh').mode, '100755');
  assert.equal(workspace.manifest.sourceObservation.concurrentChangesObserved, false);
  assert.equal((await fingerprintSource(f.source)).digest, before.digest);
  assert.equal(git(workspace.worktree, ['rev-parse', 'HEAD']).trim(), workspace.baselineCommit);
  assert.equal(git(workspace.worktree, ['status', '--porcelain']), '');
  assert.equal(git(workspace.worktree, ['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.equal(git(workspace.worktree, ['remote', '-v']), '');
  assert.notEqual(workspace.baselineCommit, git(f.source, ['rev-parse', 'HEAD']).trim());
  assert.equal((await fs.stat(path.join(workspace.worktree, '.git'))).mode & 0o222, 0);
  assert.equal(path.dirname(workspace.manifestPath), workspace.runRoot);
  assert.deepEqual(workspace.isolation.requiredReadOnlyMounts, [workspace.repository, path.join(workspace.worktree, '.git')]);
  assert.equal(workspace.gitDirectory, workspace.repository);
  assert.equal((await fs.readFile(path.join(workspace.repository, 'worktrees/worktree/commondir'), 'utf8')).trim(), '../..');
  assert.deepEqual(workspace.isolation.containerGitEnvironment, { GIT_DIR: '/git/worktrees/worktree', GIT_WORK_TREE: '/workspace' });
});

for (const [name, attributes, data] of [
  ['CRLF checkout', '* text eol=crlf\n', Buffer.from('line one\nline two\n')],
  ['ident expansion', '* ident\n', Buffer.from('$Id$\n')],
  ['working-tree encoding', '*.txt working-tree-encoding=UTF-16LE\n', Buffer.from('wide text\n', 'utf16le')],
]) {
  test(`snapshot materialization preserves source bytes despite ${name} attributes`, async () => {
    const f = await fixture();
    await put(f.source, '.gitattributes', attributes);
    await put(f.source, 'tracked.txt', data);
    await put(f.source, 'nested/executable.txt', data, 0o755);
    await put(f.source, 'nested/.gitattributes', attributes);
    const sourceBefore = await fingerprintSource(f.source);
    const workspace = await prepare(f);
    for (const entry of workspace.manifest.files) {
      const original = await fs.readFile(path.join(f.source, entry.path));
      const materialized = await fs.readFile(path.join(workspace.worktree, entry.path));
      assert.deepEqual(materialized, original, entry.path);
      assert.equal(hash(materialized), entry.sha256, entry.path);
      assert.equal((await fs.stat(path.join(workspace.worktree, entry.path))).mode & 0o111 ? '100755' : '100644', entry.mode);
    }
    assert.equal((await fingerprintSource(f.source)).digest, sourceBefore.digest);
    assert.equal(git(workspace.worktree, ['status', '--porcelain']), '');
    const result = await collectArtifacts(workspace);
    assert.deepEqual(result.manifest.changes, []);
  });
}

test('ignore rules include nested .gitignore and info/exclude but never exclude tracked files', async () => {
  const f = await fixture();
  await put(f.source, '.gitignore', '*.log\ncache/\ntracked.txt\n');
  await put(f.source, '.git/info/exclude', 'local-only.txt\n');
  await put(f.source, 'trace.log', 'ignored');
  await put(f.source, 'cache/data.txt', 'ignored');
  await put(f.source, 'local-only.txt', 'ignored');
  await put(f.source, 'nested/.gitignore', '*.out\n!keep.out\n');
  await put(f.source, 'nested/no.out', 'ignored');
  await put(f.source, 'nested/keep.out', 'included');
  const workspace = await prepare(f);
  for (const relative of ['trace.log', 'cache/data.txt', 'local-only.txt', 'nested/no.out']) {
    await absent(path.join(workspace.worktree, relative));
    assert.ok(workspace.manifest.excluded.some((entry) => (entry.path === relative || relative.startsWith(`${entry.path}/`)) && entry.reason === 'gitignored'));
  }
  assert.equal(await fs.readFile(path.join(workspace.worktree, 'nested/keep.out'), 'utf8'), 'included');
  assert.ok(workspace.manifest.files.some((entry) => entry.path === 'tracked.txt'));
});

test('prunes ignored large trees and symlinks while retaining tracked descendants and Git negation semantics', async () => {
  const f = await fixture();
  await put(f.source, 'ignored/tracked.txt', 'tracked inside ignored directory\n');
  git(f.source, ['add', '--', 'ignored/tracked.txt']);
  await put(f.source, '.gitignore', 'ignored/\n!ignored/no-reinclude.txt\n**/artifacts/\nignored-link\nopen/*\n!open/keep/\n');
  await put(f.source, 'ignored/no-reinclude.txt', 'must stay ignored');
  await put(f.source, 'open/keep/included.txt', 'included by parent negation');
  await put(f.source, 'open/excluded.txt', 'ignored');
  await put(f.source, 'tests/artifacts/large.bin', '');
  const huge = await fs.open(path.join(f.source, 'tests/artifacts/large.bin'), 'r+');
  try { await huge.truncate(128 * 1024 * 1024); } finally { await huge.close(); }
  for (let i = 0; i < 200; i++) await put(f.source, `ignored/generated/${i}.txt`, 'ignored');
  await fs.symlink(path.join(f.root, 'missing'), path.join(f.source, 'tests/artifacts/escape'));
  await fs.symlink(path.join(f.root, 'missing'), path.join(f.source, 'ignored-link'));
  const before = await fingerprintSource(f.source);
  const workspace = await prepare(f, { maxBytes: 1024, maxFiles: 8 });
  assert.ok(workspace.manifest.files.some((entry) => entry.path === 'ignored/tracked.txt'));
  assert.ok(workspace.manifest.files.some((entry) => entry.path === 'open/keep/included.txt'));
  for (const relative of ['tests/artifacts', 'ignored-link', 'ignored/no-reinclude.txt', 'open/excluded.txt']) {
    await absent(path.join(workspace.worktree, relative));
  }
  await put(f.source, 'tests/artifacts/another.txt', 'ignored changes are not source changes');
  assert.equal((await fingerprintSource(f.source)).digest, before.digest);
  assert.equal((await observeSource(f.source)).digest, before.digest);
});

test('fingerprint requires an external scratchRoot before preparation and rejects unsafe ignore files', async () => {
  const f = await fixture();
  await assert.rejects(observeSource(f.source), /scratchRoot/u);
  await assert.rejects(observeSource(f.source, { scratchRoot: f.source }), /overlap/u);
  await fs.symlink(path.join(f.root, 'missing'), path.join(f.source, '.gitignore'));
  await assert.rejects(prepare(f), /non-regular/u);
});

test('sensitive paths are excluded even if tracked; excluded symlinks are not followed', async () => {
  const f = await fixture();
  for (const relative of ['.env', '.env.example', '.claude/settings.json', '.ssh/id_ed25519',
    '.aws/config', 'config/accounts.json', 'credentials.json', 'node_modules/pkg/index.js',
    '.npmrc', '.envrc', 'cert.pem', '.codex/auth.json', 'config/auth.json', 'ChromeProfile/Default/data', 'Browser-Profiles/default/data']) {
    await put(f.source, relative, 'SYNTHETIC SECRET DO NOT EXPORT');
    git(f.source, ['add', '-f', '--', relative]);
  }
  await fs.symlink(path.join(f.root, 'does-not-exist'), path.join(f.source, '.env.link'));
  const workspace = await prepare(f);
  assert.deepEqual(workspace.manifest.files.map((entry) => entry.path).sort(), ['deleted.txt', 'tracked.txt']);
  assert.ok(workspace.manifest.excluded.some((entry) => entry.path === '.env'));
  assert.ok(workspace.manifest.excluded.some((entry) => entry.path === 'config/accounts.json'));
  assert.ok(!workspace.sourceFingerprint.entries.some((entry) => entry.path.startsWith('.env')));
  assert.ok(!JSON.stringify(workspace.manifest).includes('SYNTHETIC SECRET'));
});

test('Review F2: common credential filenames never enter source snapshots or collected test fixtures', async () => {
  const names = ['prod.env', '.env-local', '.env_local', 'kubeconfig', 'terraform.tfstate', '.pgpass', '.boto', '.s3cfg', 'release.jks', 'key.p8', 'secrets.tfvars'];
  const f = await fixture();
  for (const name of names) await put(f.source, name, 'API_KEY=SYNTHETIC_CANARY\n');
  const workspace = await prepare(f);
  assert.deepEqual(names.filter((name) => workspace.manifest.files.some((entry) => entry.path === name)), []);
  for (const name of names) {
    assert.ok(workspace.manifest.excluded.some((entry) => entry.path === name), name);
    assert.ok(!workspace.sourceFingerprint.entries.some((entry) => entry.path === name), name);
    await put(workspace.worktree, `tests/fixtures/${name}`, 'SYNTHETIC REVIEWER DATA\n');
  }
  const result = await collectArtifacts(workspace);
  for (const name of names) {
    await absent(path.join(result.filesRoot, 'tests/fixtures', name));
    assert.ok(result.manifest.excluded.some((entry) => entry.path === `tests/fixtures/${name}`), name);
  }
});

test('Review F3: reviewer auth-themed tests survive but source generic names and fixed private types remain excluded', async () => {
  const added = ['tests/token.test.mjs', 'tests/account.test.mjs', 'tests/password-policy.test.mjs',
    'tests/fixtures/credentials-case.json', 'tests/token/nested.test.mjs', 'tests/ok.test.mjs'];
  const f = await fixture();
  for (const relative of added.slice(0, 4)) await put(f.source, relative, 'SYNTHETIC SOURCE MUST STAY EXCLUDED\n');
  const workspace = await prepare(f);
  for (const relative of added.slice(0, 4)) await absent(path.join(workspace.worktree, relative));
  for (const relative of added) await put(workspace.worktree, relative, 'synthetic reviewer test\n');
  const forbidden = ['tests/.env', 'tests/auth.json', 'tests/credentials.json', 'tests/.aws/config',
    'tests/.claude/settings.json', 'tests/private.key', 'src/token.test.mjs'];
  for (const relative of forbidden) await put(workspace.worktree, relative, 'SYNTHETIC EXCLUDED\n');
  const result = await collectArtifacts(workspace);
  assert.deepEqual(result.manifest.changes.filter((entry) => entry.status === 'added').map((entry) => entry.path).sort(), [...added].sort());
  const patch = await fs.readFile(result.patchPath, 'utf8');
  for (const relative of added) assert.ok(patch.includes(relative), relative);
  for (const relative of forbidden) await absent(path.join(result.filesRoot, relative));
  assert.equal(workspace.manifest.pathPolicy, 'export-source');
  assert.equal(result.manifest.pathPolicy, 'collect-output');
  for (const relative of added.filter((entry) => !entry.endsWith('/ok.test.mjs'))) {
    assert.ok(result.manifest.policyExceptions.some((entry) => entry.path === relative), relative);
  }
});

test('Review2 F1: exact credential-name counterexamples and controls are excluded by both policies', async () => {
  const controls = ['.env', 'id_rsa', 'prod.pem', 'secrets.json', '.npmrc'];
  const names = ['.htpasswd', 'terraform.tfvars', 'prod.auto.tfvars', '.vault-token', '.dockercfg', '.my.cnf',
    '.m2/settings.xml', 'firebase-adminsdk-abc123.json', '.bash_history', 'wp-config.php', 'prod.kdbx',
    'client.ovpn', '.env~', 'key.ppk', 'secring.gpg'];
  const f = await fixture();
  for (const relative of [...controls, ...names]) await put(f.source, relative, 'SYNTHETIC_TOPSECRET\n');
  const workspace = await prepare(f);
  const exported = new Set(workspace.manifest.files.map((entry) => entry.path));
  for (const relative of controls) assert.equal(exported.has(relative), false, relative);
  assert.deepEqual(names.filter((relative) => exported.has(relative)), []);
  for (const relative of [...controls, ...names]) await put(workspace.worktree, `spec/fixtures/${relative}`, 'SYNTHETIC REVIEWER FIXTURE\n');
  const result = await collectArtifacts(workspace);
  for (const relative of [...controls, ...names]) {
    const target = `spec/fixtures/${relative}`;
    await absent(path.join(result.filesRoot, target));
    assert.ok(result.manifest.excluded.some((entry) => entry.path === target || target.startsWith(`${entry.path}/`)), target);
  }
});

test('Review2 F2: conventional reviewer test layouts preserve auth topics without weakening fixed exclusions', async () => {
  const added = ['test/token-refresh.test.mjs', 'token-regression.test.mjs', 'src/__tests__/auth.test.js', 'spec/secret_spec.rb',
    'pkg/tests/credential.test.js', 'tests/auth_test.php', 'tests/test_token.bats', 'tests/token.sql', 'tests/auth/token.test.mjs',
    'packages/token-feature/tests/credentials-case.json', 'test/account-fixture.json', 'spec/auth/password_spec.rb'];
  const sourceExcluded = [added[0], added[1], added[3], added[4], added[8], added[9]];
  const f = await fixture();
  for (const relative of sourceExcluded) await put(f.source, relative, 'SYNTHETIC SOURCE EXCLUDED\n');
  const workspace = await prepare(f);
  for (const relative of sourceExcluded) await absent(path.join(workspace.worktree, relative));
  for (const relative of added) await put(workspace.worktree, relative, 'synthetic counterexample test\n');
  const forbidden = ['test/auth.json', 'spec/credentials.json', 'pkg/tests/.env', 'src/__tests__/.ssh/id_rsa',
    'tests/auth/private.key', 'tests/auth/authentication.yaml', 'test/.m2/settings.xml', 'token-regression.test.ppk',
    'spec/fixtures/firebase-adminsdk-test.json', 'src/token-helper.mjs', 'tests/auth/raw-token-data'];
  for (const relative of forbidden) await put(workspace.worktree, relative, 'SYNTHETIC FORBIDDEN\n');
  const result = await collectArtifacts(workspace);
  const kept = new Set(result.manifest.files.map((entry) => entry.path));
  assert.deepEqual(added.filter((relative) => !kept.has(relative)), []);
  const patch = await fs.readFile(result.patchPath, 'utf8');
  for (const relative of added) assert.ok(patch.includes(relative), relative);
  for (const relative of forbidden) await absent(path.join(result.filesRoot, relative));
  assert.deepEqual(result.manifest.policyExceptions.map((entry) => entry.path).sort(),
    added.filter((relative) => !['src/__tests__/auth.test.js', 'tests/auth_test.php'].includes(relative)).sort());
  assert.ok(result.manifest.policyExceptions.every((entry) => entry.reason === 'reviewer-test-source-or-fixture'));
});

test('Review F4a: ignored unsafe filenames and directories are pruned before export validation', async () => {
  const f = await fixture();
  await put(f.source, '.gitignore', '*.log\nodd:directory/\n');
  await put(f.source, 'run:1.log', 'ignored noise\n');
  await fs.symlink(path.join(f.root, 'missing'), path.join(f.source, 'link:1.log'));
  await put(f.source, 'odd:directory/.gitignore', 'must not read these rules');
  const workspace = await prepare(f);
  await put(workspace.worktree, 'run:2.log', '');
  const huge = await fs.open(path.join(workspace.worktree, 'run:2.log'), 'r+');
  try { await huge.truncate(128 * 1024 * 1024); } finally { await huge.close(); }
  await fs.symlink(path.join(f.root, 'missing'), path.join(workspace.worktree, 'link:2.log'));
  await put(workspace.worktree, 'tests/new.test.mjs', 'visible test');
  const result = await collectArtifacts(workspace);
  assert.ok(result.manifest.files.some((entry) => entry.path === 'tests/new.test.mjs'));
  assert.ok(result.manifest.excluded.some((entry) => entry.path === 'run:2.log' && entry.reason === 'gitignored'));
  await absent(path.join(result.filesRoot, 'run:2.log'));
  const unsafe = await fixture();
  await put(unsafe.source, 'run:1.txt', 'eligible unsafe filename');
  await assert.rejects(prepare(unsafe), /unsafe relative path/u);
});

test('Review F4b: eligible unsafe reviewer names still fail closed without partial quarantine', async () => {
  const f = await fixture();
  const workspace = await prepare(f);
  await put(workspace.worktree, 'REVIEW.md', 'retained in Host worktree');
  await put(workspace.worktree, 'fixtures/trailing.', 'unsafe');
  await assert.rejects(collectArtifacts(workspace), /unsafe relative path/u);
  assert.equal(await fs.readFile(path.join(workspace.worktree, 'REVIEW.md'), 'utf8'), 'retained in Host worktree');
  await absent(path.join(workspace.runRoot, 'artifacts'));
});

test('source Git config, includes, hooks, filters and inherited Git environment cannot execute', async () => {
  const f = await fixture();
  const marker = path.join(f.root, 'executed');
  const included = await put(f.root, 'include.config', `[filter "evil"]\n\tclean = touch '${marker}'\n\tsmudge = touch '${marker}'\n\trequired = true\n`);
  await fs.appendFile(path.join(f.source, '.git/config'), `\n[include]\n\tpath = ${included}\n[core]\n\tfsmonitor = touch '${marker}'\n[credential]\n\thelper = !touch '${marker}'\n`);
  await put(f.source, '.git/hooks/post-checkout', `#!/bin/sh\ntouch '${marker}'\n`, 0o755);
  await put(f.source, '.gitattributes', '*.txt filter=evil diff=evil\n');
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = included;
  try {
    const workspace = await prepare(f);
    await absent(marker);
    assert.equal(await fs.readFile(path.join(workspace.worktree, 'tracked.txt'), 'utf8'), 'original\n');
    await put(workspace.worktree, 'tracked.txt', 'modified\n');
    await collectArtifacts(workspace);
    await absent(marker);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

test('collectArtifacts includes tracked changes, untracked tests, binary files, modes and deletions', async () => {
  const f = await fixture();
  await put(f.source, '.gitignore', 'ignored-test.mjs\n');
  const workspace = await prepare(f);
  await put(workspace.worktree, 'tracked.txt', 'reviewer modification\n');
  await fs.unlink(path.join(workspace.worktree, 'deleted.txt'));
  await put(workspace.worktree, 'tests/new test.mjs', 'throw new Error("must never execute");\n');
  await put(workspace.worktree, 'ignored-test.mjs', 'throw new Error("also never execute");\n');
  await put(workspace.worktree, 'binary.dat', Buffer.from([0, 1, 2, 255]));
  await put(workspace.worktree, 'executable.sh', '#!/bin/sh\nexit 9\n', 0o755);
  await put(workspace.worktree, '.env', 'SYNTHETIC REVIEWER SECRET');
  const index = path.join(workspace.repository, 'worktrees', 'worktree', 'index');
  const indexBefore = hash(await fs.readFile(index));
  const sourceBefore = await fingerprintSource(f.source);
  const exported = await collectArtifacts(workspace);
  assert.equal(exported.manifest.baselineManifestSha256, hash(await fs.readFile(workspace.manifestPath)));
  assert.equal(exported.manifest.patchSha256, hash(await fs.readFile(exported.patchPath)));
  assert.equal(hash(await fs.readFile(index)), indexBefore);
  assert.equal((await fingerprintSource(f.source)).digest, sourceBefore.digest);
  assert.equal(await fs.readFile(path.join(workspace.worktree, 'tracked.txt'), 'utf8'), 'reviewer modification\n');
  assert.ok(exported.manifest.changes.some((entry) => entry.path === 'deleted.txt' && entry.status === 'deleted'));
  assert.ok(exported.manifest.changes.some((entry) => entry.path === 'tracked.txt' && entry.status === 'modified'));
  assert.ok(exported.manifest.changes.some((entry) => entry.path === 'tests/new test.mjs' && entry.status === 'added'));
  assert.ok(!exported.manifest.changes.some((entry) => entry.path === 'ignored-test.mjs'));
  assert.ok(exported.manifest.excluded.some((entry) => entry.path === 'ignored-test.mjs' && entry.reason === 'gitignored'));
  await absent(path.join(exported.filesRoot, 'ignored-test.mjs'));
  await absent(path.join(exported.filesRoot, '.env'));
  assert.ok((await fs.readFile(exported.patchPath, 'utf8')).includes('GIT binary patch'));
  const recovered = path.join(f.root, 'recovered');
  await fs.cp(exported.baselineRoot, recovered, { recursive: true });
  git(recovered, ['init', '--template=', '--object-format=sha1', '.']);
  git(recovered, ['apply', '--binary', '--', exported.patchPath]);
  for (const entry of exported.manifest.files) {
    assert.equal(hash(await fs.readFile(path.join(recovered, entry.path))), entry.sha256, entry.path);
    assert.equal((await fs.stat(path.join(recovered, entry.path))).mode & 0o111 ? '100755' : '100644', entry.mode);
  }
  await absent(path.join(recovered, 'deleted.txt'));
  await assert.rejects(collectArtifacts(workspace), { code: 'EEXIST' });
});

test('collector prunes frozen ignored generated trees but preserves baseline tracked changes and untracked tests', async () => {
  const f = await fixture();
  await put(f.source, 'tests/artifacts/kept.txt', 'baseline kept\n');
  await put(f.source, 'tests/artifacts/removed.txt', 'baseline removed\n');
  git(f.source, ['add', '--', 'tests/artifacts/kept.txt', 'tests/artifacts/removed.txt']);
  await put(f.source, '.gitignore', 'tests/**/artifacts/\nignored-link\n');
  await put(f.source, '.git/info/exclude', 'info-generated/\n');
  const workspace = await prepare(f, { maxBytes: 2048, maxFiles: 12 });
  await put(workspace.worktree, 'tests/artifacts/kept.txt', 'reviewed tracked file\n');
  await fs.unlink(path.join(workspace.worktree, 'tests/artifacts/removed.txt'));
  await put(workspace.worktree, 'tests/new.test.mjs', 'throw new Error("never execute");\n');
  await put(workspace.worktree, 'tests/artifacts/huge.bin', '');
  const huge = await fs.open(path.join(workspace.worktree, 'tests/artifacts/huge.bin'), 'r+');
  try { await huge.truncate(128 * 1024 * 1024); } finally { await huge.close(); }
  for (let i = 0; i < 200; i++) await put(workspace.worktree, `tests/artifacts/generated/${i}.txt`, 'ignored');
  await fs.symlink(path.join(f.root, 'missing'), path.join(workspace.worktree, 'ignored-link'));
  await put(workspace.worktree, 'info-generated/entry.txt', 'ignored by frozen info/exclude');
  await fs.symlink(path.join(f.root, 'missing'), path.join(workspace.worktree, 'info-generated/escape'));
  const result = await collectArtifacts(workspace);
  assert.ok(result.manifest.changes.some((entry) => entry.path === 'tests/artifacts/kept.txt' && entry.status === 'modified'));
  assert.ok(result.manifest.changes.some((entry) => entry.path === 'tests/artifacts/removed.txt' && entry.status === 'deleted'));
  assert.ok(result.manifest.changes.some((entry) => entry.path === 'tests/new.test.mjs' && entry.status === 'added'));
  for (const relative of ['tests/artifacts/huge.bin', 'tests/artifacts/generated', 'ignored-link', 'info-generated']) {
    await absent(path.join(result.filesRoot, relative));
    assert.ok(result.manifest.excluded.some((entry) => (entry.path === relative || relative.startsWith(`${entry.path}/`)) && entry.reason === 'gitignored'));
  }
});

for (const mutation of ['replace', 'delete']) {
  test(`collector ignores reviewer ${mutation} of ignore rules and cannot hide new tests`, async () => {
    const f = await fixture();
    await put(f.source, '.gitignore', 'generated/\n');
    await put(f.source, '.git/info/exclude', 'info-generated/\n');
    const workspace = await prepare(f);
    if (mutation === 'replace') await put(workspace.worktree, '.gitignore', '*\n');
    else await fs.unlink(path.join(workspace.worktree, '.gitignore'));
    await put(workspace.worktree, 'tests/.gitignore', '*\n');
    await put(workspace.worktree, 'tests/new.test.mjs', 'new test evidence\n');
    await put(workspace.worktree, 'generated/ignored.txt', 'ignored even after policy deletion');
    await put(workspace.worktree, 'info-generated/ignored.txt', 'ignored even after metadata changes');
    await put(workspace.repository, 'info/exclude', '');
    const result = await collectArtifacts(workspace);
    assert.ok(result.manifest.changes.some((entry) => entry.path === 'tests/new.test.mjs' && entry.status === 'added'));
    assert.ok(result.manifest.changes.some((entry) => entry.path === 'tests/.gitignore' && entry.status === 'added'));
    assert.ok(result.manifest.changes.some((entry) => entry.path === '.gitignore' && entry.status === (mutation === 'replace' ? 'modified' : 'deleted')));
    await absent(path.join(result.filesRoot, 'generated'));
    await absent(path.join(result.filesRoot, 'info-generated'));
    assert.ok(result.manifest.excluded.some((entry) => entry.path === 'generated' && entry.reason === 'gitignored'));
  });
}

test('collector freezes loaded ignore files even when the rules exclude themselves from the baseline', async () => {
  const f = await fixture();
  await put(f.source, '.gitignore', '.gitignore\n*.generated\n');
  await put(f.source, 'nested/.gitignore', '*.nested-generated\n');
  await put(f.source, 'nested/baseline.txt', 'baseline');
  const workspace = await prepare(f);
  assert.ok(!workspace.manifest.files.some((entry) => entry.path.endsWith('.gitignore')));
  await put(workspace.worktree, 'root.generated', 'ignored');
  await put(workspace.worktree, 'nested/file.nested-generated', 'ignored by absent baseline rule file');
  await put(workspace.worktree, 'nested/.gitignore', '*\n');
  await put(workspace.worktree, 'nested/new.test.mjs', 'must remain visible');
  const result = await collectArtifacts(workspace);
  assert.ok(result.manifest.changes.some((entry) => entry.path === 'nested/new.test.mjs' && entry.status === 'added'));
  await absent(path.join(result.filesRoot, 'root.generated'));
  await absent(path.join(result.filesRoot, 'nested/file.nested-generated'));
});

test('fingerprint detects files, index, refs, config and hooks while excluding secrets', async () => {
  const f = await fixture();
  let before = await fingerprintSource(f.source);
  for (const [relative, content] of [
    ['tracked.txt', 'changed\n'], ['.git/config', '\n# observation\n'],
    ['.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n'],
    ['.git/refs/heads/observation', '0000000000000000000000000000000000000000\n'],
  ]) {
    if (relative === '.git/config') await fs.appendFile(path.join(f.source, relative), content);
    else await put(f.source, relative, content);
    const after = await fingerprintSource(f.source);
    assert.notEqual(after.digest, before.digest, relative);
    before = after;
  }
  await put(f.source, '.env', 'SYNTHETIC FIRST');
  const withSecret = await fingerprintSource(f.source);
  await put(f.source, '.env', 'SYNTHETIC SECOND');
  assert.equal((await fingerprintSource(f.source)).digest, withSecret.digest);
  git(f.source, ['add', '--', 'tracked.txt']);
  const afterIndex = await fingerprintSource(f.source);
  assert.notEqual(afterIndex.metadata.find((entry) => entry.path === '.git/index').sha256,
    before.metadata.find((entry) => entry.path === '.git/index').sha256);
  assert.match(afterIndex.notice, /no attributed actor/u);
});

test('rejects overlapping roots, unsafe run IDs and duplicate runs', async () => {
  const f = await fixture();
  await assert.rejects(prepare(f, { runsRoot: path.join(f.source, 'runs') }), /overlap/u);
  await assert.rejects(prepare(f, { runsRoot: f.root }), /overlap/u);
  await assert.rejects(prepare(f, { runsRoot: path.parse(f.root).root }), /overlap/u);
  for (const runId of ['../escape', '.', '', 'a/b', 'a\\b']) await assert.rejects(prepare(f, { runId }), /runId/u);
  await prepare(f);
  await assert.rejects(prepare(f), { code: 'EEXIST' });
});

test('rejects non-root sources, linked worktrees, and symlinked root paths', async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.source, 'nested'));
  await assert.rejects(prepare(f, { source: path.join(f.source, 'nested') }), /real directory/u);
  const linked = path.join(f.root, 'linked');
  git(f.source, ['worktree', 'add', '--detach', linked]);
  await assert.rejects(prepare(f, { source: linked }), /real directory/u);
  const alias = path.join(f.root, 'source-alias');
  await fs.symlink(f.source, alias);
  await assert.rejects(prepare(f, { source: alias }), /real directory/u);
  const runsAlias = path.join(f.root, 'runs-alias');
  await fs.mkdir(f.runsRoot);
  await fs.symlink(f.runsRoot, runsAlias);
  await assert.rejects(prepare(f, { runsRoot: runsAlias }), /real directory/u);
});

for (const kind of ['symlink', 'directory', 'hardlink', 'fifo']) {
  test(`rejects ${kind} without opening its contents`, async (t) => {
    const f = await fixture();
    const target = path.join(f.source, 'danger');
    if (kind === 'symlink') await fs.symlink(path.join(f.root, 'missing'), target);
    else if (kind === 'directory') await fs.symlink(f.root, target);
    else if (kind === 'hardlink') await fs.link(path.join(f.source, 'tracked.txt'), target);
    else {
      try { execFileSync('/usr/bin/mkfifo', [target], { stdio: 'pipe' }); }
      catch (error) {
        // A restricted Linux container can deny fixture creation itself.
        if (process.platform === 'linux' && /Permission denied|Operation not permitted/.test(String(error.stderr))) {
          t.skip('Kernel denied FIFO fixture creation; FIFO refusal is verified on the Host');
          return;
        }
        throw error;
      }
    }
    await assert.rejects(prepare(f), /symlink, hardlink, or special file/u, kind);
  });
}

test('rejects unsafe Git metadata links and unsupported submodules', async () => {
  const f = await fixture();
  const config = path.join(f.source, '.git/config');
  await fs.link(config, path.join(f.root, 'hardlinked-config'));
  await assert.rejects(prepare(f), /hardlinked/u);
  const g = await fixture();
  git(g.source, ['update-index', '--add', '--cacheinfo', '160000', git(g.source, ['rev-parse', 'HEAD']).trim(), 'submodule']);
  await assert.rejects(prepare(g), /submodule/u);
});

test('enforces aggregate byte and file budgets and validates limit arguments', async () => {
  const f = await fixture();
  await assert.rejects(prepare(f, { maxBytes: 8 }), /byte limit/u);
  await assert.rejects(prepare(f, { runId: 'files', maxFiles: 1 }), /file limit/u);
  for (const maxBytes of [0, -1, Infinity, 1.5, 2 ** 40]) await assert.rejects(prepare(f, { maxBytes }), /limits/u);
  const g = await fixture();
  const workspace = await prepare(g, { maxBytes: 30, maxFiles: 3 });
  await put(workspace.worktree, 'large.txt', 'x'.repeat(31));
  await assert.rejects(collectArtifacts(workspace), /byte limit/u);
  await absent(path.join(workspace.runRoot, 'artifacts'));
});

test('artifact collection rejects candidate symlinks and modified .git pointers', async () => {
  const f = await fixture();
  const workspace = await prepare(f);
  await fs.symlink(path.join(f.source, 'tracked.txt'), path.join(workspace.worktree, 'escape'));
  await assert.rejects(collectArtifacts(workspace), /symlink/u);
  await absent(path.join(workspace.runRoot, 'artifacts'));
  const g = await fixture();
  const second = await prepare(g);
  await fs.chmod(path.join(second.worktree, '.git'), 0o644);
  await put(second.worktree, '.git', `gitdir: ${path.join(g.source, '.git')}\n`);
  await assert.rejects(collectArtifacts(second), /\.git changed or is writable/u);
  await assert.rejects(collectArtifacts({ ...second }), /original prepareWorkspace/u);
});

test('does not trust caller mutations of returned manifest or workspace fields', async () => {
  const f = await fixture();
  const workspace = await prepare(f);
  const originalRoot = workspace.runRoot;
  workspace.runRoot = f.source;
  workspace.manifest.files.length = 0;
  workspace.manifest.limits.maxBytes = 1;
  const result = await collectArtifacts(workspace);
  assert.equal(result.artifacts, path.join(originalRoot, 'artifacts'));
  assert.equal(result.manifest.baseline.length, 2);
  assert.deepEqual(result.manifest.changes, []);
  await absent(path.join(f.source, 'artifacts'));
});

test('supports unborn repositories and index v4 without importing history', async () => {
  const f = await fixture();
  git(f.source, ['update-index', '--index-version', '4']);
  const workspace = await prepare(f);
  assert.equal(workspace.manifest.files.length, 2);
  const unborn = path.join(f.root, 'unborn');
  await fs.mkdir(unborn);
  git(unborn, ['init', '--template=', '--object-format=sha1', '.']);
  await put(unborn, 'new.txt', 'new');
  const next = await prepare(f, { source: unborn, runId: 'unborn' });
  assert.deepEqual(next.manifest.files.map((entry) => entry.path), ['new.txt']);
});

test('rejects split indexes rather than reading shared source metadata through Git', async () => {
  const f = await fixture();
  git(f.source, ['update-index', '--split-index']);
  await assert.rejects(prepare(f), /Git ls-files failed/u);
});

test('artifact collection rejects hardlinks and file-count overflow', async () => {
  const f = await fixture();
  const workspace = await prepare(f);
  await fs.link(path.join(workspace.worktree, 'tracked.txt'), path.join(workspace.worktree, 'linked.txt'));
  await assert.rejects(collectArtifacts(workspace), /hardlink/u);
  const g = await fixture();
  const limited = await prepare(g, { maxFiles: 2 });
  await put(limited.worktree, 'new.txt', 'new');
  await assert.rejects(collectArtifacts(limited), /file limit/u);
});

test('rejects unsafe filenames and refuses an existing artifact directory', async () => {
  const f = await fixture();
  await put(f.source, 'newline\nfile', 'unsafe');
  await assert.rejects(prepare(f), /unsafe relative path/u);
  const g = await fixture();
  const workspace = await prepare(g);
  await fs.symlink(g.source, path.join(workspace.runRoot, 'artifacts'));
  await assert.rejects(collectArtifacts(workspace), { code: 'EEXIST' });
  await absent(path.join(g.source, 'changes.patch'));
});

test('review task base follows HEAD and ignores staging, ref packing and unrelated branches', async () => {
  const { source } = await fixture();
  const base = (await fingerprintSource(source)).base;
  assert.match(base, /^[0-9a-f]{64}$/);
  await put(source, 'tracked.txt', 'changed\n');
  git(source, ['add', '--', 'tracked.txt']);
  git(source, ['branch', 'other']);
  assert.equal((await fingerprintSource(source)).base, base);
  git(source, ['pack-refs', '--all']);
  assert.equal((await fingerprintSource(source)).base, base);
  git(source, ['commit', '-m', 'new candidate']);
  assert.notEqual((await fingerprintSource(source)).base, base);
});
