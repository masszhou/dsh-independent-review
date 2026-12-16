import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Only called after prepareWorkspace has validated the host-owned runs directory.
// Serialize admissions across plugin instances. No transaction spans model I/O.
function transaction(root, fn) {
  const file = join(root, '.review-policy.sqlite');
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077) throw new Error('UNSAFE_REVIEW_LEDGER');
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA busy_timeout=1000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS rounds (
          run TEXT PRIMARY KEY, repo TEXT NOT NULL, base TEXT NOT NULL, anchor TEXT NOT NULL,
          candidate TEXT NOT NULL, task TEXT NOT NULL, round INTEGER NOT NULL,
          expires INTEGER NOT NULL, status TEXT NOT NULL, verdict TEXT, quota INTEGER, usage TEXT,
          UNIQUE(task, round)
        );
        CREATE INDEX IF NOT EXISTS by_repo ON rounds(repo);`);
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } finally { db.close(); }
  } finally { closeSync(fd); }
}

export function reserveRound({ config, source, workspace, anchor, runId, followUpReason }) {
  const { manifest, sourceFingerprint: { base } } = workspace;
  const repo = digest(resolve(source));
  const candidate = digest(manifest.files);
  const maxRounds = config.reviewPolicy.maxRounds;
  return transaction(config.runsRoot, db => {
    const now = Date.now();
    if (db.prepare("SELECT 1 FROM rounds WHERE repo=? AND status='running' AND expires>?").get(repo, now)) {
      throw new Error('REVIEW_ALREADY_RUNNING');
    }
    // A follow-up cannot claim a new budget by changing its brief or session.
    const matches = db.prepare('SELECT DISTINCT task FROM rounds WHERE repo=? AND (anchor=? OR base=? OR candidate=?)')
      .all(repo, anchor, base, candidate);
    if (matches.length > 1) throw new Error('REVIEW_TASK_AMBIGUOUS');
    const taskId = matches[0]?.task ?? randomUUID();
    const rows = db.prepare('SELECT * FROM rounds WHERE task=? ORDER BY round').all(taskId);
    if (rows.some(r => r.quota)) throw new Error('REVIEW_QUOTA_EXHAUSTED');
    if (rows.length >= maxRounds) throw new Error('REVIEW_ROUND_LIMIT');
    if (rows.some(r => r.candidate === candidate && ['PASS', 'FAIL'].includes(r.verdict))) {
      throw new Error('REVIEW_DUPLICATE_CANDIDATE');
    }
    if (rows.at(-1)?.verdict === 'PASS') throw new Error('REVIEW_ALREADY_PASSED');
    if (rows.length && !followUpReason?.trim()) throw new Error('REVIEW_FOLLOW_UP_REASON_REQUIRED');
    if (!rows.length && followUpReason) throw new Error('REVIEW_NO_PRIOR_ROUND: No matching prior review. For an initial review omit followUpReason or use "". For a follow-up check the original task and repository.');
    const round = rows.length + 1;
    db.prepare(`INSERT INTO rounds(run,repo,base,anchor,candidate,task,round,expires,status)
      VALUES (?,?,?,?,?,?,?,?,'running')`).run(runId, repo, base, anchor, candidate, taskId, round, now + config.timeoutMs + 60000);
    return { taskId, round, maxRounds, remainingRounds: maxRounds - round, candidate };
  });
}

export function finishRound(root, report, quota) {
  return transaction(root, db => {
    const verdict = report.status === 'completed' ? (report.result.verdict ?? null) : null;
    const updated = db.prepare("UPDATE rounds SET status=?, verdict=?, quota=?, usage=? WHERE run=? AND task=? AND status='running'")
      .run(report.status, verdict, Number(quota), JSON.stringify(report.usage), report.runId, report.task.taskId);
    if (updated.changes !== 1) throw new Error('REVIEW_LEDGER_MISMATCH');
    const rows = db.prepare('SELECT usage FROM rounds WHERE task=?').all(report.task.taskId).map(r => JSON.parse(r.usage));
    const total = { complete: rows.every(r => r?.complete), currency: 'USD' };
    for (const k of ['requests', 'metered', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
      total[k] = rows.reduce((n, r) => n + (r?.[k] ?? 0), 0);
    }
    total.estimatedUsd = total.complete ? Number(rows.reduce((n, r) => n + r.estimatedUsd, 0).toFixed(9)) : null;
    return total;
  });
}
