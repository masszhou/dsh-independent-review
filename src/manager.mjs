import { randomUUID, createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { prepareWorkspace, collectArtifacts, fingerprintSource } from './workspace.mjs';
import { PodmanBackend, DEFAULT_IMAGE } from './backend.mjs';
import { CellBackend } from './cell.mjs';
import { meter, rates } from './usage.mjs';
import { POLICY, reviewPolicy } from './policy.mjs';
import { reserveRound, finishRound } from './rounds.mjs';

export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const DEFAULTS = Object.freeze({
  reviewPolicy: POLICY,
  provider: 'litellm-anthropic',
  backend: process.platform === 'linux' ? 'cell' : 'podman',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  image: DEFAULT_IMAGE,
  podman: process.platform === 'darwin' ? '/opt/homebrew/bin/podman' : '/usr/bin/podman',
  runsRoot: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'claude-review', 'runs'),
  maxTurns: 40,
  maxBudgetUsd: 5,
  timeoutMs: 900000,
});

export function resolveConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !Object.hasOwn(DEFAULTS, key))) throw new Error('UNKNOWN_REVIEW_CONFIG');
  const config = { ...DEFAULTS, ...input, reviewPolicy: reviewPolicy(input.reviewPolicy) };
  if (typeof config.model !== 'string' || !Object.hasOwn(rates, config.model)) throw new Error('EXACT_CLAUDE_MODEL_REQUIRED');
  if (typeof config.provider !== 'string' || !/^[a-z][a-z0-9-]{0,80}$/.test(config.provider)) throw new Error('INVALID_PROVIDER');
  if (!['cell', 'podman'].includes(config.backend)) throw new Error('INVALID_BACKEND');
  if (!EFFORT_LEVELS.includes(config.effort)) throw new Error('INVALID_REVIEW_EFFORT');
  if (!path.isAbsolute(config.runsRoot) || !path.isAbsolute(config.podman)) throw new Error('ABSOLUTE_HOST_PATH_REQUIRED');
  for (const [key, min, max] of [['maxTurns', 1, 100], ['timeoutMs', 1000, 1800000], ['maxBudgetUsd', 0.01, 25]]) {
    if (!Number.isFinite(config[key]) || config[key] < min || config[key] > max) throw new Error(`INVALID_CONFIG_${key}`);
  }
  if (!Number.isInteger(config.maxTurns) || !Number.isInteger(config.timeoutMs)) throw new Error('INTEGER_LIMIT_REQUIRED');
  return Object.freeze(config);
}

// Store only bounded, sanitized diagnostic facts, never raw stream frames or environment.
export function safeEvent(event) {
  const text = JSON.stringify(event).replace(/(?:sk-ant-|sk-)[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
  if (text.length > 8192) return { stage: event.stage ?? 'event', truncated: true, sha256: createHash('sha256').update(text).digest('hex') };
  return JSON.parse(text);
}

// Bound the serialized JSON, including multibyte text and JSON escape expansion.
// Full reports remain in evidence.json; summary truncation never cuts a code point.
function boundedResult(value) {
  // Reserve 4000 bytes for DSH job status/detail wrappers inside its 16000-byte cap.
  const maxResultBytes = 12000;
  const points = Array.from(String(value.summary));
  const result = { ...value, summary: '', summaryTruncated: points.length > 0 };
  const size = () => Buffer.byteLength(JSON.stringify(result));
  if (size() > maxResultBytes) { result.artifacts = null; result.detailsOmitted = true; }
  if (size() > maxResultBytes) throw new Error('RESULT_METADATA_LIMIT');
  let low = 0, high = Math.min(points.length, 12000), best = 0;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    result.summary = points.slice(0, count).join('');
    result.summaryTruncated = count < points.length;
    if (size() <= maxResultBytes) { best = count; low = count + 1; }
    else high = count - 1;
  }
  result.summary = points.slice(0, best).join('');
  result.summaryTruncated = best < points.length;
  return result;
}

function renderReport({ candidate, status, result, usage }) {
  const { contracts, hypotheses, gaps, remainingChanges } = result.report;
  return [
    '# Independent review',
    `Snapshot \`${candidate.baselineCommit}\` · Run status ${status} · Reviewer verdict ${result.verdict}`,
    ...contracts.map(c => [
      `## ${c.status} · ${c.contract}`,
      `Expected — ${c.expected}`, `Observed — ${c.observed}`, c.evidence,
      `Execution IDs — ${c.executionIds.join(', ') || 'none'}`,
    ].join('\n\n')),
    '## Summary', result.text, '## Hypotheses', hypotheses, '## Coverage gaps', gaps,
    '## Remaining changes', remainingChanges, '## Usage',
    `${usage.totalTokens} recorded tokens · ${usage.complete ? 'estimated USD ' + usage.estimatedUsd : 'incomplete usage'}`, '',
  ].join('\n\n');
}

export async function executeReview({ source, instructions, anchor, followUpReason, config: rawConfig, runId = randomUUID(), signal, parent, runClaude, onProgress = () => {}, dependencies = {} }) {
  const config = resolveConfig(rawConfig);
  if (!anchor || !path.isAbsolute(source) || typeof instructions !== 'string' || !instructions.trim() || instructions.length > 30000) throw new Error('INVALID_REVIEW_REQUEST');
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(runId)) throw new Error('INVALID_RUN_ID');
  const controller = new AbortController();
  let abortKind = null;
  const stop = (kind, code) => { if (!controller.signal.aborted) { abortKind = kind; controller.abort(new Error(code)); } };
  const abort = () => stop('cancelled', 'REVIEW_CANCELLED');
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => stop('timed-out', 'REVIEW_DEADLINE'), config.timeoutMs);
  const events = [];
  const record = event => {
    if (events.length >= 4000) { stop('failed', 'EVIDENCE_LIMIT'); throw new Error('EVIDENCE_LIMIT'); }
    events.push({ at: new Date().toISOString(), ...safeEvent(event) });
    onProgress(event.stage ?? event.type ?? 'review');
  };
  const usage = meter(config.model);
  const childId = 'claude-review-' + runId;
  const report = { runId, childId, provider: config.provider, status: 'preparing', requestedModel: config.model, requestedEffort: config.effort, modelPolicy: 'DSH route pinned, upstream routing managed by gateway', startedAt: new Date().toISOString() };
  let workspace, backend, failure;
  const prepare = dependencies.prepareWorkspace ?? prepareWorkspace;
  try {
    if (controller.signal.aborted) throw new Error('REVIEW_CANCELLED');
    // System runtime files are readable by the command sandbox.
    if (config.backend === 'cell' && [source, config.runsRoot].some(dir =>
      /^\/(?:usr|lib64?|bin|etc|dev|proc|sys)(?:\/|$)/.test(path.resolve(dir)))) throw new Error('CELL_SYSTEM_PATH_DENIED');
    workspace = await prepare({ source, runsRoot: config.runsRoot, runId });
    report.candidate = { baselineCommit: workspace.baselineCommit, manifest: workspace.manifest, sourceFingerprint: workspace.sourceFingerprint };
    controller.signal.throwIfAborted();
    if (workspace.manifest.sourceObservation?.concurrentChangesObserved) throw new Error('SOURCE_CHANGED_DURING_SNAPSHOT');
    const options = { signal: controller.signal, onEvent: record };
    backend = dependencies.backend ?? (config.backend === 'cell'
      ? new CellBackend(options)
      : new PodmanBackend({ ...options, image: config.image, podman: config.podman, lifetimeSeconds: Math.ceil(config.timeoutMs / 1000) + 30 }));
    report.isolation = await backend.start(workspace);
    controller.signal.throwIfAborted();
    report.task = reserveRound({ config, source, workspace, anchor, runId, followUpReason });
    if (followUpReason) report.followUpReason = followUpReason;
    report.status = 'running';
    const prompt = `Candidate baseline: ${workspace.baselineCommit}.\n\nTask:\n${instructions}` +
      (followUpReason ? `\n\nFocused re-verification only. Check the following change and its direct regressions:\n${followUpReason}` : '');
    report.result = await (dependencies.runClaude ?? runClaude)({
      cwd: workspace.worktree, childId, parent, prompt, backend, config, usage, record,
      signal: controller.signal,
    });
    if (controller.signal.aborted) throw new Error('REVIEW_CANCELLED');
    report.status = 'completed';
  } catch (error) {
    failure = error;
    report.status = abortKind ?? 'failed';
    report.error = safeEvent({ message: String(error.message).slice(0, 2000) });
  } finally {
    // Stop all verifier processes before reading any reviewer-created file.
    try { await backend?.close(); } catch (error) {
      failure = error; report.status = 'cleanup-unknown'; report.cleanupError = String(error.message).slice(0, 1000);
    }
    report.usage = usage.snapshot();

    if (workspace) {
      report.usagePath = path.join(workspace.runRoot, 'usage.json');
      const ledger = {
        runId, childId, provider: config.provider, model: config.model, startedAt: report.startedAt,
        task: report.task ?? null, ...report.usage, usdPerMillion: usage.prices, calls: usage.rows,
      };
      try {
        await writeFile(report.usagePath, JSON.stringify(ledger, null, 2), { mode: 0o600, flag: 'wx' });
      } catch {
        report.usagePath = null;
        report.usageError = 'USAGE_LEDGER_WRITE_FAILED';
        if (report.status === 'completed') report.status = 'usage-failed';
      }
    }
    if (workspace && report.status !== 'cleanup-unknown') {
      try { report.artifacts = await (dependencies.collectArtifacts ?? collectArtifacts)(workspace); }
      catch (error) { failure ??= error; report.status = 'artifact-failed'; report.artifactError = String(error.message).slice(0, 1000); }
      try {
        const after = await (dependencies.fingerprintSource ?? fingerprintSource)(source, { scratchRoot: workspace.runRoot });
        report.sourceAfter = after;
        report.sourceUnchanged = JSON.stringify(after) === JSON.stringify(workspace.sourceFingerprint);
        report.concurrentChangeNote = report.sourceUnchanged ? null : 'A difference is observed; attribution is unknown. No automatic restore was attempted.';
        if (!report.sourceUnchanged && report.status === 'completed') report.status = 'source-changed';
      } catch (error) {
        report.sourceCheckError = String(error.message).slice(0, 1000);
        if (report.status === 'completed') report.status = 'source-unverified';
      }
    }
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (report.status === 'completed' && abortKind) report.status = abortKind;
    if (abortKind) report.terminationReason = abortKind;
    if (report.task) {
      try {
        report.task.cumulativeUsage = finishRound(config.runsRoot, report, usage.quotaExceeded || failure?.message === 'REVIEW_QUOTA_EXHAUSTED');
      } catch {
        report.usageError = 'REVIEW_LEDGER_WRITE_FAILED';
        if (report.status === 'completed') report.status = 'usage-failed';
      }
    }
    report.finishedAt = new Date().toISOString();
    if (workspace) {
      report.evidencePath = path.join(workspace.runRoot, 'evidence.json');
      report.eventsPath = path.join(workspace.runRoot, 'events.json');
      if (report.result?.report) {
        report.reportPath = path.join(workspace.runRoot, 'REVIEW.md');
        await writeFile(report.reportPath, renderReport(report), { mode: 0o600, flag: 'wx' });
      }
      await writeFile(report.eventsPath, JSON.stringify(events, null, 2), { mode: 0o600, flag: 'wx' });
      await writeFile(report.evidencePath, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
    }
  }
  return boundedResult({ runId, childId, task: report.task ?? null, usage: report.usage, usagePath: report.usagePath ?? null,
    verdict: report.status === 'completed' ? report.result?.verdict ?? null : null, status: report.status, requestedModel: config.model, requestedEffort: config.effort, sourceUnchanged: report.sourceUnchanged ?? null,
    reportPath: report.reportPath ?? null, evidencePath: report.evidencePath ?? null, artifacts: report.artifacts ? {
      directory: report.artifacts.artifacts, filesRoot: report.artifacts.filesRoot, baselineRoot: report.artifacts.baselineRoot,
      patchPath: report.artifacts.patchPath, manifestPath: report.artifacts.manifestPath,
      changedFiles: report.artifacts.manifest?.changes?.length ?? null,
    } : null,
    summary: report.usageError ?? report.cleanupError ?? report.artifactError ?? report.error?.message ?? report.result?.text ?? String(failure?.message ?? 'No result') });
}
