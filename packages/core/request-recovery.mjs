import { providerFailureFacts, retryDeadline } from './text-retry-policy.mjs';
export { isTransientRequestFailure } from './text-retry-policy.mjs';
import { setTimeout as delay } from 'node:timers/promises';

/** A temporary provider reservation limit is not an ordinary exhausted-credit response. */
export function providerCapacityFailure({ statusCode, body, responseHeaders } = {}) {
  if (statusCode !== 402) return;
  let parsed = body;
  try { if (typeof parsed === 'string') parsed = JSON.parse(parsed); } catch { return; }
  const detail = parsed?.error;
  if (detail?.metadata?.reason !== 'in_flight_budget_exhausted') return;
  const headers = new Headers(responseHeaders);
  const fallback = Object.entries(detail.metadata.headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  if (!headers.has('retry-after') && fallback !== undefined) headers.set('retry-after', String(fallback));
  const timing = providerFailure({ responseHeaders: headers });
  return Object.assign(new Error('模型接口暂时达到在途请求预算；等待现有请求完成后可从已保存进度继续'), {
    code: 'PROVIDER_CAPACITY', category: 'provider_capacity', statusCode,
    providerReason: detail.metadata.reason, responseHeaders: headers,
    ...(timing.retryAfterMs !== undefined ? { retryAfterMs: timing.retryAfterMs } : {}),
  });
}

export function providerFailure(error, time = Date.now()) {
  return providerFailureFacts(error, time);
}

export function createRequestCooldown({ clock = Date.now, sleep = delay } = {}) {
  const deadlines = new Map();
  const deferUntil = (key, deadline) => { deadlines.set(key, Math.max(deadlines.get(key) ?? 0, deadline)); };
  return {
    deferUntil,
    remaining: key => Math.max(0, (deadlines.get(key) ?? 0) - clock()),
    defer(key, error, attempt = 0) {
      const now = clock();
      const { retryAfterMs } = providerFailure(error, now);
      const deadline = retryDeadline(retryAfterMs, attempt, now);
      deferUntil(key, deadline);
      return deadline - now;
    },
    async wait(key, signal) {
      while ((deadlines.get(key) ?? 0) > clock()) {
        signal?.throwIfAborted();
        await sleep(Math.min(60_000, deadlines.get(key) - clock()), undefined, { signal });
      }
      signal?.throwIfAborted();
    },
  };
}
