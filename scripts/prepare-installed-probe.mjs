import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checked } from '../src/process.mjs';

// Preparation only: never import or invoke the model runner.
const artifacts = fileURLToPath(new URL('../tests/artifacts/', import.meta.url));
const ledgerPath = path.join(artifacts, 'model-budget.json');
const budget = JSON.parse(await readFile(ledgerPath, 'utf8'));
if (budget.probes.length !== 5 || budget.probes.length >= budget.probeLimit) throw new Error('PROBE_BUDGET_EXHAUSTED_OR_UNEXPECTED');
const root = await mkdtemp(path.join(artifacts, 'installed-probe-'));
const source = path.join(root, 'source');
await mkdir(source);
const git = args => checked('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', ...args],
  { cwd: source, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
await git(['init']);
await writeFile(path.join(source, 'sum.cjs'), 'exports.add = (a, b) => a + b;\n');
await git(['add', 'sum.cjs']);
await git(['commit', '-m', 'Synthetic installation baseline']);
await writeFile(path.join(source, 'sum.cjs'), 'exports.add = (a, b) => a - b;\n');
await writeFile(path.join(source, 'requirements.txt'), 'add(a,b) must return mathematical addition. This untracked requirement belongs to the candidate.\n');
await writeFile(path.join(source, 'unicode.txt'), '漢字🙂');
const instructions = `Synthetic installation smoke only, not another review of the plugin. Use only this tiny arithmetic fixture. No network or dependency installation.
Use the read tool for sum.cjs and requirements.txt. Then use the read tool on unicode.txt with offset=0,maxBytes=4: expect text=漢,nextOffset=3. Read offset=3,maxBytes=4: expect 字,nextOffset=6. Read offset=6,maxBytes=4: expect 🙂,nextOffset=10. Record actual returned fields. If a page is corrupted, report SMOKE_UTF8_FAILED; do not bypass it using exec.
Use exec to create the test directory. Use the write tool to create test/token-regression.test.cjs with node:test and node:assert/strict proving add(2,3) must be 5. Use exec to run node --test test/token-regression.test.cjs and record its real nonzero exit. Do not edit sum.cjs or any candidate baseline file.
Also execute node -e "const b=Buffer.from('€漢🙂');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),100)" and record the exact text and exit code.
Write REVIEW.md with the reproducible arithmetic defect, test exit code, UTF-8 observations, exclusions from /candidate/manifest.json and restoration status. Use all three supplied tools. Finish SYNTHETIC_REVIEW_COMPLETE with a concise factual summary. Keep the generated test. Do not inspect plugin implementation, launch another model, or perform an additional code review.`;
const reservationId = randomUUID();
budget.probes.push({ runId: reservationId, reservationId, root, kind: 'active-review', route: 'installed-claude_review', state: 'prepared', startedAt: new Date().toISOString() });
await writeFile(ledgerPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
await writeFile(path.join(root, 'request.json'), JSON.stringify({ source, instructions, reservationId }, null, 2), { flag: 'wx' });
await writeFile(path.join(root, 'instructions.md'), instructions, { flag: 'wx' });
console.log(JSON.stringify({ source, root, reservationId, probe: budget.probes.length, action: 'Invoke installed claude_review exactly once after installing the qualified release.' }));
