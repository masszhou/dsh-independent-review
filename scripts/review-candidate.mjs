import { mkdir, mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checked } from '../src/process.mjs';
import { executeReview } from '../src/manager.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const artifacts = path.join(project, 'tests/artifacts');
await mkdir(artifacts, { recursive: true });
const budgetPath = path.join(artifacts, 'model-budget.json');
const budget = JSON.parse(await readFile(budgetPath, 'utf8'));
if (!budget.probes.some(p => p.kind === 'active-review' && p.state === 'completed')) throw new Error('SUCCESSFUL_REAL_PREFLIGHT_REQUIRED');
if (budget.reviews.length >= budget.reviewLimit) throw new Error('REVIEW_BUDGET_EXHAUSTED');
const root = await mkdtemp(path.join(artifacts, 'independent-review-'));
const source = path.join(root, 'source');
await mkdir(source);
const names = ['index.mjs', 'package.json', 'package-lock.json', 'README.md', 'Containerfile', '.gitignore', 'cordis.patch.yml', 'tests/fixtures/model-preflight.json', 'docs/reviews/round1-resolution.md', '.containerignore', 'icon.svg', 'locale/en.json', 'locale/zh.json'];
for (const directory of ['src', 'tests']) {
  for (const name of await readdir(path.join(project, directory))) {
    if (name.endsWith('.mjs')) names.push(`${directory}/${name}`);
  }
}
const manifest = [];
for (const name of names.sort()) {
  const target = path.join(source, name);
  await mkdir(path.dirname(target), { recursive: true });
  const bytes = await readFile(path.join(project, name));
  await writeFile(target, bytes);
  manifest.push({ path: name, sha256: createHash('sha256').update(bytes).digest('hex') });
}
await writeFile(path.join(root, 'candidate-manifest.json'), JSON.stringify(manifest, null, 2));
const git = args => checked('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Review Candidate', '-c', 'user.email=review@invalid', ...args], { cwd: source, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
await git(['init', '--initial-branch=review-candidate']);
await git(['add', '.']);
await git(['commit', '-m', 'Fixed independent review candidate']);
const commit = (await git(['rev-parse', 'HEAD'])).stdout.trim();
const runId = randomUUID();
const round = budget.reviews.length + 1;
budget.reviews.push({ runId, root, commit, round, state: 'started', startedAt: new Date().toISOString() });
await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ runId, root, commit, round }));
const instructions = `Independent Verification Engineer. Round ${round}/2. Fixed exported candidate commit: ${commit}. Read /candidate/manifest.json for the exact snapshot. Read docs/reviews/round1-resolution.md for prior findings and exact corrections; independently challenge their adequacy. Host full regression after corrections: 84/84 passed, including actual Podman and actual DSH subprocess Service, with no skips. The FIFO fixture may explicitly skip under Linux seccomp; do not weaken container permissions. Scope: this dsh-claude-review package only. Main workspace, credentials, browser, business systems and container sockets are unavailable and forbidden. Do NOT invoke an actual model or run any probe script. Network disabled.\nPrepare offline dependencies with: cp -R /opt/review-deps/node_modules /workspace/\nThese public fixed dependencies are part of the tool image. Run node --test tests/*.test.mjs (real Podman tests are intentionally skipped inside the nested container; do not attempt nested Podman). Read tests/fixtures/model-preflight.json for the real sanitized fixture. The Host independently verified nonroot/cap0/NoNewPrivs/seccomp, readonly Git, shell/link escape refusal, exact-IP network control/ENETUNREACH, timeout and daemon-side expiry. Treat those Host checks as bounded preflight evidence, not proof of your untested claims.\nTry to disprove the key contracts: source snapshot never changes the original; ignored and sensitive files are not exported; tool inputs cannot choose Host cwd/model/backend; read/write are container-only; forbidden tools/models or unknown execution fail closed; cancellation and teardown cannot return success early; tracked and untracked test changes survive collection; API output is bounded; the DSH tool requires Host Full access and preserves job ownership.\nKnown declared limitations: Node has no openat; arbitrary concurrent malicious Host mutation is outside threat model. Source linked worktrees/submodules/split or sparse indexes are unsupported. Model response checking does not guarantee zero upstream alternative-model requests. Offline image supplies Node/Python/Git rather than arbitrary project dependencies. CLI built-in registry labels are not executable tools. Do not restate these as novel defects unless you show a stronger incorrect claim in code.\nWrite and execute independent counterexample tests rather than only rerunning existing tests. Prefer reproducible safety bugs and lifecycle errors over style. For every finding give P0/P1/P2/P3, exact file and line, reproduction command and actual exit code. If validating a fix, save a minimal patch and test but restore the candidate source afterward. Save report.md, results.json, integrity.json and any corrections/ patch files. State original baseline and source-restoration hashes. Save REVIEW.md too for the standard collector. This is one-shot: return all evidence paths and uncovered areas. Do not commit, merge, change Git metadata or permissions.`;
if (process.argv.includes('--prepare-only')) {
  budget.reviews.at(-1).state = 'prepared';
  budget.reviews.at(-1).route = 'installed-claude_review';
  await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
  await writeFile(path.join(root, 'review-request.json'), JSON.stringify({ source, instructions, commit, root, round, reservationId: runId }, null, 2));
  console.log(JSON.stringify({ source, requestPath: path.join(root, 'review-request.json'), action: 'invoke installed claude_review exactly once; then bind the returned runId and jobId to this reservation' }));
  process.exit(0);
}
const result = await executeReview({ source, runId, instructions,
  config: { runsRoot: path.join(root, 'runs'), maxTurns: 60, maxBudgetUsd: 8, timeoutMs: 900000 },
  onProgress: stage => console.log(stage),
});
budget.reviews.at(-1).state = result.status;
budget.reviews.at(-1).evidencePath = result.evidencePath;
await writeFile(budgetPath, JSON.stringify(budget, null, 2), { mode: 0o600 });
await writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
if (result.status !== 'completed') process.exitCode = 1;
