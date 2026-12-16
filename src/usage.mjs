// DSH TokenUsage counts cache hits and writes separately from fresh input.
// Standard Anthropic USD per million tokens, 5-minute cache writes, 2026-12-16.
// https://platform.claude.com/docs/en/about-claude/pricing
export const rates = Object.freeze({
  'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 10, cacheReadTokens: 0.1, cacheWriteTokens: 2.5 },
  'claude-opus-5-5': { inputTokens: 4, outputTokens: 20, cacheReadTokens: 0.2, cacheWriteTokens: 5 },
});

export const quotaFailure = failure => ['QUOTA', 'ACCOUNT_QUOTA'].includes(failure?.code);

export function meter(model) {
  const prices = rates[model];
  const rows = [];
  function snapshot() {
    const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let metered = 0;
    for (const row of rows) {
      if (!row.tokens) continue;
      metered++;
      for (const key of Object.keys(totals)) totals[key] += row.tokens[key];
    }
    const totalTokens = Object.values(totals).reduce((a, b) => a + b, 0);
    const estimatedUsd = Object.keys(totals).reduce((sum, key) => sum + totals[key] * Math.round(prices[key] * 10), 0) / 1e7;
    return { requests: rows.length, metered, complete: rows.length === metered,
      ...totals, totalTokens, estimatedUsd: rows.length === metered ? estimatedUsd : null, currency: 'USD', basis: 'DSH stream usage, standard 5m cache rates' };
  }

  // Capture before yielding to the loop, including usage prior to errors.
  // Usage frames within a single stream are cumulative, never additive.
  async function* track(next, record) {
    const row = { request: rows.length + 1, startedAt: new Date().toISOString() };
    rows.push(row);
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') {
          delete row.tokens;
          const u = chunk.usage;
          const tokens = { inputTokens: u.inputTokens, outputTokens: u.outputTokens,
            cacheReadTokens: u.cacheReadTokens ?? 0, cacheWriteTokens: u.cacheWriteTokens ?? 0 };
          if (Object.values(tokens).some(v => !Number.isSafeInteger(v) || v < 0)) throw new Error('INVALID_TOKEN_USAGE');
          const total = Object.values(tokens).reduce((a, b) => a + b, 0);
          if (u.totalTokens !== undefined && total !== u.totalTokens) throw new Error('INCONSISTENT_TOKEN_USAGE');
          // Some adapters send a zero-usage frame immediately before a quota error.
          // Keep the request unmetered and let the error frame through.
          if (total) row.tokens = tokens;
        }
        if (chunk.type === 'finish') {
          row.finish = chunk.reason.kind;
          if (quotaFailure(chunk.reason.failure)) row.quotaExceeded = true;
        }
        yield chunk;
      }
    } catch (error) {
      if (quotaFailure(error.failure ?? error)) row.quotaExceeded = true;
      throw error;
    } finally {
      row.finishedAt = new Date().toISOString();
      record({ stage: 'model-request', ...row });
    }
  }
  return { snapshot, track, rows, prices, get quotaExceeded() { return rows.some(r => r.quotaExceeded); } };
}
