// One usage shape for every model channel. The three transports report billing in three different
// dialects (AI SDK camelCase, OpenAI snake_case, and per-step agent aggregates), so this module is the
// only place allowed to translate them. Budget admission uses the same durable send observations.

import { modelPreWriteFailureStage } from './model-network.mjs';

export const USAGE_ROLES = ['glossary', 'translation', 'proofreading', 'technical', 'recollection'];
const MAX_ENTRIES = 5000;
const TOKEN_KEYS = ['promptTokens', 'completionTokens', 'reasoningTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens'];

const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const record = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
const unknownTokens = () => Object.fromEntries(TOKEN_KEYS.map(key => [key, null]));

function maxReported(...values) {
  let largest;
  for (const value of values) if (value !== undefined) largest = Math.max(largest ?? value, value);
  return largest;
}

function usageFields(source, hasProvenance = false) {
  const value = record(source) ?? {};
  const prompt = record(value.prompt_tokens_details), input = record(value.inputTokenDetails);
  const completion = record(value.completion_tokens_details), output = record(value.outputTokenDetails);
  const sdkRead = finite(input?.cacheReadTokens);
  return {
    promptTokens: finite(value.promptTokens) ?? finite(value.inputTokens) ?? finite(value.prompt_tokens),
    completionTokens: finite(value.completionTokens) ?? finite(value.outputTokens) ?? finite(value.completion_tokens),
    reasoningTokens: finite(value.reasoningTokens) ?? finite(value.reasoning_tokens)
      ?? finite(completion?.reasoning_tokens) ?? finite(completion?.reasoningTokens) ?? finite(output?.reasoning_tokens)
      ?? finite(output?.reasoningTokens) ?? finite(prompt?.reasoning_tokens) ?? finite(input?.reasoning_tokens),
    totalTokens: finite(value.totalTokens) ?? finite(value.total_tokens),
    cacheReadTokens: maxReported(finite(value.cacheReadTokens), finite(value.cachedInputTokens),
      finite(value.prompt_cache_hit_tokens), finite(value.cache_read_input_tokens),
      finite(prompt?.cached_tokens), finite(prompt?.cacheReadTokens), finite(input?.cached_tokens),
      // SDKs may default this detail to zero. With raw provenance available, an explicit zero is read there.
      hasProvenance && sdkRead === 0 ? undefined : sdkRead),
    cacheWriteTokens: maxReported(finite(value.cacheWriteTokens), finite(value.cache_creation_input_tokens),
      finite(prompt?.cacheWriteTokens), finite(input?.cacheWriteTokens)),
    cost: finite(value.cost) ?? finite(value.totalCost) ?? finite(value.total_cost),
  };
}

/** Combine two views of one response. Keep explicitly reported fields and infer a total only after merging. */
export function mergeUsage(rawUsage, sdkUsage, { cost, fallbackRaw, fallbackUsage } = {}) {
  const raw = usageFields(rawUsage);
  const provenance = record(sdkUsage?.raw);
  const sdkRaw = usageFields(provenance);
  const sdk = usageFields(sdkUsage, provenance !== undefined);
  const fallback = [usageFields(fallbackRaw), usageFields(fallbackUsage?.raw),
    usageFields(fallbackUsage, record(fallbackUsage?.raw) !== undefined)];
  const reported = key => raw[key] ?? sdkRaw[key] ?? sdk[key] ?? fallback.find(view => view[key] !== undefined)?.[key];
  const promptTokens = reported('promptTokens'), completionTokens = reported('completionTokens');
  const totalTokens = reported('totalTokens')
    ?? (promptTokens === undefined && completionTokens === undefined ? null : (promptTokens ?? 0) + (completionTokens ?? 0));
  const normalized = {
    promptTokens: promptTokens ?? null,
    completionTokens: completionTokens ?? null,
    reasoningTokens: reported('reasoningTokens') ?? null,
    totalTokens,
    cacheReadTokens: maxReported(raw.cacheReadTokens, sdkRaw.cacheReadTokens, sdk.cacheReadTokens, ...fallback.map(view => view.cacheReadTokens)) ?? null,
    cacheWriteTokens: maxReported(raw.cacheWriteTokens, sdkRaw.cacheWriteTokens, sdk.cacheWriteTokens, ...fallback.map(view => view.cacheWriteTokens)) ?? null,
    cost: finite(cost) ?? reported('cost') ?? null,
  };
  return TOKEN_KEYS.every(key => normalized[key] === null) && normalized.cost === null ? undefined : normalized;
}

/** Normalise a single SDK, wire, or already normalised usage record. */
export function normalizeUsage(source, options) {
  return mergeUsage(undefined, source, options);
}

const emptyTotals = () => ({ requests: 0, ...unknownTokens(), cost: 0, costedRequests: 0 });

function add(into, usage) {
  into.requests += 1;
  for (const key of TOKEN_KEYS) if (usage[key] !== null) into[key] = (into[key] ?? 0) + usage[key];
  if (usage.cost !== null) { into.cost += usage.cost; into.costedRequests += 1; }
  return into;
}

const ledger = { entries: [], roles: new Map(), total: emptyTotals() };

/**
 * Record one finished model request. `role` is the channel that paid for it, so the same translation
 * batch can later be told apart from a recollection run. Returns the stored entry, or undefined when
 * the transport reported no billing at all.
 */
export function recordUsage({ role = 'unknown', model, usage, rawUsage, cost, outcome = 'succeeded', at = new Date().toISOString() } = {}) {
  const normalized = mergeUsage(rawUsage, usage, { cost });
  if (!normalized) return undefined;
  const entry = { role, model: model ?? null, outcome, at, usage: normalized };
  ledger.entries.push(entry);
  if (ledger.entries.length > MAX_ENTRIES) ledger.entries.splice(0, ledger.entries.length - MAX_ENTRIES);
  add(ledger.total, normalized);
  if (!ledger.roles.has(role)) ledger.roles.set(role, emptyTotals());
  add(ledger.roles.get(role), normalized);
  return entry;
}

const snapshot = totals => ({ requests: totals.requests, promptTokens: totals.promptTokens, completionTokens: totals.completionTokens,
  reasoningTokens: totals.reasoningTokens, totalTokens: totals.totalTokens, cacheReadTokens: totals.cacheReadTokens,
  cacheWriteTokens: totals.cacheWriteTokens, cost: totals.costedRequests ? totals.cost : null,
  costedRequests: totals.costedRequests });

/** Recorded requests in order, optionally narrowed to one channel. */
export function usageEntries({ role } = {}) {
  return role ? ledger.entries.filter(entry => entry.role === role) : [...ledger.entries];
}

/** Aggregate usage and cost by channel plus the whole-session total. This is the UI entry point. */
export function usageSummary() {
  return { total: snapshot(ledger.total), byRole: Object.fromEntries([...ledger.roles].map(([role, totals]) => [role, snapshot(totals)])) };
}

export function resetUsage() {
  ledger.entries.length = 0;
  ledger.roles.clear();
  Object.assign(ledger.total, emptyTotals());
}

const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const sendIndex = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const dispatchObserved = send => send.dispatched === true || send.headers === true;
const occupiedSends = entry => Object.entries(entry?.sends ?? {}).filter(([index, send]) =>
  (dispatchObserved(send) || send.intent === true && !send.cancelledBeforeSend) && !textSendProvenNotWritten(entry, index));

export function textSendNotWrittenProof(proof, requestId, index) {
  if (!sendIndex(index) || typeof requestId !== 'string' || !requestId || proof?.requestId !== requestId || proof.sendIndex !== index
      || typeof proof.stage !== 'string' || modelPreWriteFailureStage(proof.code) !== proof.stage) return;
  return { requestId, sendIndex: index, stage: proof.stage, code: proof.code };
}
export const TEXT_SEND_BUDGET_VERSION = 1;
const microUnits = 1_000_000;
const safeCost = value => nonnegative(value) && value <= Number.MAX_SAFE_INTEGER / microUnits;
const costUnits = (value, upper) => {
  const nearest = Math.round(value * microUnits), represented = nearest / microUnits;
  return BigInt(nearest) + (upper && represented < value ? 1n : !upper && represented > value ? -1n : 0n);
};

export function mergeTextRequest(prior = {}, evidence) {
  const { index, intent, dispatched, headers, sendStatusCode, sendTerminal, sendUsage, sendCostCurrency,
    cancelledBeforeSend, notWritten, resolvedSendIndex, reservation, budgetCharge,
    transportRequests, fetchStarted, sends: observations, usage, costCurrency, evidenceContinuation, artifactFinalized,
    evidenceRounds, evidenceQueries, localPages, pageHits, ...fields } = evidence;
  const sends = { ...prior.sends };
  const mark = (key, { notWritten: proof, ...value }) => {
    if (!sendIndex(Number(key))) return;
    const previous = sends[key];
    const settled = (previous?.intent === true || value.intent === true) && textSendNotWrittenProof(proof, fields.requestId ?? prior.requestId, Number(key));
    const conflictingCurrency = previous?.costCurrency === null || value.costCurrency === null
      || previous?.costCurrency && value.costCurrency && previous.costCurrency !== value.costCurrency;
    sends[key] = { ...previous, ...value,
      ...(settled ? { notWritten: settled } : {}),
      ...(conflictingCurrency ? { costCurrency: null } : {}),
      ...(previous?.usage && value.usage ? { usage: mergeUsage(previous.usage, value.usage) } : {}),
    };
  };
  for (const [key, send] of Object.entries(observations ?? {})) mark(key, send);
  if (index !== undefined) mark(index, {
    ...(intent ? { intent: true } : {}),
    ...(dispatched ? { dispatched: true } : {}),
    ...(headers ? { headers: true } : {}),
    ...(count(sendStatusCode) !== undefined ? { statusCode: sendStatusCode } : {}),
    ...(sendTerminal ? { terminal: sendTerminal } : {}),
    ...(sendUsage ? { usage: sendUsage } : {}),
    ...(sendCostCurrency !== undefined ? { costCurrency: sendCostCurrency } : {}),
    ...(cancelledBeforeSend ? { cancelledBeforeSend: true } : {}),
    notWritten,
    ...(reservation ? { reservation } : {}),
    ...(budgetCharge ? { budgetCharge } : {}),
  });
  const declared = count(transportRequests) ?? (typeof fetchStarted === 'boolean' ? Number(fetchStarted) : undefined);
  if (declared !== undefined) {
    // This legacy count includes fetch invocations which later proved they never wrote HTTP.
    let missing = declared - Object.values(sends).filter(dispatchObserved).length;
    for (const key of Object.keys(sends).filter(key => !dispatchObserved(sends[key]) && !sends[key].cancelledBeforeSend)) {
      if (missing > 0) { mark(key, { dispatched: true, journalOnly: false }); missing--; }
      // A durable reservation needs its own proof that fetch was never invoked.
      else if (sends[key].journalOnly) mark(key, { cancelledBeforeSend: true });
    }
    for (let key = 1; missing > 0; key++) {
      if (!sends[key]) { mark(key, { dispatched: true }); missing--; }
    }
  }
  const resolved = sends[resolvedSendIndex];
  if (resolved && dispatchObserved(resolved) && hasTextSendReceipt({ ...prior, ...fields }, String(resolvedSendIndex), resolved, lastObservedDispatch({ sends }))) {
    mark(resolvedSendIndex, { locallyResolved: true });
  }
  // A currency belongs to its amount. Duplicate receipts with conflicting currencies cannot
  // release a reservation, even when either amount is individually usable for the report.
  const priorCost = prior.usage?.cost, nextCost = usage?.cost;
  const ambiguousCurrency = prior.costCurrency === null || safeCost(priorCost) && safeCost(nextCost)
    && prior.costCurrency && costCurrency && prior.costCurrency !== costCurrency;
  const settledCurrency = ambiguousCurrency ? null : safeCost(priorCost)
    ? prior.costCurrency ?? (priorCost === nextCost ? costCurrency : undefined)
    : costCurrency ?? prior.costCurrency;
  return { ...prior, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)), sends,
    ...(usage ? { usage: prior.usage && JSON.stringify(prior.usage) !== JSON.stringify(usage) ? mergeUsage(prior.usage, usage) : usage } : {}),
    ...(settledCurrency !== undefined ? { costCurrency: settledCurrency } : {}),
    ...(typeof evidenceContinuation === 'boolean' ? { evidenceContinuation: Boolean(prior.evidenceContinuation || evidenceContinuation) } : {}),
    ...(typeof artifactFinalized === 'boolean' ? { artifactFinalized: Boolean(prior.artifactFinalized || artifactFinalized) } : {}),
    ...Object.fromEntries(Object.entries({ evidenceRounds, evidenceQueries, localPages, pageHits })
      .filter(([key, value]) => count(prior[key]) !== undefined || count(value) !== undefined)
      .map(([key, value]) => [key, Math.max(prior[key] ?? 0, count(value) ?? 0)])),
  };
}

function lastObservedDispatch(entry) {
  return Object.entries(entry.sends ?? {}).findLast(([, send]) => dispatchObserved(send))?.[0];
}

const interruptedTextRequest = entry => ['transport', 'timeout', 'cancelled'].includes(entry.errorCategory)
  || entry.status === 'cancelled' || entry.status === 'failed' && !entry.errorCategory;
const reportedSendIndex = (entry, last) => entry.parsedSendIndex === undefined ? last
  : sendIndex(entry.parsedSendIndex) ? String(entry.parsedSendIndex) : undefined;

export function textSendProvenNotWritten(entry, index) {
  const send = entry.sends?.[index];
  if (send?.intent !== true || send.headers || send.statusCode !== undefined || send.terminal || send.usage
      || !textSendNotWrittenProof(send.notWritten, entry.requestId, Number(index))) return false;
  // Keep an aggregate receipt attached to the last observed dispatch, even when its proof conflicts.
  return !(String(index) === reportedSendIndex(entry, lastObservedDispatch(entry))
    && (entry.transportCompleted || entry.status === 'received' || entry.statusCode !== undefined || entry.usage));
}

function hasTextSendReceipt(entry, index, send, last) {
  return ['response', 'rejection'].includes(send.terminal) || index === reportedSendIndex(entry, last) && (entry.transportCompleted || entry.status === 'received'
    || entry.status === 'failed' && !interruptedTextRequest(entry) && entry.usage);
}

function textSendReceipt(entry, index, send, last) {
  if (!hasTextSendReceipt(entry, index, send, last)) return {};
  const requestUsage = index === reportedSendIndex(entry, last) ? entry.usage : undefined;
  const requestCurrency = requestUsage ? entry.costCurrency : undefined;
  const currency = send.costCurrency === null || requestCurrency === null
    || send.costCurrency && requestCurrency && send.costCurrency !== requestCurrency ? null : send.costCurrency ?? requestCurrency;
  return { usage: send.usage && requestUsage ? mergeUsage(send.usage, requestUsage) : send.usage ?? requestUsage, currency };
}

/** Read per-send receipts for display without attributing request-level usage to earlier sends. */
export function textRequestDispatchedReceipts(entry) {
  const last = lastObservedDispatch(entry);
  return occupiedSends(entry).filter(([, send]) => dispatchObserved(send)).map(([index, send]) =>
    ({ index: Number(index), ...textSendReceipt(entry, index, send, last) }));
}

export function awaitingTextSendIndexes(entry) {
  const last = lastObservedDispatch(entry);
  return occupiedSends(entry).filter(([index, send]) => {
    if (!dispatchObserved(send) || !hasTextSendReceipt(entry, index, send, last)) return true;
    if (send.terminal === 'rejection' || send.locallyResolved) return false;
    // Legacy cancellation could mark the whole request locally resolved before the provider replied.
    if (entry.locallyResolved && !interruptedTextRequest(entry)) return false;
    return !entry.status || entry.artifactFinalized === false
      || entry.transportCompleted && ['cancelled', 'timeout', 'transport'].includes(entry.errorCategory);
  }).map(([index]) => Number(index));
}

export function textRequestAwaiting(entry) {
  return awaitingTextSendIndexes(entry).length > 0;
}

export function validLegacyTextSendPlan(plan, roundId) {
  const { version, pages, firstSends, retrySends, evidenceSends } = plan;
  return version === TEXT_SEND_BUDGET_VERSION && Boolean(roundId) && plan.roundId === roundId
    && [pages, firstSends, retrySends, evidenceSends].every(value => count(value) !== undefined)
    && firstSends <= pages;
}

const emptyTextTotals = () => ({ requests: 0, httpAttempts: 0, receivedRequests: 0, failedRequests: 0, cancelledRequests: 0,
  uncertainDispatchAttempts: 0, incompleteRequests: 0, unresolvedRequests: 0, evidenceRequests: 0, evidenceRounds: 0,
  evidenceQueries: 0, localPages: 0, pageHits: 0, paidEvidenceContinuations: 0, reservedEvidenceContinuations: 0,
  historicalUnassignedRequests: 0, historicalUnknownContinuationRequests: 0, unknownCostAttempts: 0, unknownUsageAttempts: 0,
  unknownCostRequests: 0, unknownUsageRequests: 0, knownCost: null, ...unknownTokens() });
export const emptyTextEvidenceQuality = () => ({ excludedRequests: 0, unassignedRequests: 0, warnings: [], evidenceComplete: true });

export function summarizeTextRequests(entries, { basis = 'persistent-text-request-ledger' } = {}) {
  const total = emptyTextTotals(), byProject = Object.create(null), byTask = Object.create(null);
  for (const entry of entries) {
    const { projectId = 'unknown', taskId = 'unknown', status, errorCategory, usage } = entry;
    const sends = occupiedSends(entry), dispatched = sends.filter(([, send]) => dispatchObserved(send));
    const attempts = dispatched.length, exposed = sends.length;
    const reportedIndex = reportedSendIndex(entry, lastObservedDispatch(entry));
    const reports = dispatched.map(([index, send]) => send.usage ?? (index === reportedIndex ? usage : undefined)).filter(Boolean);
    const groups = [total, byProject[projectId] ??= emptyTextTotals(), byTask[JSON.stringify([projectId, taskId])] ??= emptyTextTotals()];
    for (const group of groups) {
      group.requests++; group.httpAttempts += attempts;
      group.uncertainDispatchAttempts += exposed - attempts;
      if (status === 'received') group.receivedRequests++;
      if (status === 'failed') group.failedRequests++;
      if (!status) group.incompleteRequests++;
      if (textRequestAwaiting(entry)) group.unresolvedRequests++;
      if (errorCategory === 'cancelled' || status === 'cancelled') group.cancelledRequests++;
      if (!entry.logicalStepId) group.historicalUnassignedRequests++;
      if (attempts && entry.evidenceContinuation === undefined) group.historicalUnknownContinuationRequests++;
      if (entry.evidenceContinuation && attempts) group.paidEvidenceContinuations++;
      if (entry.evidenceContinuation && exposed) group.reservedEvidenceContinuations++;
      if (entry.evidenceQueries) group.evidenceRequests++;
      group.evidenceRounds += entry.evidenceRounds ?? (attempts && entry.evidenceQueries ? 1 : 0);
      group.evidenceQueries += entry.evidenceQueries ?? 0;
      group.localPages += entry.localPages ?? 0;
      group.pageHits += entry.pageHits ?? 0;
      const unknownUsage = exposed - reports.filter(report => TOKEN_KEYS.some(key => report[key] !== null)).length;
      const unknownCost = exposed - reports.filter(report => report.cost !== null).length;
      group.unknownUsageAttempts += unknownUsage; group.unknownCostAttempts += unknownCost;
      if (unknownUsage) group.unknownUsageRequests++;
      if (unknownCost) group.unknownCostRequests++;
      for (const report of reports) {
        if (report.cost !== null) group.knownCost = (group.knownCost ?? 0) + report.cost;
        for (const key of TOKEN_KEYS) if (report[key] !== null) group[key] = (group[key] ?? 0) + report[key];
      }
    }
  }
  return { basis, total, byProject: { ...byProject }, byTask: { ...byTask } };
}

/** Decide admission from the same durable sends underlying the report. Unknowns retain their reservations. */
export function textSendStopReason(entries, current, { index, evidenceContinuation, budget = {}, reservation } = {}) {
  const { maxActualSends, maxEvidenceContinuations, maxTokens, maxCost, currency } = budget;
  if (current?.sends?.[index]) return 'text-send-already-reserved';
  const checkEvidence = maxEvidenceContinuations !== undefined && evidenceContinuation && !occupiedSends(current).length;
  if (maxActualSends !== undefined || checkEvidence) {
    let sends = 0, continuations = 0;
    for (const entry of entries) {
      const reserved = occupiedSends(entry).length;
      sends += reserved;
      if (reserved && entry.evidenceContinuation) continuations++;
    }
    if (maxActualSends !== undefined && sends >= maxActualSends) return 'text-send-limit';
    if (checkEvidence && continuations >= maxEvidenceContinuations) return 'text-evidence-limit';
  }
  if (maxTokens === undefined && maxCost === undefined) return;
  if (maxTokens !== undefined && !count(reservation?.tokens)) return 'text-token-bound-unavailable';
  if (maxCost !== undefined && (!currency || currency !== reservation?.currency || !safeCost(reservation?.cost))) return 'text-cost-bound-unavailable';
  let tokens = maxTokens === undefined ? 0n : BigInt(reservation.tokens);
  let cost = maxCost === undefined ? 0n : costUnits(reservation.cost, true);
  for (const entry of entries) {
    const last = lastObservedDispatch(entry);
    for (const [key, send] of occupiedSends(entry)) {
      const { usage: terminalUsage, currency: receiptCurrency } = textSendReceipt(entry, key, send, last);
      if (maxTokens !== undefined) {
        // A partial usage report can have an inferred total; keep the bound unless both components exist.
        const input = count(terminalUsage?.promptTokens), output = count(terminalUsage?.completionTokens);
        if (input !== undefined && output !== undefined) {
          const components = BigInt(input) + BigInt(output), reported = BigInt(count(terminalUsage.totalTokens) ?? 0);
          tokens += reported > components ? reported : components;
        } else {
          const bound = count(send.reservation?.tokens);
          if (!bound) return 'text-token-bound-unavailable';
          tokens += BigInt(bound);
        }
      }
      if (maxCost !== undefined) {
        if (terminalUsage?.cost != null && receiptCurrency !== undefined && receiptCurrency !== currency) return 'text-cost-bound-unavailable';
        const amount = receiptCurrency === currency && terminalUsage?.cost != null ? terminalUsage.cost
          : send.reservation?.currency === currency ? send.reservation.cost
          : undefined;
        if (!safeCost(amount)) return 'text-cost-bound-unavailable';
        cost += costUnits(amount, true);
      }
    }
  }
  if (maxTokens !== undefined && tokens > BigInt(maxTokens)) return 'text-token-limit';
  if (maxCost !== undefined && cost > costUnits(maxCost, false)) return 'text-cost-limit';
}

/** Rebuild observations from saved request artifacts; receiving text is not accepting a translation. */
export function textRequestFromArtifact(artifact, fallbackProjectId) {
  const { request = {}, result = {}, events = [] } = artifact;
  const context = { ...result.requestContext, ...request.requestContext };
  const projectId = context.projectId ?? request.projectId ?? fallbackProjectId;
  const taskId = context.taskId ?? request.taskId ?? context.jobId;
  const requestId = [result.id, request.requestId, fallbackProjectId ? artifact.id?.split('/').at(-1) : artifact.id]
    .find(value => typeof value === 'string' && value.length);
  if (typeof requestId !== 'string') throw new Error('持久用量汇总需要请求工件身份');
  const summary = result.summary ?? {};
  const sends = {}, intents = new Set(), responseBodies = new Set();
  const artifactRequestId = artifact.id?.split('/').at(-1);
  const proofIdentityMatches = [artifactRequestId, result.id, request.requestId].every(id => id === undefined || id === requestId);
  for (const event of events) {
    const index = event.index ?? 1;
    if (!sendIndex(index)) continue;
    if (event.index === index && ['body-start', 'body-end'].includes(event.type)) responseBodies.add(index);
    const { reservedTokens, reservedCost, reservedCurrency } = event;
    const send = sends[index];
    if (['send-intent', 'send', 'headers'].includes(event.type)) {
      if (event.type === 'send-intent' && event.index === index) intents.add(index);
      sends[index] = { ...send, ...(event.type === 'headers' ? { headers: true } : { intent: true }),
        journalOnly: event.type !== 'headers' && !event.dispatched && (send?.journalOnly ?? true),
        ...(event.type === 'headers' && count(event.statusCode) !== undefined ? { statusCode: event.statusCode } : {}),
        ...(event.dispatched === true ? { dispatched: true } : {}),
        ...(event.simulated === true ? { terminal: 'response' } : {}),
        ...(reservedTokens !== undefined || reservedCost !== undefined ? {
          reservation: { tokens: reservedTokens, cost: reservedCost, currency: reservedCurrency },
        } : {}),
      };
    } else if (event.type === 'send-cancelled-before-dispatch') {
      sends[index] = { ...send, cancelledBeforeSend: true, journalOnly: false };
    } else if (event.type === 'send-not-written' && proofIdentityMatches && intents.has(index)) {
      const proof = textSendNotWrittenProof(event.proof, requestId, event.index);
      if (proof) sends[index] = { ...send, dispatched: true, journalOnly: false, notWritten: proof };
    } else if (event.type === 'send-terminal' || event.type === 'body-end' && send?.statusCode >= 300) {
      const usage = mergeUsage(event.rawUsage, event.usage);
      sends[index] = { ...send, dispatched: true, journalOnly: false, terminal: event.terminal ?? 'rejection',
        ...(usage ? { usage } : {}), ...(event.costCurrency ? { costCurrency: event.costCurrency } : {}) };
    } else if (event.type === 'locally-resolved' && event.index && send && dispatchObserved(send)) {
      sends[index] = { ...send, locallyResolved: true };
    }
  }
  for (const index of responseBodies) {
    if (sends[index]?.notWritten) sends[index].headers = true;
  }
  const terminal = events.findLast(event => ['failure', 'parsed'].includes(event.type));
  const failure = result.status !== 'received' && terminal?.type === 'failure' ? terminal : undefined;
  const parsed = terminal?.type === 'parsed' ? terminal : undefined;
  // Keep raw and SDK provenance together until normalizing the terminal receipt.
  const usage = mergeUsage(summary.rawUsage, summary.usage, { fallbackRaw: terminal?.rawUsage, fallbackUsage: terminal?.usage });
  const evidence = events.findLast(event => event.type === 'evidence-processed') ?? {};
  const locallyResolved = events.some(event => event.type === 'locally-resolved') || undefined;
  return mergeTextRequest({}, {
    projectId, requestId, taskId, logicalStepId: context.logicalStepId ?? request.logicalStepId,
    role: request.role ?? context.purpose, stage: request.stage ?? context.stage, targetUnitIds: request.targetUnitIds,
    status: result.status ?? (failure ? 'failed' : undefined),
    artifactFinalized: result.status ? true : terminal ? false : undefined,
    statusCode: summary.statusCode ?? result.error?.statusCode ?? terminal?.statusCode,
    errorCategory: result.error?.category ?? failure?.category, transportRequests: summary.transportRequests ?? terminal?.transportRequests,
    fetchStarted: summary.fetchStarted ?? terminal?.fetchStarted, transportCompleted: parsed ? true : undefined,
    parsedSendIndex: parsed?.index ?? parsed?.transportRequests,
    sends, usage, locallyResolved, evidenceContinuation: request.evidenceContinuation, costCurrency: summary.costCurrency ?? terminal?.costCurrency,
    evidenceRounds: evidence.evidenceRounds, evidenceQueries: evidence.evidenceQueries ?? count(summary.evidenceRequests),
    localPages: evidence.localPages, pageHits: evidence.pageHits,
  });
}

export function summarizeRequestArtifacts(artifacts = []) {
  const requests = new Map();
  for (const artifact of artifacts) {
    const entry = textRequestFromArtifact(artifact);
    const key = JSON.stringify([entry.projectId, entry.requestId]);
    requests.set(key, mergeTextRequest(requests.get(key), entry));
  }
  return summarizeTextRequests(requests.values(), { basis: 'persistent-request-artifacts' });
}
