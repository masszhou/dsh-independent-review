import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checked } from '../src/process.mjs';
import { executeReview } from '../src/manager.mjs';

const artifacts = fileURLToPath(new URL('../tests/artifacts/', import.meta.url));
await mkdir(artifacts, { recursive: true });
const root = await mkdtemp(path.join(artifacts, 'model-probe-'));
const source = path.join(root, 'source');
await mkdir(source);
const git = args => checked('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', ...args], { cwd: source, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
await git(['init']);
await writeFile(path.join(source, 'sum.cjs'), 'exports.add = (a, b) => a + b;\n');
await git(['add', 'sum.cjs']);
await git(['commit', '-m', 'Synthetic baseline']);
await writeFile(path.join(source, 'sum.cjs'), 'exports.add = (a, b) => a - b;\n');
await writeFile(path.join(source, 'requirements.txt'), 'add(a,b) must return mathematical addition. This untracked requirement is part of the candidate.\n');
const budgetPath = path.join(artifacts, 'model-budget.json');
let budget;
try { budget = JSON.parse(await readFile(budgetPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; budget = { probeLimit: 6, reviewLimit: 2, probes: [], reviews: [] }; }
if (budget.probes.length >= budget.probeLimit) throw new Error('PROBE_BUDGET_EXHAUSTED');
const runId = randomUUID();
budget.probes.push({ runId, root, kind: 'active-review', startedAt: new Date().toISOString(), state: 'started' });
await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ runId, root, probe: budget.probes.length }));
const result = await executeReview({ source, runId,
  instructions: 'Synthetic active-review preflight only. Use the read tool to inspect sum.cjs and requirements.txt. Use the write tool to create regression.test.cjs using node:test and node:assert/strict to prove add(2,3) should be 5. Use exec to run node --test regression.test.cjs and preserve the real nonzero exit code. Do not fix sum.cjs. Write REVIEW.md with the reproducible bug, actual test exit code, and confirmation that source was not edited. Use all three supplied tools. Finish with SYNTHETIC_REVIEW_COMPLETE and a concise factual summary.',
  config: { runsRoot: path.join(root, 'runs'), maxTurns: 12, maxBudgetUsd: 2, timeoutMs: 180000 },
  onProgress: stage => console.log(stage),
});
budget.probes.at(-1).state = result.status;
budget.probes.at(-1).evidencePath = result.evidencePath;
await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
await writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
if (result.status !== 'completed') process.exitCode = 1;
