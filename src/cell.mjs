import { randomUUID } from 'node:crypto';
import { mkdir, rename, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { command } from './process.mjs';

const launcher = fileURLToPath(new URL('./cell.py', import.meta.url));

// The model runs in DSH. Only verification commands enter this boundary.
// No fallback to an unconfined shell if any prerequisite is unavailable.
export class CellBackend {
  constructor({ signal, onEvent = () => {} }) {
    this.signal = signal;
    this.onEvent = onEvent;
    this.stopped = false;
  }

  async start(workspace) {
    if (this.stopped || this.workspace || process.platform !== 'linux') throw new Error('CELL_BACKEND_UNAVAILABLE');
    const { runRoot, worktree, gitDirectory, manifestPath } = workspace;
    this.temp = path.join(runRoot, 'command-tmp');
    await mkdir(this.temp, { mode: 0o700 });
    // The .git pointer cannot be made read-only by an additive Landlock grant
    // on its parent. Park it outside that grant and use a fixed GIT_DIR.
    this.pointer = path.join(runRoot, 'protected-git-pointer');
    await rename(path.join(worktree, '.git'), this.pointer);
    this.workspace = workspace;
    this.argv = ['-IS', launcher, worktree, gitDirectory, manifestPath, this.temp];
    const proof = await this.execute(`set -eu
test -r "$REVIEW_MANIFEST"
test "$(git rev-parse HEAD)" = "${workspace.baselineCommit}"
if cat ../protected-git-pointer 2>/dev/null; then exit 1; fi
if (echo x > ../outside) 2>/dev/null; then exit 1; fi
python3 -I -S - <<'PY'
import socket
try:
    socket.socket()
except PermissionError:
    pass
else:
    raise RuntimeError("network isolation unavailable")
PY
node -e "console.log('ready')"`);
    if (proof.exitCode || proof.stdout.trim() !== 'ready') throw new Error('CELL_ISOLATION_PROBE_FAILED');
    const facts = { backend: 'cell', filesystem: 'landlock', syscallFilter: 'seccomp', network: 'none', metadata: 'read-only' };
    this.onEvent({ stage: 'isolation-ready', ...facts });
    return facts;
  }

  async execute(script, { timeoutMs = 30000 } = {}) {
    if (!this.workspace || this.stopped || this.active || this.unknown || this.signal.aborted) throw new Error('BACKEND_UNAVAILABLE');
    if (typeof script !== 'string' || script.length > 65536 || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('INVALID_EXECUTION_REQUEST');
    const executionId = randomUUID();
    this.onEvent({ stage: 'execution-started', executionId });
    this.active = command('/usr/bin/python3', [...this.argv, String(Math.ceil(timeoutMs / 1000) + 2)], {
      supervised: true, cwd: '/', env: { PATH: '/usr/bin:/bin' }, input: script, signal: this.signal, timeoutMs,
    });
    try {
      const result = await this.active;
      if (!result.quiescent) {
        this.unknown = true;
        throw new Error('COMMAND_CLEANUP_UNVERIFIED');
      }
      if (result.timedOut || result.cancelled || result.exitCode === null) throw new Error('EXECUTION_STOPPED_NO_RETRY');
      this.onEvent({ stage: 'execution-completed', executionId, exitCode: result.exitCode, truncated: result.truncated });
      return { executionId, ...result, exitCodeOrigin: 'cell', commandStartUncertain: result.exitCode === 126 };
    } finally { this.active = undefined; }
  }

  async close() {
    this.stopped = true;
    await this.active;
    if (this.unknown) throw new Error('COMMAND_CLEANUP_UNVERIFIED');
    if (!this.workspace) return;
    const { worktree } = this.workspace;
    const target = path.join(worktree, '.git');
    if (await realpath(worktree) !== worktree || await lstat(target).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    })) throw new Error('WORKTREE_POINTER_CONFLICT');
    await rename(this.pointer, target);
    this.workspace = undefined;
    this.onEvent({ stage: 'isolation-removed' });
  }
}
