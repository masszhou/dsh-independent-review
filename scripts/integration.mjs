// Run from the plugin checkout with a DSH source tree, including dev dependencies.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = resolve(process.env.DSH_SOURCE || '../../deepseek-harness-privacy');
const script = new URL('./fixture.mjs', import.meta.url);
const result = spawnSync(process.execPath, ['--import', './node_modules/tsx/dist/esm/index.mjs', '--input-type=module'], {
  cwd, input: readFileSync(script), stdio: ['pipe', 'inherit', 'inherit'],
  env: { PATH: process.env.PATH, HOME: process.env.HOME, TSX_TSCONFIG_PATH: join(cwd, 'tsconfig.json'),
    DSH_REVIEW_TEST_IMAGE: process.env.DSH_REVIEW_TEST_IMAGE,
    REVIEW_PLUGIN: fileURLToPath(new URL('../index.mjs', script)),
    REVIEW_LIVE: process.env.REVIEW_LIVE === 'sonnet' ? 'sonnet' : '' },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
