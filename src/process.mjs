import { spawn } from 'node:child_process';

// No shell interpolation or inherited tool credentials at the Host boundary.
export function hostEnv() {
  return Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'XDG_RUNTIME_DIR', 'CONTAINER_HOST', 'CONTAINER_CONNECTION'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

export function command(executable, args, { cwd, input, signal, timeoutMs = 30000, maxBytes = 65536, env = hostEnv(), supervised = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('CANCELLED_BEFORE_EXECUTION'));
    const child = spawn(executable, args, { cwd, env, stdio: supervised ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], detached: true });
    const chunks = { stdout: [], stderr: [] }, clipped = { stdout: false, stderr: false };
    let bytes = 0, truncated = false, timedOut = false, cancelled = false;
    let confirmation = '', forced;
    if (supervised) child.stdio[3].on('data', data => { confirmation += data; });
    const kill = () => {
      if (!child.pid || forced) return;
      const force = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } };
      if (!supervised) return force();
      child.kill('SIGTERM');
      forced = setTimeout(force, 2000);
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const abort = () => { cancelled = true; kill(); };
    signal?.addEventListener('abort', abort, { once: true });
    const capture = (data, stream) => {
      const remaining = Math.max(0, maxBytes - bytes);
      bytes += data.length;
      if (data.length > remaining) { truncated = true; clipped[stream] = true; }
      if (remaining) chunks[stream].push(data.subarray(0, remaining));
    };
    child.stdout.on('data', data => capture(data, 'stdout'));
    child.stderr.on('data', data => capture(data, 'stderr'));
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (exitCode, exitSignal) => {
      clearTimeout(timer); clearTimeout(forced);
      signal?.removeEventListener('abort', abort);
      // Decode once so chunk boundaries cannot split valid characters. Streaming
      // decode deliberately omits an incomplete terminal character at a byte cap.
      const decode = stream => new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(chunks[stream]), { stream: clipped[stream] });
      resolve({ ...(supervised ? { quiescent: confirmation === "reaped" } : {}), exitCode, signal: exitSignal, stdout: decode('stdout'), stderr: decode('stderr'), truncated, timedOut, cancelled });
    });
    child.stdin.end(input);
  });
}

export async function checked(executable, args, options) {
  const result = await command(executable, args, options);
  if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.truncated) {
    const error = new Error(`HOST_COMMAND_FAILED: ${executable} ${args[0]} (exit=${result.exitCode}, timeout=${result.timedOut})`);
    error.result = result;
    throw error;
  }
  return result;
}
