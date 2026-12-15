import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { managedSpawnSpec, sdkProcess } from '../src/claude.mjs';

const packageRoot = process.env.DSH_REVIEW_SUBPROCESS_PACKAGE;
test('real DSH subprocess Service: SDK argv, environment replacement and range cleanup', { skip: !packageRoot }, async () => {
  assert.ok(path.isAbsolute(packageRoot));
  const require = createRequire(path.join(packageRoot, 'package.json'));
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')));
  const { default: LocalSubprocessRuntime } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-subprocess-local')));
  const ctx = new Context();
  const fiber = await ctx.plugin(LocalSubprocessRuntime);
  const artifacts = fileURLToPath(new URL('./artifacts/', import.meta.url));
  await mkdir(artifacts, { recursive: true });
  const cwd = await mkdtemp(path.join(artifacts, 'harness-seam-'));
  const previous = process.env.DSH_REVIEW_AMBIENT_SENTINEL;
  process.env.DSH_REVIEW_AMBIENT_SENTINEL = 'must-not-reach-child';
  let handle;
  try {
    handle = ctx.subprocess.spawn(managedSpawnSpec({ command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({marker:"MANAGED_SDK_SEAM",sentinel:process.env.DSH_REVIEW_AMBIENT_SENTINEL??null,pinned:process.env.REVIEW_PINNED}))'],
      cwd, env: { PATH: process.env.PATH, REVIEW_PINNED: 'yes' } }));
    const child = sdkProcess(handle);
    const exited = once(child, 'exit');
    child.stdin.end();
    let stdout = '';
    for await (const chunk of child.stdout) stdout += chunk;
    const [exitCode] = await exited;
    assert.equal(exitCode, 0);
    assert.deepEqual(JSON.parse(stdout), { marker: 'MANAGED_SDK_SEAM', sentinel: null, pinned: 'yes' });
    const timeout = AbortSignal.timeout(5000);
    assert.equal(await handle.waitForExit(timeout), true);
    await writeFile(path.join(cwd, 'result.json'), JSON.stringify({ exitCode, environmentReplacement: true, quiescence: true, packageRoot }, null, 2));
  } finally {
    if (previous === undefined) delete process.env.DSH_REVIEW_AMBIENT_SENTINEL;
    else process.env.DSH_REVIEW_AMBIENT_SENTINEL = previous;
    handle?.terminate();
    await fiber.dispose();
  }
});
