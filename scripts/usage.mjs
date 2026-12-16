// Operator-only. The plugin and the reviewer never receive database credentials.
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULTS } from '../src/manager.mjs';

const [mode, database] = process.argv.slice(2);
const rows = [];
if (mode === '--gateway') {
  if (!database || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(database)) throw new Error('Expected the LiteLLM PostgreSQL container name');
  const input = `BEGIN READ ONLY;
SELECT json_build_object('session', session_id, 'startedUTC', min("startTime"),
  'models', string_agg(distinct model, ', '), 'requests', count(*),
  'tokens', sum(total_tokens), 'gatewayUsd', round(sum(spend)::numeric, 9))
FROM "LiteLLM_SpendLogs"
WHERE session_id ~ '^claude-review-[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$'
GROUP BY session_id ORDER BY min("startTime");
ROLLBACK;`;
  const result = execFileSync('podman', ['exec', '-i', database, 'sh', '-c',
    'exec psql -X -qtA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input, encoding: 'utf8', maxBuffer: 16 << 20 });
  for (const line of result.trim().split('\n')) if (line) rows.push(JSON.parse(line));
} else {
  const root = mode ?? DEFAULTS.runsRoot;
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const filename = join(root, dir.name, 'usage.json');
    const data = await readFile(filename, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (data === null) continue;
    const { childId, startedAt, model, requests, totalTokens, complete, estimatedUsd, task } = JSON.parse(data);
    if (task === null && !requests) continue;
    rows.push({ task: task?.taskId, round: task?.round, session: childId, startedUTC: startedAt, model, requests, tokens: totalTokens, complete, estimatedUsd });
  }
  rows.sort((a, b) => a.startedUTC.localeCompare(b.startedUTC));
}
const key = mode === '--gateway' ? 'gatewayUsd' : 'estimatedUsd';
console.table(rows);
console.log(JSON.stringify({ reviews: rows.length, tokens: rows.reduce((n, r) => n + r.tokens, 0),
  [key]: rows.some(r => r.complete === false || r[key] == null) ? null : Number(rows.reduce((n, r) => n + r[key], 0).toFixed(9)),
  incomplete: rows.filter(r => r.complete === false || r[key] == null).length }));
