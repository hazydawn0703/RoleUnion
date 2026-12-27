import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage();
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const elapsed = start => Math.round(performance.now() - start);

export async function measureAnalysis(metrics, run) {
  const start = performance.now();
  Object.assign(metrics, { startedAt: new Date().toISOString(), calls: [], repositories: [] });
  try {
    return await current.run(metrics, run);
  } finally {
    metrics.durationMs = elapsed(start);
    const { calls } = metrics;
    metrics.modelMs = calls.reduce((sum, call) => sum + call.durationMs, 0);
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'totalTokens']) {
      metrics[key] = calls.every(call => call[key] != null) ? calls.reduce((sum, call) => sum + call[key], 0) : null;
    }
    metrics.cost = calls.length && calls.every(c => c.cost != null && c.currency === calls[0].currency)
      ? { amount: calls.reduce((sum, c) => sum + c.cost, 0), currency: calls[0].currency } : null;
  }
}

export async function measureRepository(name, open) {
  const metrics = current.getStore();
  if (!metrics) return open();
  const record = { name };
  metrics.repositories.push(record);
  const start = performance.now();
  try {
    const snapshot = await open();
    record.sha = snapshot.sha;
    if (snapshot.cache) record.cache = snapshot.cache;
    return snapshot;
  } finally {
    record.durationMs = elapsed(start);
  }
}

export async function measureModel(task, { tier, effort }, model, request) {
  const metrics = current.getStore();
  if (!metrics) return request();
  const start = performance.now();
  const call = { task, tier, effort, model };
  metrics.calls.push(call);
  try {
    return await request(body => {
      const u = body.usage ?? {};
      const inputTokens = count(u.prompt_tokens);
      const outputTokens = count(u.completion_tokens);
      Object.assign(call, {
        model: body.model || model, inputTokens, outputTokens,
        cachedTokens: count(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens),
        reasoningTokens: count(u.completion_tokens_details?.reasoning_tokens),
        totalTokens: count(u.total_tokens) ?? (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null),
      });
      if (Number.isFinite(u.cost) && typeof u.currency === 'string') {
        call.cost = u.cost;
        call.currency = u.currency;
      }
    });
  } catch (error) {
    call.failed = true;
    throw error;
  } finally {
    call.durationMs = elapsed(start);
  }
}
