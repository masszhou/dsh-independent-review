import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { prepareWorkspace, collectArtifacts, fingerprintSource } from './workspace.mjs';
import { PodmanBackend, DEFAULT_IMAGE } from './backend.mjs';
import { runClaude } from './claude.mjs';

export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const DEFAULTS = Object.freeze({
  model: 'claude-sonnet-5-5',
  effort: 'high',
  image: DEFAULT_IMAGE,
  podman: process.platform === 'darwin' ? '/opt/homebrew/bin/podman' : '/usr/bin/podman',
  runsRoot: path.join(os.homedir(), '.local', 'share', 'dsh-claude-review', 'runs'),
  maxTurns: 40,
  maxBudgetUsd: 5,
  timeoutMs: 900000,
});

export function resolveConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !(key in DEFAULTS))) throw new Error('UNKNOWN_REVIEW_CONFIG');
  const config = { ...DEFAULTS, ...input };
  if (!/^claude-[a-z0-9.-]+$/.test(config.model)) throw new Error('EXACT_CLAUDE_MODEL_REQUIRED');
  if (!EFFORT_LEVELS.includes(config.effort)) throw new Error('INVALID_REVIEW_EFFORT');
  if (!path.isAbsolute(config.runsRoot) || !path.isAbsolute(config.podman)) throw new Error('ABSOLUTE_HOST_PATH_REQUIRED');
  for (const [key, min, max] of [['maxTurns', 1, 100], ['timeoutMs', 1000, 1800000], ['maxBudgetUsd', 0.01, 25]]) {
    if (!Number.isFinite(config[key]) || config[key] < min || config[key] > max) throw new Error(`INVALID_CONFIG_${key}`);
  }
  if (!Number.isInteger(config.maxTurns) || !Number.isInteger(config.timeoutMs)) throw new Error('INTEGER_LIMIT_REQUIRED');
  return Object.freeze(config);
}

// Store only bounded, sanitized diagnostic facts, never raw SDK frames or environment.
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

export async function executeReview({ source, instructions, config: rawConfig, runId = randomUUID(), signal, spawn, onProgress = () => {}, dependencies = {} }) {
  const config = resolveConfig(rawConfig);
  if (!path.isAbsolute(source) || typeof instructions !== 'string' || !instructions.trim() || instructions.length > 30000) throw new Error('INVALID_REVIEW_REQUEST');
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
  const report = { runId, status: 'preparing', requestedModel: config.model, requestedEffort: config.effort, modelPolicy: 'detect-and-stop; no configured fallback; not a guarantee of zero alternative upstream requests', startedAt: new Date().toISOString() };
  let workspace, backend, failure;
  const prepare = dependencies.prepareWorkspace ?? prepareWorkspace;
  try {
    if (controller.signal.aborted) throw new Error('REVIEW_CANCELLED');
    workspace = await prepare({ source, runsRoot: config.runsRoot, runId });
    report.candidate = { baselineCommit: workspace.baselineCommit, manifest: workspace.manifest, sourceFingerprint: workspace.sourceFingerprint };
    await mkdir(path.join(workspace.runRoot, 'host-cwd'), { mode: 0o700 });
    if (controller.signal.aborted) throw new Error('REVIEW_CANCELLED');
    backend = dependencies.backend ?? new PodmanBackend({ image: config.image, podman: config.podman, signal: controller.signal, onEvent: record, lifetimeSeconds: Math.ceil(config.timeoutMs / 1000) + 30 });
    report.isolation = await backend.start(workspace);
    report.status = 'running';
    const prompt = `Candidate baseline: ${workspace.baselineCommit}.\n\nTask:\n${instructions}`;
    report.result = await (dependencies.runClaude ?? runClaude)({
      cwd: path.join(workspace.runRoot, 'host-cwd'), prompt, backend,
      model: config.model, env: { CLAUDE_CODE_EFFORT_LEVEL: config.effort, CLAUDE_CODE_ENABLE_CFC: '0' },
      signal: controller.signal, maxTurns: config.maxTurns, maxBudgetUsd: config.maxBudgetUsd,
      timeoutMs: config.timeoutMs, onEvent: record, spawn,
    });
    if (controller.signal.aborted) throw new Error('REVIEW_CANCELLED');
    report.status = 'completed';
  } catch (error) {
    failure = error;
    report.status = abortKind ?? 'failed';
    report.error = safeEvent({ message: String(error.message).slice(0, 2000) });
  } finally {
    // Stop all container processes before reading any reviewer-created file.
    try { await backend?.close(); } catch (error) {
      failure = error; report.status = 'cleanup-unknown'; report.cleanupError = String(error.message).slice(0, 1000);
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
    if (report.status === 'completed' && abortKind) report.status = abortKind;
    if (abortKind) report.terminationReason = abortKind;
    signal?.removeEventListener('abort', abort);
    report.finishedAt = new Date().toISOString();
    if (workspace) {
      report.evidencePath = path.join(workspace.runRoot, 'evidence.json');
      report.eventsPath = path.join(workspace.runRoot, 'events.json');
      await writeFile(report.eventsPath, JSON.stringify(events, null, 2), { mode: 0o600, flag: 'wx' });
      await writeFile(report.evidencePath, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
    }
  }
  return boundedResult({ runId, status: report.status, requestedModel: config.model, requestedEffort: config.effort, sourceUnchanged: report.sourceUnchanged ?? null,
    evidencePath: report.evidencePath ?? null, artifacts: report.artifacts ? {
      directory: report.artifacts.artifacts, filesRoot: report.artifacts.filesRoot, baselineRoot: report.artifacts.baselineRoot,
      patchPath: report.artifacts.patchPath, manifestPath: report.artifacts.manifestPath,
      changedFiles: report.artifacts.manifest?.changes?.length ?? null,
    } : null,
    summary: report.result?.text ?? report.error?.message ?? report.cleanupError ?? report.artifactError ?? String(failure?.message ?? 'No result') });
}
