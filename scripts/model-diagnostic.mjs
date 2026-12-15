import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runClaude } from '../src/claude.mjs';

const artifacts = fileURLToPath(new URL('../tests/artifacts/', import.meta.url));
await mkdir(artifacts, { recursive: true });
const budgetPath = path.join(artifacts, 'model-budget.json');
const budget = JSON.parse(await readFile(budgetPath, 'utf8'));
if (budget.probes.length >= budget.probeLimit) throw new Error('PROBE_BUDGET_EXHAUSTED');
const root = await mkdtemp(path.join(artifacts, 'model-diagnostic-'));
const runId = randomUUID();
budget.probes.push({ runId, root, kind: 'model-identity-diagnostic', state: 'started', startedAt: new Date().toISOString() });
await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ runId, root, probe: budget.probes.length }));
const events = [];
let result;
try {
  result = await runClaude({ cwd: root, prompt: 'This is a model identity telemetry diagnostic, NOT a code review. Do not call any tools. Return exactly MODEL_USAGE_DIAGNOSTIC.',
    backend: { execute: async () => { throw new Error('DIAGNOSTIC_TOOL_EXECUTION_FORBIDDEN'); } },
    maxTurns: 2, maxBudgetUsd: 0.5, timeoutMs: 60000, onEvent: event => { events.push(event); console.log(JSON.stringify(event)); } });
  budget.probes.at(-1).state = 'completed';
} catch (error) {
  result = { status: 'failed', message: error.message };
  budget.probes.at(-1).state = 'failed';
  process.exitCode = 1;
} finally {
  budget.probes.at(-1).evidencePath = path.join(root, 'diagnostic.json');
  await writeFile(path.join(root, 'diagnostic.json'), JSON.stringify({ runId, result, events }, null, 2), { mode: 0o600, flag: 'wx' });
  await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
}
console.log(JSON.stringify(result));
