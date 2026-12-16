// Materialize the committed runtime files in an empty distribution checkout.
// The caller reviews, commits and pushes that checkout separately.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8' });
assert.ok(process.argv[2], 'Expected an empty release directory');
const out = realpathSync(process.argv[2]);
assert.deepEqual(readdirSync(out).filter(name => name !== '.git'), [], 'Release directory must be empty');
assert.equal(run('git', ['status', '--porcelain']).trim(), '', 'Commit the source changes first');
const [pack] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--dry-run', '--json']));
const paths = new Set(pack.files.map(file => file.path));
for (const path of ['package.json', 'index.mjs', 'cordis.patch.yml', 'src/cell.py', 'src/rounds.mjs',
  'scripts/usage.mjs', 'locale/en.json', 'locale/zh.json', 'icon.svg']) assert.ok(paths.has(path), path);

for (const path of paths) {
  // Do not publish untracked/ignored files that happen to match npm's files globs.
  assert.ok(!path.split('/').some(part => ['', '.', '..', '.git'].includes(part)));
  const dest = join(out, path);
  let bytes = execFileSync('git', ['show', 'HEAD:' + path], { cwd: root });
  assert.deepEqual(bytes, readFileSync(join(root, path)), 'Modified release file: ' + path);
  if (path === 'package.json') {
    const pkg = JSON.parse(bytes);
    delete pkg.scripts;
    delete pkg.devDependencies;
    bytes = JSON.stringify(pkg, null, 2) + '\n';
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, bytes, { flag: 'wx' });
}
console.log(pack.id, paths.size, 'files from', run('git', ['rev-parse', 'HEAD']).trim());
