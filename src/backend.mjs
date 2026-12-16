import { randomUUID } from 'node:crypto';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { checked, command } from './process.mjs';

export const DEFAULT_IMAGE = 'localhost/dsh-claude-review-tools:1.0.0';
const PROOF = `const fs=require('fs'); const s=fs.readFileSync('/proc/self/status','utf8'); console.log(JSON.stringify({uid:process.getuid(),capEff:s.match(/^CapEff:\\s*(.*)$/m)[1],noNewPrivs:s.match(/^NoNewPrivs:\\s*(.*)$/m)[1],seccomp:s.match(/^Seccomp:\\s*(.*)$/m)[1],interfaces:fs.readdirSync('/sys/class/net')}))`;

export class PodmanBackend {
  constructor({ image = DEFAULT_IMAGE, podman = '/opt/homebrew/bin/podman', signal, onEvent = () => {}, lifetimeSeconds = 930 } = {}) {
    if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 3 || lifetimeSeconds > 1830) throw new Error('INVALID_CONTAINER_LIFETIME');
    this.lifetimeSeconds = lifetimeSeconds;
    this.image = image;
    this.podman = podman;
    this.signal = signal;
    this.onEvent = onEvent;
    this.name = `dsh-review-${randomUUID()}`;
    this.closed = false;
    this.started = false;
    this.active = false;
  }

  async start(workspace) {
    if (this.closed || this.started) throw new Error('BACKEND_INVALID_STATE');
    const worktree = await realpath(workspace.worktree);
    const git = await realpath(workspace.gitDirectory);
    const gitFile = path.join(worktree, '.git');
    const stat = await lstat(gitFile);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('INVALID_WORKTREE_GIT_FILE');
    const manifest = workspace.manifestPath ? await realpath(workspace.manifestPath) : null;
    if (manifest) {
      const stat = await lstat(manifest);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('INVALID_CANDIDATE_MANIFEST');
    }
    for (const mount of [worktree, git, gitFile, ...(manifest ? [manifest] : [])]) {
      if (/[,:\n\r]/.test(mount)) throw new Error('UNSUPPORTED_MOUNT_PATH');
    }
    const imageResult = await checked(this.podman, ['image', 'inspect', '--format', '{{.Id}}', this.image], { signal: this.signal });
    const imageId = imageResult.stdout.trim().replace(/^sha256:/, '');
    if (!/^[a-f0-9]{64}$/.test(imageId)) throw new Error('IMAGE_ID_REQUIRED');
    this.imageId = imageId;
    // Only immutable Git metadata and this run's disposable files cross the boundary.
    const args = ['run', '-d', '--rm', `--timeout=${this.lifetimeSeconds}`, '--stop-timeout=1',
      '--http-proxy=false', '--unsetenv-all', '--env=PATH=/usr/local/bin:/usr/bin:/bin',
      '--image-volume=ignore', '--no-healthcheck', '--log-driver=none',
      '--name', this.name, '--label', 'dsh.claude-review=1',
      '--pull=never', '--network=none', '--read-only', '--read-only-tmpfs=false',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--userns=keep-id', '--user=1000:1000',
      '--pid=private', '--ipc=private', '--pids-limit=128', '--memory=768m', '--cpus=2',
      '--ulimit=nofile=1024:1024', '--tmpfs=/tmp:rw,nosuid,nodev,size=128m,mode=1777',
      '--volume', `${worktree}:/workspace:rw,nosuid,nodev`,
      '--volume', `${git}:/git:ro,nosuid,nodev`,
      '--volume', `${gitFile}:/workspace/.git:ro,nosuid,nodev`,
      ...(manifest ? ['--volume', `${manifest}:/candidate/manifest.json:ro,nosuid,nodev`] : []),
      '--workdir=/workspace', '--env=HOME=/tmp/home', '--env=TMPDIR=/tmp',
      '--env=GIT_CONFIG_NOSYSTEM=1', '--env=GIT_CONFIG_GLOBAL=/dev/null', '--env=GIT_OPTIONAL_LOCKS=0',
      '--env=REVIEW_MANIFEST=/candidate/manifest.json', '--env=GIT_DIR=/git/worktrees/worktree', '--env=GIT_WORK_TREE=/workspace',
      '--entrypoint=/usr/bin/sleep', imageId, 'infinity'];
    try {
      // Track the name before run: interruption may leave a created container.
      this.started = true;
      await checked(this.podman, args, { signal: this.signal });
      const proof = await this.execRaw(['node', '-e', PROOF]);
      const facts = JSON.parse(proof.stdout);
      if (facts.uid === 0 || !/^0+$/.test(facts.capEff) || facts.noNewPrivs !== '1' || facts.seccomp !== '2' || facts.interfaces.join(',') !== 'lo') throw new Error('ISOLATION_PROOF_FAILED');
      this.proof = { ...facts, imageId, network: 'none', metadata: 'read-only', backend: 'podman' };
      this.onEvent({ stage: 'isolation-ready', ...this.proof });
      return this.proof;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async execRaw(argv, { input, timeoutMs = 30000 } = {}) {
    if (!this.started || this.closed || this.signal?.aborted) throw new Error('BACKEND_UNAVAILABLE');
    return checked(this.podman, ['exec', '-i', this.name, ...argv], { input, timeoutMs, signal: this.signal });
  }

  async execute(script, { timeoutMs = 30000 } = {}) {
    if (!this.started || this.closed || this.signal?.aborted) throw new Error('BACKEND_UNAVAILABLE');
    if (this.active) throw new Error('CONCURRENT_EXECUTION_DENIED');
    if (typeof script !== 'string' || script.length > 65536 || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('INVALID_EXECUTION_REQUEST');
    this.active = true;
    const executionId = randomUUID();
    this.onEvent({ stage: 'execution-started', executionId });
    try {
      // The Host deadline owns timeout classification; child exit codes are data.
      // A timeout kills this exec client and then removes the whole owned container.
      const result = await command(this.podman, ['exec', '-i', this.name, '/bin/sh', '-s'], {
        input: script, timeoutMs, signal: this.signal,
      });
      let expired = result.timedOut || result.cancelled || result.exitCode === null;
      if (!expired && [124, 125, 137].includes(result.exitCode)) {
        // Reserved exec codes can also come from a reviewed command. Only accept
        // them while the owned container is verifiably still running.
        const state = await command(this.podman, ['inspect', '--format', '{{.State.Running}}', this.name], { timeoutMs: 3000, signal: this.signal });
        expired = state.exitCode !== 0 || state.timedOut || state.cancelled || state.stdout.trim() !== 'true';
      }
      this.onEvent({ stage: expired ? 'execution-unknown-or-stopped' : 'execution-completed', executionId, exitCode: result.exitCode, exitCodeOrigin: 'podman-exec', commandStartUncertain: result.exitCode === 125, truncated: result.truncated });
      if (expired) {
        await this.close();
        throw new Error('EXECUTION_STOPPED_NO_RETRY');
      }
      return { executionId, ...result, exitCodeOrigin: 'podman-exec', commandStartUncertain: result.exitCode === 125 };
    } finally { this.active = false; }
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      if (!this.started) return;
      // The exact random name is owned by this instance, never a caller-supplied target.
      const result = await command(this.podman, ['rm', '--force', '--ignore', this.name], { timeoutMs: 15000 });
      if (result.exitCode !== 0 || result.timedOut) throw new Error('CONTAINER_CLEANUP_UNKNOWN');
      const exists = await command(this.podman, ['container', 'exists', this.name]);
      if (exists.exitCode !== 1) throw new Error('CONTAINER_CLEANUP_UNVERIFIED');
      this.onEvent({ stage: 'isolation-removed', container: this.name });
    })();
    return this.closePromise;
  }
}
