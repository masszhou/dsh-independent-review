import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 10_000;
const MAX_GIT_OUTPUT = 128 * 1024 * 1024;
const workspaces = new WeakMap();
const sourceScratchRoots = new Map();
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const error = (message) => new Error(`Workspace safety check: ${message}`);
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

function limits(maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES ||
      !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > DEFAULT_MAX_FILES) {
    throw error('limits must be positive integers no greater than the defaults');
  }
  return { maxBytes, maxFiles };
}

function safeRelative(relative) {
  if (typeof relative !== 'string' || !relative || relative !== relative.normalize('NFC') ||
      /[\\\x00-\x1f\x7f:]/u.test(relative) || path.posix.isAbsolute(relative) ||
      relative.split('/').some((part) => !part || part === '.' || part === '..' || /[. ]$/u.test(part))) {
    throw error(`unsafe relative path ${JSON.stringify(relative)}`);
  }
  if (relative.split('/').some((part) => part.toLowerCase() === '.git')) {
    throw error(`reserved Git path ${JSON.stringify(relative)}`);
  }
  return relative;
}

function reviewerTestPath(relative, directory) {
  // Traverse generic-topic directories to discover nested tests; fixed private roots still stop traversal.
  if (directory) return true;
  if (!/\.(?:[cm]?[jt]sx?|py|rb|rs|go|c|cc|cpp|h|hpp|java|kt|swift|cs|sh|php|bats|sql|jsonl?|ya?ml|toml|txt|md|csv|xml)$/iu.test(relative)) return false;
  const parts = relative.split('/');
  const inTestTree = parts.slice(0, -1).some((part) => ['test', 'tests', 'spec', 'specs', '__tests__'].includes(part));
  const rootTestName = parts.length === 1 &&
    /(?:^(?:test|spec)[_-]|[._-](?:test|spec)\.|\.bats$)/iu.test(parts[0]);
  return inTestTree || rootTestName;
}

function excludedReason(relative, { policy = 'export-source', directory = false } = {}) {
  // Name-only policy: this does not scan contents or enumerate every possible credential filename.
  // Only reviewer-generated ordinary test source/fixtures may bypass generic topic names.
  // Fixed credential formats and private directories remain excluded in both policies.
  const testTopicAllowed = policy === 'collect-output' && reviewerTestPath(relative, directory);
  for (const part of relative.split('/')) {
    const name = part.toLowerCase();
    if (name === '.git') return 'git-metadata';
    if (name === '.env' || /^\.env[._~-]/u.test(name) || /\.env(?:[._~-].*)?$/u.test(name)) return 'environment-secret';
    if (['.claude', '.codex', '.anthropic', '.openai', '.gemini', '.ssh', '.aws', '.azure', '.gcloud', '.gnupg', '.kube', '.docker',
      '.config', '.local', '.cache', '.npm', '.yarn', '.pnpm-store', 'node_modules',
      '.venv', 'venv', '__pycache__', '.terraform', '.git-credentials', '.netrc', '.pgpass', '.boto', '.s3cfg',
      '.npmrc', '.pypirc', '.yarnrc', '.yarnrc.yml', '.gitconfig', '.envrc', '.htpasswd', '.vault-token',
      '.dockercfg', '.my.cnf', '.m2', '.bash_history', 'wp-config.php', 'chrome profile', 'chrome profiles',
      'user data', 'browser-profile', 'browser-profiles'].includes(name)) return 'private-or-generated';
    if (/^(chrome|chromium)[-_ ]?profiles?$/u.test(name)) return 'browser-profile';
    if (/^\.?kubeconfig(?:\.(?:json|ya?ml))?$/u.test(name) || /\.tfstate(?:\.backup)?$/u.test(name) ||
        /\.tfvars(?:\.json)?$/u.test(name) || /(?:^|-)firebase-adminsdk-.*\.json$/u.test(name) ||
        /^(?:credentials?|accounts?|secrets?|tokens?|passwords?)\.(?:json|ya?ml|toml|ini|conf|txt)$/u.test(name) ||
        /^auth(?:entication)?\.(?:json|ya?ml|toml|ini|conf)$/u.test(name) ||
        /\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ovpn|ppk|gpg)$/u.test(name) || /^id_(rsa|dsa|ecdsa|ed25519)/u.test(name)) {
      return 'credential-file';
    }
    if (!testTopicAllowed && /(credential|account|secret|token|password|private[-_]?key|^auth(?:entication)?$)/u.test(name)) {
      return 'credential-or-account';
    }
  }
  return null;
}

async function optionalStat(target) {
  try { return await fs.lstat(target); } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
}

async function directoryChain(target, create = false) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const records = [];
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let stat = await optionalStat(current);
    if (!stat && create) {
      try { await fs.mkdir(current, { mode: 0o700 }); } catch (cause) {
        if (cause.code !== 'EEXIST') throw cause;
      }
      stat = await fs.lstat(current);
    }
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw error(`not a real directory: ${current}`);
    records.push({ target: current, dev: stat.dev, ino: stat.ino });
  }
  return records;
}

async function checkChain(records) {
  for (const record of records) {
    const stat = await fs.lstat(record.target);
    if (!stat.isDirectory() || stat.dev !== record.dev || stat.ino !== record.ino) {
      throw error(`directory changed during operation: ${record.target}`);
    }
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.mode === b.mode;
}

async function readRegular(target, budget, expected) {
  const chain = await directoryChain(path.dirname(target));
  const before = await fs.lstat(target);
  if (!before.isFile() || before.nlink !== 1 || (expected && !sameFile(before, expected))) {
    throw error(`non-regular, hardlinked, or changed file: ${target}`);
  }
  if (before.size > budget.maxBytes - budget.bytes) throw error('byte limit exceeded');
  if (++budget.files > budget.maxFiles) throw error('file limit exceeded');
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!sameFile(before, opened) || !opened.isFile() || opened.nlink !== 1) {
      throw error(`file identity changed: ${target}`);
    }
    const data = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw error(`file truncated: ${target}`);
      offset += bytesRead;
    }
    const extra = Buffer.alloc(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead) throw error(`file grew: ${target}`);
    const after = await handle.stat();
    const named = await fs.lstat(target);
    if (!sameFile(before, after) || !sameFile(before, named) || after.nlink !== 1 || named.nlink !== 1) {
      throw error(`file changed during read: ${target}`);
    }
    await checkChain(chain);
    budget.bytes += data.length;
    return { data, stat: after };
  } finally { await handle.close(); }
}

function newBudget(cap) { return { ...cap, bytes: 0, files: 0 }; }

async function walk(root, cap, { allowGitFile = false } = {}) {
  const files = [];
  const excluded = [];
  const directories = [];
  let visited = 0;
  async function visit(relative = '') {
    const directory = path.join(root, relative);
    const chain = await directoryChain(directory);
    const names = [];
    for await (const entry of await fs.opendir(directory)) {
      if (++visited > cap.maxFiles * 4 + 100) throw error('directory entry limit exceeded');
      names.push(entry.name);
    }
    names.sort(compare);
    for (const name of names) {
      const entry = relative ? `${relative}/${name}` : name;
      const reason = excludedReason(entry);
      if (reason) {
        if (!(allowGitFile && entry === '.git')) excluded.push({ path: entry, reason });
        continue;
      }
      safeRelative(entry);
      const stat = await fs.lstat(path.join(root, entry));
      if (stat.isDirectory()) {
        directories.push(entry);
        await visit(entry);
      } else if (stat.isFile() && stat.nlink === 1) {
        if (files.length >= cap.maxFiles) throw error('file limit exceeded');
        files.push({ path: entry, stat });
      } else {
        throw error(`symlink, hardlink, or special file: ${entry}`);
      }
    }
    await checkChain(chain);
  }
  await visit();
  return { files, excluded, directories };
}

async function sourceRoot(source) {
  if (typeof source !== 'string' || !path.isAbsolute(source)) throw error('source must be an absolute Git root');
  const root = path.resolve(source);
  await directoryChain(root);
  const gitDir = path.join(root, '.git');
  await directoryChain(gitDir);
  await directoryChain(path.join(gitDir, 'objects'));
  const head = await readRegular(path.join(gitDir, 'HEAD'), newBudget({ maxBytes: 4096, maxFiles: 1 }));
  if (!/^(?:ref: refs\/[\x21-\x7e]+|[0-9a-f]{40})\n?$/u.test(head.data.toString('utf8'))) {
    throw error('unsupported Git HEAD');
  }
  if (await optionalStat(path.join(gitDir, 'commondir'))) throw error('shared Git directories are unsupported');
  return root;
}

// No inherited GIT_*, HOME, credential, proxy, loader, or shell environment is passed.
function git(repository, args, { input, indexFile, worktree, maxOutput = MAX_GIT_OUTPUT, acceptedCodes = [0] } = {}) {
  const env = {
    PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C', HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_PROTOCOL_FROM_USER: '0',
    GIT_AUTHOR_NAME: 'DSH Snapshot', GIT_AUTHOR_EMAIL: 'snapshot@localhost',
    GIT_COMMITTER_NAME: 'DSH Snapshot', GIT_COMMITTER_EMAIL: 'snapshot@localhost',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  const argv = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
    '-c', 'core.quotePath=false', '-c', 'protocol.allow=never', '-c', 'credential.helper=',
    '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
    ...(repository ? [`--git-dir=${repository}`] : []),
    ...(worktree ? [`--work-tree=${worktree}`] : []), ...args];
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/git', argv, { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let total = 0;
    let failure;
    const timer = setTimeout(() => { failure = error('Git timeout'); child.kill('SIGKILL'); }, 30_000);
    const collect = (chunks) => (chunk) => {
      total += chunk.length;
      if (total > maxOutput) { failure = error('Git output limit exceeded'); child.kill('SIGKILL'); }
      else chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdin.on('error', () => {});
    child.on('error', (cause) => { clearTimeout(timer); reject(cause); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (!acceptedCodes.includes(code)) reject(error(`Git ${args[0]} failed (${code}): ${Buffer.concat(stderr).toString('utf8').slice(0, 4096)}`));
      else resolve(Buffer.concat(stdout));
    });
    child.stdin.end(input);
  });
}

async function initRepository(repository) {
  await git(null, ['init', '--bare', '--template=', '--object-format=sha1', '--', repository]);
  // info/attributes outranks every candidate .gitattributes, including nested files and macros.
  // Keep checkout, status, and later Git reads byte-preserving without loading source configuration.
  await writeExclusive(path.join(repository, 'info', 'attributes'),
    '* -text -crlf -ident !eol !filter !working-tree-encoding\n');
}

async function writeExclusive(target, data, mode = 0o600) {
  const chain = await directoryChain(path.dirname(target), true);
  const handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { await handle.writeFile(data); } finally { await handle.close(); }
  await checkChain(chain);
}

async function trackedPaths(root, repository, runRoot, cap) {
  const indexPath = path.join(root, '.git', 'index');
  if (!await optionalStat(indexPath)) return [];
  const index = await readRegular(indexPath, newBudget({ maxBytes: DEFAULT_MAX_BYTES, maxFiles: 1 }));
  if (index.data.length < 32 || index.data.toString('ascii', 0, 4) !== 'DIRC' ||
      ![2, 3, 4].includes(index.data.readUInt32BE(4))) throw error('unsupported Git index');
  if (index.data.readUInt32BE(8) > cap.maxFiles) throw error('tracked file limit exceeded');
  const indexFile = path.join(runRoot, 'source.index');
  await writeExclusive(indexFile, index.data);
  const listing = await git(repository, ['ls-files', '--stage', '-z'], { indexFile });
  const entries = [];
  const seen = new Set();
  for (const record of listing.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([a-f0-9]{40}) ([0-3])\t([\s\S]+)$/u.exec(record);
    if (!match || match[3] !== '0') throw error('unmerged or unsupported Git index');
    const relative = match[4];
    safeRelative(relative);
    if (seen.has(relative)) throw error('duplicate tracked path');
    seen.add(relative);
    if (!['100644', '100755'].includes(match[1]) && !excludedReason(relative)) {
      throw error(`symlink, submodule, or sparse index entry: ${relative}`);
    }
    entries.push(relative);
  }
  return entries;
}

async function ignoredPaths(repository, ignoreRoot, paths) {
  if (!paths.length) return new Set();
  const output = await git(repository, ['check-ignore', '--no-index', '--stdin', '-z', '--verbose', '--non-matching'], {
    worktree: ignoreRoot, input: paths.map((relative) => `${relative}\0`).join(''), acceptedCodes: [0, 1],
  });
  const fields = output.toString('utf8').split('\0');
  fields.pop();
  if (fields.length !== paths.length * 4) throw error('invalid ignore result');
  const ignored = new Set();
  for (let i = 0; i < fields.length; i += 4) {
    if (fields[i + 2] && !fields[i + 2].startsWith('!')) ignored.add(fields[i + 3]);
  }
  return ignored;
}

// Only sanitized ignore files reach Git. Ignored directories are pruned before descent.
async function selectSource(root, repository, scratch, cap, { tracked: suppliedTracked, frozenIgnoreRules, pathPolicy = 'export-source' } = {}) {
  const tracked = suppliedTracked ?? await trackedPaths(root, repository, scratch, cap);
  const trackedSet = new Set(tracked);
  const trackedParents = new Set();
  for (const relative of tracked.filter((entry) => !excludedReason(entry))) {
    let parent = path.posix.dirname(relative);
    while (parent !== '.') { trackedParents.add(parent); parent = path.posix.dirname(parent); }
  }
  const ignoreRoot = path.join(scratch, 'ignore-rules');
  await fs.mkdir(ignoreRoot, { mode: 0o700 });
  const ignoreBudget = newBudget(cap);
  const ignoreRules = { files: [], infoExclude: null };
  const frozenRuleFiles = frozenIgnoreRules && new Map(frozenIgnoreRules.files.map((rule) => [rule.path, rule.data]));
  if (frozenIgnoreRules) {
    if (frozenIgnoreRules.infoExclude !== null) {
      await writeExclusive(path.join(repository, 'info', 'exclude'), frozenIgnoreRules.infoExclude);
    }
  } else {
    const infoExclude = path.join(root, '.git', 'info', 'exclude');
    if (await optionalStat(infoExclude)) {
      const { data } = await readRegular(infoExclude, ignoreBudget);
      ignoreRules.infoExclude = data;
      await writeExclusive(path.join(repository, 'info', 'exclude'), data);
    }
  }
  const files = [];
  const excluded = [];
  const policyExceptions = [];
  let visited = 0;
  async function visit(relative = '', parentIgnored = false) {
    const directory = path.join(root, relative);
    const chain = await directoryChain(directory);
    const entries = [];
    const prefix = relative ? `${relative}/` : '';
    const names = parentIgnored
      ? [...new Set(tracked.filter((entry) => entry.startsWith(prefix) && !excludedReason(entry))
        .map((entry) => entry.slice(prefix.length).split('/')[0]))]
      : await fs.opendir(directory);
    for await (const item of names) {
      if (++visited > cap.maxFiles * 4 + 100) throw error('directory entry limit exceeded');
      const name = typeof item === 'string' ? item : item.name;
      const entry = relative ? `${relative}/${name}` : name;
      // Directory entries cannot contain separators or NUL. Defer export-name validation
      // until after Git ignores; querying metadata is not exporting or reading file contents.
      const reason = excludedReason(entry, { policy: pathPolicy, directory: true });
      if (reason) { excluded.push({ path: entry, reason }); continue; }
      const stat = parentIgnored ? await optionalStat(path.join(root, entry)) : await fs.lstat(path.join(root, entry));
      if (stat) {
        const fileReason = excludedReason(entry, { policy: pathPolicy, directory: stat.isDirectory() });
        if (fileReason) excluded.push({ path: entry, reason: fileReason });
        else entries.push({ path: entry, stat });
      }
    }
    entries.sort((a, b) => compare(a.path, b.path));
    if (!parentIgnored) {
      if (frozenRuleFiles) {
        const rulePath = `${prefix}.gitignore`;
        const data = frozenRuleFiles.get(rulePath);
        if (data !== undefined) await writeExclusive(path.join(ignoreRoot, rulePath), data);
      } else {
        const rule = entries.find((entry) => path.posix.basename(entry.path) === '.gitignore');
        if (rule) {
          const { data } = await readRegular(path.join(root, rule.path), ignoreBudget, rule.stat);
          ignoreRules.files.push({ path: rule.path, data });
          await writeExclusive(path.join(ignoreRoot, rule.path), data);
        }
      }
    }
    if (!parentIgnored) {
      // Real empty directories preserve Git's directory-only rules without trailing-slash ambiguity.
      for (const entry of entries) if (entry.stat.isDirectory()) await directoryChain(path.join(ignoreRoot, entry.path), true);
    }
    const ignored = parentIgnored ? new Set() : await ignoredPaths(repository, ignoreRoot, entries.map((entry) => entry.path));
    for (const entry of entries) {
      const isIgnored = parentIgnored || ignored.has(entry.path);
      if (entry.stat.isDirectory()) {
        if (isIgnored) excluded.push({ path: entry.path, reason: 'gitignored' });
        if (!isIgnored || trackedParents.has(entry.path)) {
          safeRelative(entry.path);
          await visit(entry.path, isIgnored);
        }
      } else if (isIgnored && !trackedSet.has(entry.path)) {
        excluded.push({ path: entry.path, reason: 'gitignored' });
      } else {
        safeRelative(entry.path);
        if (!entry.stat.isFile() || entry.stat.nlink !== 1) throw error(`symlink, hardlink, or special file: ${entry.path}`);
        if (files.length >= cap.maxFiles) throw error('file limit exceeded');
        files.push(entry);
        const sourceReason = excludedReason(entry.path);
        if (pathPolicy === 'collect-output' && sourceReason) {
          policyExceptions.push({ path: entry.path, reason: 'reviewer-test-source-or-fixture', sourceExclusionReason: sourceReason });
        }
      }
    }
    await checkChain(chain);
  }
  await visit();
  files.sort((a, b) => compare(a.path, b.path));
  excluded.sort((a, b) => compare(a.path, b.path));
  return { tracked, files, excluded, policyExceptions, ignoreRules: frozenIgnoreRules ?? ignoreRules };
}

async function treeFromFiles(repository, indexFile, files) {
  await git(repository, ['read-tree', '--empty'], { indexFile });
  const records = [];
  for (const file of files) {
    const oid = (await git(repository, ['hash-object', '-w', '--stdin', '--no-filters'], { input: file.data })).toString().trim();
    if (!/^[a-f0-9]{40}$/u.test(oid)) throw error('invalid Git blob identity');
    records.push(`${file.mode} ${oid}\t${file.path}\0`);
  }
  if (records.length) await git(repository, ['update-index', '-z', '--index-info'], { input: records.join(''), indexFile });
  return (await git(repository, ['write-tree'], { indexFile })).toString().trim();
}

function manifestEntry(file) {
  return { path: file.path, sha256: sha256(file.data), size: file.data.length, mode: file.mode };
}

async function verifyMaterialization(worktree, manifestEntries, cap) {
  const expected = new Map(manifestEntries.map((entry) => [entry.path, entry]));
  const listing = await walk(worktree, cap, { allowGitFile: true });
  if (listing.files.length !== expected.size || listing.excluded.length) {
    throw error('materialized worktree file set differs from snapshot');
  }
  const budget = newBudget(cap);
  for (const file of listing.files) {
    const entry = expected.get(file.path);
    if (!entry) throw error(`unexpected materialized file: ${file.path}`);
    const { data, stat } = await readRegular(path.join(worktree, file.path), budget, file.stat);
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    if (data.length !== entry.size || sha256(data) !== entry.sha256 || mode !== entry.mode) {
      throw error(`materialized bytes or mode differ from snapshot: ${file.path}`);
    }
  }
}

/** Source-read-only observation. Before prepareWorkspace, an external scratchRoot is required. */
export async function fingerprintSource(source, { scratchRoot } = {}) {
  const root = await sourceRoot(source);
  const scratchBase = scratchRoot ?? sourceScratchRoots.get(root);
  if (typeof scratchBase !== 'string' || !path.isAbsolute(scratchBase)) {
    throw error('fingerprintSource requires an absolute scratchRoot before prepareWorkspace');
  }
  const resolvedScratch = path.resolve(scratchBase);
  if (inside(root, resolvedScratch) || inside(resolvedScratch, root)) throw error('source and scratchRoot must not overlap');
  await directoryChain(resolvedScratch, true);
  const scratch = await fs.mkdtemp(path.join(resolvedScratch, 'fingerprint-'));
  const repository = path.join(scratch, 'repository');
  await initRepository(repository);
  const cap = limits();
  const budget = newBudget(cap);
  const listing = await selectSource(root, repository, scratch, cap);
  const entries = [];
  for (const file of listing.files) {
    const { data, stat } = await readRegular(path.join(root, file.path), budget, file.stat);
    entries.push({ path: file.path, sha256: sha256(data), size: data.length, mode: stat.mode & 0o777 });
  }
  const metadata = [];
  let head, packedRefs;
  let metadataEntries = 0;
  async function inspect(relative) {
    if (++metadataEntries > cap.maxFiles * 4 + 100) throw error('Git metadata entry limit exceeded');
    const target = path.join(root, '.git', relative);
    const stat = await optionalStat(target);
    if (!stat) { metadata.push({ path: `.git/${relative}`, missing: true }); return; }
    if (stat.isDirectory()) {
      const chain = await directoryChain(target);
      for await (const entry of await fs.opendir(target)) {
        if (/[\\\x00-\x1f\x7f]/u.test(entry.name)) throw error('unsafe Git metadata name');
        await inspect(`${relative}/${entry.name}`);
      }
      await checkChain(chain);
    } else {
      const { data } = await readRegular(target, budget, stat);
      if (relative === 'HEAD') head = data.toString().trim();
      if (relative === 'packed-refs') packedRefs = data.toString();
      metadata.push({ path: `.git/${relative}`, sha256: sha256(data), size: data.length, mode: stat.mode & 0o777 });
    }
  }
  for (const name of ['HEAD', 'index', 'config', 'config.worktree', 'packed-refs', 'refs', 'hooks', 'info',
    'logs', 'shallow', 'ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD', 'MERGE_MSG', 'CHERRY_PICK_HEAD',
    'REVERT_HEAD', 'BISECT_LOG', 'index.lock', 'config.lock', 'HEAD.lock', 'packed-refs.lock', 'objects/info']) await inspect(name);
  entries.sort((a, b) => compare(a.path, b.path));
  metadata.sort((a, b) => compare(a.path, b.path));
  const observation = { entries, metadata, excluded: listing.excluded };
  // Ignore index refreshes, staging, unrelated branches and ref packing.
  const ref = head?.startsWith('ref: ') ? head.slice(5) : null;
  const loose = ref && metadata.find(m => m.path === '.git/' + ref)?.sha256;
  const packed = ref && !loose && packedRefs?.split('\n').find(line => line.endsWith(' ' + ref));
  const base = sha256(JSON.stringify([head, loose || (packed && sha256(packed.split(' ')[0] + '\n')) || null]));
  return { version: 1, base, digest: sha256(JSON.stringify(observation)), ...observation,
    notice: 'Read-only observation only; concurrent changes have no attributed actor. Excluded paths and Git objects are not hashed.' };
}

/** Create a standalone Host-owned snapshot. Only the returned object can collect artifacts. */
export async function prepareWorkspace({ source, runsRoot, runId, maxBytes, maxFiles } = {}) {
  const cap = limits(maxBytes, maxFiles);
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(runId)) throw error('invalid runId');
  if (typeof runsRoot !== 'string' || !path.isAbsolute(runsRoot)) throw error('runsRoot must be absolute');
  const root = await sourceRoot(source);
  const runs = path.resolve(runsRoot);
  if (inside(root, runs) || inside(runs, root)) throw error('source and runsRoot must not overlap');
  await directoryChain(runs, true);
  const runRoot = path.join(runs, runId);
  await fs.mkdir(runRoot, { mode: 0o700 });
  const sourceFingerprint = await fingerprintSource(root, { scratchRoot: runRoot });
  const repository = path.join(runRoot, 'repository');
  const worktree = path.join(runRoot, 'worktree');
  await initRepository(repository);
  const listing = await selectSource(root, repository, runRoot, cap);
  const { tracked } = listing;
  const excluded = [...listing.excluded];
  const budget = newBudget(cap);
  const files = [];
  for (const file of listing.files) {
    const { data, stat } = await readRegular(path.join(root, file.path), budget, file.stat);
    files.push({ path: file.path, data, mode: stat.mode & 0o111 ? '100755' : '100644' });
  }
  const present = new Set(files.map((file) => file.path));
  for (const relative of tracked) {
    const reason = excludedReason(relative);
    if (reason && !excluded.some((entry) => entry.path === relative)) excluded.push({ path: relative, reason });
  }
  const tree = await treeFromFiles(repository, path.join(runRoot, 'snapshot.index'), files);
  const baselineCommit = (await git(repository, ['commit-tree', tree], { input: 'Host candidate snapshot\n' })).toString().trim();
  await git(repository, ['update-ref', 'refs/heads/snapshot', baselineCommit]);
  await git(repository, ['worktree', 'add', '--detach', '--', worktree, baselineCommit]);
  const snapshotEntries = files.map(manifestEntry);
  await verifyMaterialization(worktree, snapshotEntries, cap);
  const gitFile = path.join(worktree, '.git');
  await fs.chmod(gitFile, 0o444);
  const gitFileRecord = await readRegular(gitFile, newBudget({ maxBytes: 4096, maxFiles: 1 }));
  const afterFingerprint = await fingerprintSource(root, { scratchRoot: runRoot });
  const manifest = { version: 1, baselineCommit, pathPolicy: 'export-source', files: snapshotEntries,
    deleted: tracked.filter((relative) => !present.has(relative) && !excludedReason(relative)),
    excluded: excluded.sort((a, b) => compare(a.path, b.path)), limits: cap,
    sourceObservation: { before: sourceFingerprint.digest, after: afterFingerprint.digest,
      concurrentChangesObserved: sourceFingerprint.digest !== afterFingerprint.digest, attribution: 'none' } };
  const manifestPath = path.join(runRoot, 'manifest.json');
  await writeExclusive(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const workspace = { runRoot, repository, gitDirectory: repository, worktree, baselineCommit, manifest, manifestPath, sourceFingerprint,
    isolation: { requiredReadOnlyMounts: [repository, gitFile], writableMount: worktree,
      containerGitEnvironment: { GIT_DIR: '/git/worktrees/worktree', GIT_WORK_TREE: '/workspace' },
      notice: 'Backend must bind-mount repository at /git read-only, worktree at /workspace read-write, and worktree/.git read-only. Set containerGitEnvironment; never rewrite the Host .git file. chmod alone is not isolation.' } };
  workspaces.set(workspace, { root, runRoot, repository, worktree, baselineCommit,
    manifest: structuredClone(manifest), cap: { ...cap }, gitFileData: gitFileRecord.data,
    gitFileIdentity: { dev: gitFileRecord.stat.dev, ino: gitFileRecord.stat.ino },
    frozenIgnoreRules: listing.ignoreRules, files });
  sourceScratchRoots.set(root, runRoot);
  return workspace;
}

/**
 * Export permitted files, including untracked tests, without changing reviewer files/index/refs.
 * Stop the reviewer before collection. NOFOLLOW plus identity checks are defense in depth,
 * not an openat-based sandbox against a concurrently malicious Host process.
 */
export async function collectArtifacts(workspace) {
  const state = workspaces.get(workspace);
  if (!state) throw error('collectArtifacts requires the original prepareWorkspace return object');
  const { runRoot, repository, worktree, baselineCommit, manifest, cap } = state;
  await directoryChain(repository);
  await directoryChain(worktree);
  const gitFile = await readRegular(path.join(worktree, '.git'), newBudget({ maxBytes: 4096, maxFiles: 1 }));
  if (!gitFile.data.equals(state.gitFileData) || gitFile.stat.mode & 0o222 ||
      gitFile.stat.dev !== state.gitFileIdentity.dev || gitFile.stat.ino !== state.gitFileIdentity.ino) {
    throw error('worktree .git changed or is writable');
  }
  // Frozen Host-owned rules exclude generated output without letting reviewer rules hide evidence.
  const scratch = await fs.mkdtemp(path.join(runRoot, 'artifact-selection-'));
  const selectionRepository = path.join(scratch, 'repository');
  await initRepository(selectionRepository);
  const listing = await selectSource(worktree, selectionRepository, scratch, cap, {
    tracked: manifest.files.map((entry) => entry.path), frozenIgnoreRules: state.frozenIgnoreRules, pathPolicy: 'collect-output',
  });
  const budget = newBudget(cap);
  const current = [];
  for (const file of listing.files) {
    const { data, stat } = await readRegular(path.join(worktree, file.path), budget, file.stat);
    current.push({ path: file.path, data, mode: stat.mode & 0o111 ? '100755' : '100644' });
  }
  const artifacts = path.join(runRoot, 'artifacts');
  await fs.mkdir(artifacts, { mode: 0o700 });
  const filesRoot = path.join(artifacts, 'files');
  const baselineRoot = path.join(artifacts, 'baseline');
  await fs.mkdir(filesRoot, { mode: 0o700 });
  await fs.mkdir(baselineRoot, { mode: 0o700 });
  for (const file of current) await writeExclusive(path.join(filesRoot, file.path), file.data, file.mode === '100755' ? 0o700 : 0o600);
  for (const file of state.files) await writeExclusive(path.join(baselineRoot, file.path), file.data, file.mode === '100755' ? 0o700 : 0o600);
  // A separate proof repository prevents any mutation of the reviewer repository or index.
  const proofRepository = path.join(artifacts, 'proof.git');
  await initRepository(proofRepository);
  const indexFile = path.join(artifacts, 'proof.index');
  const beforeTree = await treeFromFiles(proofRepository, indexFile, state.files);
  const afterTree = await treeFromFiles(proofRepository, indexFile, current);
  const patch = await git(proofRepository, ['diff-tree', '--no-commit-id', '-r', '--patch', '--binary',
    '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', beforeTree, afterTree],
  { maxOutput: Math.min(MAX_GIT_OUTPUT, cap.maxBytes * 4 + cap.maxFiles * 4096) });
  const patchPath = path.join(artifacts, 'changes.patch');
  await writeExclusive(patchPath, patch);
  const currentEntries = current.map(manifestEntry);
  const previous = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const next = new Map(currentEntries.map((entry) => [entry.path, entry]));
  const changes = [];
  for (const entry of currentEntries) {
    const old = previous.get(entry.path);
    if (!old) changes.push({ path: entry.path, status: 'added', after: entry });
    else if (old.sha256 !== entry.sha256 || old.mode !== entry.mode) changes.push({ path: entry.path, status: 'modified', before: old, after: entry });
  }
  for (const entry of manifest.files) if (!next.has(entry.path)) changes.push({ path: entry.path, status: 'deleted', before: entry });
  changes.sort((a, b) => compare(a.path, b.path));
  const artifactManifest = { version: 1, baselineCommit, baselineManifestSha256: sha256(`${JSON.stringify(manifest, null, 2)}\n`),
    beforeTree, afterTree, patchSha256: sha256(patch), files: currentEntries, baseline: manifest.files,
    changes, excluded: listing.excluded, ignorePolicy: 'frozen-baseline', pathPolicy: 'collect-output',
    policyExceptions: listing.policyExceptions, limits: cap, source: manifest.sourceObservation,
    notice: 'Evidence export only. Candidate code was not executed. Concurrent source changes have no attributed actor.' };
  const manifestPath = path.join(artifacts, 'manifest.json');
  await writeExclusive(manifestPath, `${JSON.stringify(artifactManifest, null, 2)}\n`);
  return { artifacts, filesRoot, baselineRoot, patchPath, manifestPath, manifest: artifactManifest };
}
