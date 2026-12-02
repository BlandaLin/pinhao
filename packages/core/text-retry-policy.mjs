export function parseRetryAfter(value, now) {
  if (typeof value !== 'string') return;
  const token = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(token)) {
    const milliseconds = Number(token) * 1000;
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  // Date.parse interprets signed delays as dates.
  if (!token || /^[+-]/.test(token) || /^[\d.]+$/.test(token)) return;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function errorChain(error) {
  const chain = [];
  for (let value = error; value && !chain.includes(value); value = value.cause) chain.push(value);
  return chain;
}

export function providerFailureFacts(error, time) {
  const chain = errorChain(error);
  const get = name => chain.find(value => value[name] !== undefined)?.[name];
  const headers = get('responseHeaders') ?? get('headers');
  const retry = headers?.get?.('retry-after') ?? Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  const retryAfterMs = get('retryAfterMs') ?? parseRetryAfter(String(retry ?? ''), time);
  return {
    ...(get('code') ? { code: get('code') } : {}),
    ...(get('category') ? { category: get('category') } : {}),
    ...(get('providerReason') ? { providerReason: get('providerReason') } : {}),
    ...(get('finishReason') ? { finishReason: get('finishReason') } : {}),
    ...(get('usage') ? { usage: get('usage') } : {}),
    ...(get('rawUsage') ? { rawUsage: get('rawUsage') } : {}),
    ...(get('requestId') ? { requestId: String(get('requestId')).slice(0, 200) } : {}),
    ...(Number.isFinite(get('transportRequests')) ? { transportRequests: get('transportRequests') } : {}),
    ...(typeof get('fetchStarted') === 'boolean' ? { fetchStarted: get('fetchStarted') } : {}),
    ...(Number.isFinite(get('textCharacters')) ? { textCharacters: get('textCharacters') } : {}),
    ...(Number.isFinite(get('reasoningCharacters')) ? { reasoningCharacters: get('reasoningCharacters') } : {}),
    ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
  };
}

export function isTransientRequestFailure(error) {
  return transientFailure(errorChain(error));
}

function transientFailure(chain) {
  const code = chain.find(value => value.code)?.code;
  const status = chain.find(value => value.statusCode ?? value.status);
  const statusCode = status?.statusCode ?? status?.status;
  if (code === 'PROVIDER_CAPACITY') return true;
  if (statusCode !== undefined) return statusCode === 408 || statusCode === 429 || statusCode >= 500 && statusCode < 600;
  if (['EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'ABORT_ERR', 'ERR_MODULE_NOT_FOUND',
    'INVALID_RESPONSE', 'INVALID_REVIEW', 'REVISION_CONFLICT', 'PRESEND_STALE', 'READ_NO_PROGRESS'].includes(code)
    || code?.startsWith?.('MODEL_')) return false;
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)
    || chain.some(value => value.name === 'TimeoutError'
      || /fetch failed|network|timed? ?out|timeout|terminated|response stream ended without a finish reason|cannot connect to API/i.test(value.message ?? ''));
}

export const textStructureFailure = error => error?.category === 'response_structure' || ['INVALID_RESPONSE', 'INVALID_REVIEW'].includes(error?.code);

export const storageFailure = error => error?.storageFailure || ['ACCEPTANCE_STORAGE_FAILED', 'LOG_WRITE_FAILED', 'DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY'].includes(error?.code)
  || /no space left|not enough (?:disk )?space|disk (?:is )?full|WinError 112/i.test(error?.message ?? '');
export const hostFailure = error => Boolean(error?.hostFailure || storageFailure(error)
  || ['INTEGRATION_PENDING', 'ACCEPTANCE_RECEIPT_CONFLICT'].includes(error?.code));
// A transport timeout uses the network allowance. These codes suppress format repair.
const fastFailCodes = Object.freeze(['MODEL_OUTPUT_TRUNCATED', 'READ_NO_PROGRESS', 'ETIMEDOUT', 'TECHNICAL_REQUEST_TIMEOUT', 'MODEL_REASONING_ONLY']);
const stopsWindow = (error, code) => fastFailCodes.includes(code)
  || error?.name === 'TimeoutError' || /timed? ?out|timeout/i.test(error?.message ?? '');
export const stopsTextWindow = error => stopsWindow(error, asError(error).code);
export const isTextRepairFailure = error => {
  if (!textStructureFailure(error)) return false;
  const info = classify(error);
  return !info.global && !stopsWindow(error, info.code);
};

export const durableTextStop = error => ['TEXT_REQUEST_BUDGET_STOP', 'TEXT_REQUEST_AWAITING', 'TEXT_SEND_NOT_WRITTEN', 'TEXT_READING_STOP', 'TEXT_RECOVERY_STOP'].includes(error?.code);
function classify(error) {
  const chain = errorChain(error), transient = transientFailure(chain);
  const code = chain.find(cause => cause.code)?.code ?? '';
  const response = chain.find(cause => cause.statusCode ?? cause.status);
  const status = response?.statusCode ?? response?.status;
  const unavailable = ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EACCES', 'ABORT_ERR', 'ERR_MODULE_NOT_FOUND'].includes(code) || /fetch failed|network|timed? ?out|terminated|response stream ended without a finish reason|cannot connect to API|API key is missing|model.*not found/i.test(error?.message ?? '');
  return { status, code, transient, global: transient || [401, 402, 403].includes(status) || status >= 500 || unavailable };
}

export function asError(error) {
  const { status, code, global } = classify(error);
  return { status, code, global };
}

export function retryDeadline(retryAfterMs, attempt, now) {
  return now + Math.max(retryAfterMs ?? 0, Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)));
}

export function textFailureFacts(error, now) {
  const info = classify(error);
  return { ...info, retryAfterMs: providerFailureFacts(error, now).retryAfterMs, structure: textStructureFailure(error),
    stopWindow: stopsWindow(error, info.code), host: hostFailure(error), durable: durableTextStop(info),
    capacity: ['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(error?.code) };
}

// Review historically charges refusals to its format window. Keep existing ledgers usable.
export const recoveryCategory = (facts, phase) => facts.transient ? 'network'
  : phase !== 'review' && facts.code === 'MODEL_REFUSAL' ? 'refusal' : 'format';

export const usesRecoveryWindow = (facts, phase) => !facts.host && !facts.durable && (phase !== 'review'
  || facts.transient || !facts.global && !facts.stopWindow && !facts.capacity);

export const remainingTextTargets = (targets, acceptedIds) => targets.filter(target => !acceptedIds.has(target.id));

export const attemptBudget = (used, limit = 3) => ({ allowed: used < limit, retry: used + 1 < limit });

/** Attempts count prior failures of this category against the frozen revisions. */
export function decideTextRetry(facts, phase, frozenTargets, acceptedIds, sendEvidence, attempts, now) {
  const ids = frozenTargets.map(target => target.id);
  const remainingIds = remainingTextTargets(frozenTargets, acceptedIds).map(target => target.id);
  const result = (action, reason = facts.code || recoveryCategory(facts, phase), deadline) => ({ action, reason, deadline, remainingIds });
  const unconfirmed = sendEvidence?.awaiting?.some(record => (!sendEvidence.replayId || record.requestId !== sendEvidence.replayId)
    && (!record.targetUnitIds?.length || ids.some(id => record.targetUnitIds.includes(id))));
  if (unconfirmed || facts.code === 'TEXT_REQUEST_AWAITING') return result('reconcile', 'unconfirmed-send');
  if (phase === 'admission') return result('admit', 'ready');
  // A transport can defer other requests on the connection even when its own window is exhausted.
  if (phase === 'transport') return facts.transient
    ? result('defer', facts.code || 'network', retryDeadline(facts.retryAfterMs, attempts.used, now))
    : result('settle');
  if (facts.durable) return result('pause');
  const review = phase === 'review', progress = remainingIds.length < ids.length;
  const hasUnfinished = facts.hasUnfinished ?? remainingIds.length > 0;
  if (!review && facts.host) return result('pause');
  const repair = facts.structure && facts.code !== 'READ_NO_PROGRESS';
  if (repair && progress && (review ? !facts.global && !facts.stopWindow : hasUnfinished)) return result('save-progress');
  const { retry } = attemptBudget(attempts.used, attempts.limit);
  if (!facts.host && facts.transient && (!review || retry)) return result(retry ? 'retry' : 'pause', facts.code || 'network',
    retry ? retryDeadline(facts.retryAfterMs, attempts.used, now) : undefined);
  if (!review && facts.structure && !hasUnfinished) return result('complete');
  const canRetry = review ? usesRecoveryWindow(facts, phase) : repair || !facts.global && !facts.capacity && !facts.stopWindow;
  if (canRetry && retry) return result('retry');
  if (repair && !facts.pauseOnLocalFailure && facts.hasSaved) return result('commit-partial');
  if (facts.structure || facts.host || facts.global || facts.capacity || facts.stopWindow && (review || facts.code !== 'READ_NO_PROGRESS')
      || facts.code === 'MODEL_REFUSAL' && !retry && (facts.refusalCount >= 3 || facts.lastEligibleTask)) return result('pause');
  if (!review && facts.hasCandidates) return result('commit-partial');
  return result(facts.pauseOnLocalFailure ? 'pause-local' : 'skip');
}
