import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitingTextSendIndexes, mergeUsage, mergeTextRequest, normalizeUsage, summarizeRequestArtifacts, textRequestFromArtifact, textSendStopReason, recordUsage, resetUsage, usageSummary } from './usage.mjs';
import { loadRequestUsageSummary } from './request-artifacts.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('cache read/write dialects normalize without inventing unreported counts or cost', () => {
  assert.equal(normalizeUsage({ inputTokens: 10, inputTokenDetails: { cacheReadTokens: 4, cacheWriteTokens: 2 } }).cacheReadTokens, 4);
  assert.equal(normalizeUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 3 } }).cacheReadTokens, 3);
  assert.equal(normalizeUsage({ prompt_tokens: 10, prompt_cache_hit_tokens: 6 }).cacheReadTokens, 6);
  assert.equal(normalizeUsage({ cache_read_input_tokens: 8, cache_creation_input_tokens: 5 }).cacheWriteTokens, 5);
  assert.equal(normalizeUsage({ inputTokens: 10 }).cacheReadTokens, null);
  assert.equal(normalizeUsage({ inputTokens: 10 }).cost, null);
  resetUsage(); recordUsage({ usage: { inputTokens: 10 } });
  assert.equal(usageSummary().total.cacheReadTokens, null);
  recordUsage({ usage: { inputTokens: 10, cacheReadTokens: 0 } });
  assert.equal(usageSummary().total.cacheReadTokens, 0); resetUsage();
});

test('usage merge distinguishes cache hits, reported zero, and unknown counts', () => {
  const sdkDefault = { inputTokens: 100, inputTokenDetails: { cacheReadTokens: 0 }, raw: { prompt_tokens: 100 } };
  const sdkExplicit = { ...sdkDefault, raw: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } };
  const cases = [
    ['raw hit and SDK default zero', { prompt_cache_hit_tokens: 64 }, sdkDefault, 64],
    ['both report zero', { prompt_cache_hit_tokens: 0 }, sdkExplicit, 0],
    ['raw-only explicit zero', { prompt_cache_hit_tokens: 0 }, undefined, 0],
    ['SDK-only explicit zero with provenance', undefined, sdkExplicit, 0],
    ['SDK-only explicit zero without provenance', undefined, { inputTokenDetails: { cacheReadTokens: 0 } }, 0],
    ['SDK raw provenance contains a hit', undefined, { ...sdkDefault, raw: { prompt_cache_hit_tokens: 64 } }, 64],
    ['SDK default without a report', { prompt_tokens: 100 }, sdkDefault, null],
    ['both null or missing', { prompt_tokens: 100, prompt_cache_hit_tokens: null }, { inputTokens: 100 }, null],
    ['larger SDK hit', { prompt_cache_hit_tokens: 32 }, { inputTokenDetails: { cacheReadTokens: 64 } }, 64],
  ];
  for (const [description, raw, sdk, expected] of cases) {
    assert.equal(mergeUsage(raw, sdk).cacheReadTokens, expected, description);
  }
  assert.equal(mergeUsage(undefined, { cacheReadTokens: null }), undefined);
});

test('usage merge fills individual fields and derives a total after merging', () => {
  const raw = { prompt_tokens: 100, cache_creation_input_tokens: 5, total_cost: 0 };
  const sdk = { inputTokens: 99, outputTokens: 12, outputTokenDetails: { reasoningTokens: 3 },
    inputTokenDetails: { cacheWriteTokens: 8 }, cost: 0.2 };
  assert.deepEqual(mergeUsage(raw, sdk), {
    promptTokens: 100, completionTokens: 12, reasoningTokens: 3, totalTokens: 112,
    cacheReadTokens: null, cacheWriteTokens: 8, cost: 0,
  });
  assert.equal(mergeUsage(raw, { ...sdk, totalTokens: 115 }).totalTokens, 115);
  assert.equal(mergeUsage({ ...raw, total_tokens: 114 }, { ...sdk, totalTokens: 115 }).totalTokens, 114);
});

test('saved artifact reconstruction deduplicates identities and keeps retry/cancellation/unknown attempts visible after restart', () => {
  const artifact = { request: { requestContext: { projectId: 'project', taskId: 'text' } },
    result: { id: 'a', status: 'received', summary: { transportRequests: 2, usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cost: 0.1 } } },
    events: [{ type: 'send', index: 1 }, { type: 'send', index: 2 }] };
  const cancelled = { request: { requestContext: { projectId: 'project', taskId: 'text' } },
    result: { id: 'b', status: 'failed', error: { category: 'cancelled' }, summary: { transportRequests: 1 } }, events: [] };
  const queued = { id: 'c', request: { requestContext: { projectId: 'other', taskId: 'queued' } }, events: [] };
  const source = [artifact, artifact, cancelled, queued];
  const before = summarizeRequestArtifacts(source), restored = summarizeRequestArtifacts(JSON.parse(JSON.stringify(source)));
  assert.deepEqual(restored, before); assert.equal(before.total.requests, 3); assert.equal(before.total.httpAttempts, 3);
  assert.equal(before.total.knownCost, 0.1); assert.equal(before.total.unknownCostAttempts, 2);
  assert.equal(before.total.unknownUsageAttempts, 2); assert.equal(before.total.cancelledRequests, 1);
  assert.equal(before.total.cacheReadTokens, 4); assert.equal(before.total.cacheWriteTokens, null);
  assert.equal(before.byProject.other.knownCost, null);
  assert.equal(before.total.acceptedUnits, undefined, 'received candidates are never counted as accepted delivery');
});

test('historical failure artifacts reconcile sparse live usage once per request', t => {
  resetUsage();
  t.after(resetUsage);
  const usage = { inputTokens: 100, outputTokens: 12, inputTokenDetails: { cacheReadTokens: 0 } };
  const rawUsage = { prompt_cache_hit_tokens: 64, total_cost: 0.25 };
  const artifact = { result: { id: 'historical-failure', status: 'failed', summary: { fetchStarted: true, usage, rawUsage } } };
  recordUsage({ usage, rawUsage, outcome: 'failed' });
  const { total } = summarizeRequestArtifacts([artifact, structuredClone(artifact)]);
  assert.equal(total.requests, 1);
  assert.equal(total.failedRequests, 1);
  assert.equal(total.httpAttempts, 1);
  assert.equal(total.cacheReadTokens, 64);
  assert.equal(total.totalTokens, 112);
  assert.equal(total.knownCost, 0.25);
  assert.equal(total.unknownUsageAttempts, 0);
  assert.equal(total.unknownCostAttempts, 0);
  assert.equal(total.reasoningTokens, null);
  const { cost, costedRequests, ...live } = usageSummary().total;
  assert.deepEqual(Object.fromEntries(Object.keys(live).map(key => [key, total[key]])), live);
  assert.equal(cost, total.knownCost);
  assert.equal(costedRequests, 1);
});

test('on-demand usage reads persistent artifacts beyond task-history projections and reports incomplete evidence', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-usage-artifacts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (let index = 0; index < 23; index++) {
    const root = path.join(directory, `request-${index}`); await mkdir(root);
    await writeFile(path.join(root, 'request.json'), JSON.stringify({ requestContext: { projectId: 'p', taskId: 't' } }));
    await writeFile(path.join(root, 'events.jsonl'), '{"type":"send","index":1}\n');
    await writeFile(path.join(root, 'result.json'), JSON.stringify({ id: `r-${index}`, status: 'received', summary: { transportRequests: 1, usage: { inputTokens: 1, cost: 0.01 } } }));
  }
  const first = await loadRequestUsageSummary(directory), restarted = await loadRequestUsageSummary(directory);
  assert.deepEqual(restarted, first); assert.equal(first.total.requests, 23); assert.equal(first.total.httpAttempts, 23);
  assert.equal(first.total.unknownCostAttempts, 0); assert.equal(first.total.cacheReadTokens, null);
  assert.equal(first.evidenceComplete, true);
  await writeFile(path.join(directory, 'request-0', 'result.json'), '{unfinished');
  const partial = await loadRequestUsageSummary(directory);
  assert.equal(partial.total.requests, 23); assert.equal(partial.total.unknownCostAttempts, 1);
  assert.equal(partial.evidenceComplete, false); assert.equal(partial.warnings[0].code, 'UNREADABLE_REQUEST_EVIDENCE');
});

test('a persisted send intention is not proof of an HTTP attempt or a paid cancellation', () => {
  const beforeSend = { id: 'cancelled', result: { status: 'failed', error: { category: 'cancelled' }, summary: { transportRequests: 0 } },
    events: [{ type: 'send', index: 1 }] };
  const stopped = summarizeRequestArtifacts([beforeSend]);
  assert.equal(stopped.total.httpAttempts, 0); assert.equal(stopped.total.unknownCostAttempts, 0);
  const interrupted = summarizeRequestArtifacts([{ id: 'unfinished', events: [{ type: 'send', index: 1 }] }]);
  assert.equal(interrupted.total.httpAttempts, 0); assert.equal(interrupted.total.uncertainDispatchAttempts, 1);
  assert.equal(interrupted.total.unknownCostAttempts, 1); assert.equal(interrupted.total.knownCost, null);
});

test('a cancelled send stays unresolved after either kind of header until there is a complete rejection', () => {
  const artifact = (id, statusCode, complete) => ({ id,
    events: [{ type: 'send', dispatched: true, index: 1 }, { type: 'headers', index: 1, statusCode },
      ...(complete ? [{ type: 'send-terminal', index: 1, terminal: 'rejection' }] : []), { type: 'locally-resolved' }],
    result: { status: 'failed', error: { category: 'cancelled' }, summary: { transportRequests: 1 } },
  });
  const { total } = summarizeRequestArtifacts([artifact('lost-200', 200), artifact('lost-400', 400), artifact('rejected', 400, true)]);
  assert.equal(total.httpAttempts, 3);
  assert.equal(total.unresolvedRequests, 2);
  assert.equal(total.unknownCostAttempts, 3);
  assert.equal(total.uncertainDispatchAttempts, 0);
});

test('an unfinished send-intent is reconstructed as pending unless later evidence settles it', () => {
  const rejection = { type: 'headers', index: 1, statusCode: 422 }, intent = { type: 'send-intent', index: 1 };
  const { total } = summarizeRequestArtifacts([{ id: 'intent-only', events: [intent] },
    { id: 'rejected-before-result', events: [intent, rejection, { type: 'body-end', index: 1 }] },
    { id: 'blocked', events: [intent], result: { status: 'failed', summary: { transportRequests: 0 } } }]);
  assert.deepEqual([total.httpAttempts, total.uncertainDispatchAttempts, total.unresolvedRequests], [1, 1, 1]);
});

test('pre-write proof excludes only its own send from locks and hard limits', () => {
  const reservation = { tokens: 10, cost: 0.1, currency: 'USD' };
  const proof = { requestId: 'compatibility', sendIndex: 2, stage: 'tls', code: 'ERR_TLS_CERT_ALTNAME_INVALID' };
  const intent = index => ({ type: 'send-intent', index, reservedTokens: 10, reservedCost: 0.1, reservedCurrency: 'USD' });
  const send = index => ({ type: 'send', index, dispatched: true });
  const noWrite = { type: 'send-not-written', index: 2, proof };
  const artifact = { id: 'compatibility', result: { status: 'failed', error: { category: 'transport' }, summary: { transportRequests: 2 } },
    events: [intent(1), send(1), intent(2), send(2), noWrite] };
  const entry = textRequestFromArtifact(artifact);
  assert.deepEqual(awaitingTextSendIndexes(entry), [1]);
  assert.deepEqual(entry.sends[2].notWritten, proof);
  assert.deepEqual(Object.keys(entry.sends), ['1', '2']);
  assert.equal(entry.locallyResolved, undefined);
  const { total } = summarizeRequestArtifacts([artifact]);
  assert.deepEqual([total.httpAttempts, total.unknownCostAttempts, total.unresolvedRequests], [1, 1, 1]);
  const check = budget => textSendStopReason([entry], {}, { index: 1, reservation, budget });
  assert.equal(check({ maxActualSends: 2, maxTokens: 20, maxCost: 0.2, currency: 'USD' }), undefined);
  assert.equal(check({ maxActualSends: 1 }), 'text-send-limit');
  assert.equal(check({ maxTokens: 19 }), 'text-token-limit');
  assert.equal(check({ maxCost: 0.19, currency: 'USD' }), 'text-cost-limit');

  const received = { type: 'send-terminal', index: 1, terminal: 'rejection', usage: { inputTokens: 3, outputTokens: 0, cost: 0.01 }, costCurrency: 'USD' };
  const completed = { ...artifact, events: [intent(1), send(1), received, intent(2), send(2), noWrite] };
  const accounted = summarizeRequestArtifacts([completed]).total;
  assert.deepEqual([accounted.httpAttempts, accounted.totalTokens, accounted.knownCost, accounted.unresolvedRequests], [1, 3, 0.01, 0]);
});

test('replay ignores unbound or contradictory pre-write proof', () => {
  const intent = { type: 'send-intent', index: 1 }, send = { type: 'send', index: 1, dispatched: true };
  const proof = { requestId: 'bound', sendIndex: 1, stage: 'tcp', code: 'ECONNREFUSED' };
  const observed = { type: 'send-not-written', index: 1, proof };
  const replay = (events, result) => textRequestFromArtifact({ id: 'bound', events, result });
  for (const events of [
    [send, observed], [observed, intent, send], [intent, send, { ...observed, index: undefined }],
    [intent, send, { ...observed, proof: { ...proof, requestId: 'different' } }],
    [intent, send, { ...observed, proof: { ...proof, sendIndex: 2 } }],
    [intent, send, { ...observed, proof: { ...proof, stage: 'dns' } }],
    [intent, send, { ...observed, proof: { ...proof, code: 'ETIMEDOUT' } }],
    [intent, send, { type: 'failure', index: 1, code: 'ECONNREFUSED', transportRequests: 1 }],
    [intent, send, { type: 'headers', index: 1, statusCode: 200 }, observed],
    [intent, send, observed, { type: 'body-start', index: 1 }],
  ]) assert.deepEqual(awaitingTextSendIndexes(replay(events)), [1]);
  assert.deepEqual(awaitingTextSendIndexes(replay([intent, send, observed], { id: 'elsewhere' })), [1]);
  assert.deepEqual(awaitingTextSendIndexes(replay([intent, send, observed], { status: 'failed', summary: { statusCode: 503 } })), [1]);
  assert.deepEqual(awaitingTextSendIndexes(replay([intent, send, observed])), []);
});

test('applying one parsed send leaves unrelated unconfirmed sends and reservations locked', () => {
  const entry = mergeTextRequest({}, { status: 'failed', errorCategory: 'cancelled', transportCompleted: true, parsedSendIndex: 1, sends: {
    1: { dispatched: true }, 2: { dispatched: true, headers: true, statusCode: 400 }, 3: { intent: true },
  } });
  assert.deepEqual(awaitingTextSendIndexes(entry), [1, 2, 3]);
  const applied = mergeTextRequest(entry, { locallyResolved: true, resolvedSendIndex: 1, transportRequests: 2 });
  assert.deepEqual(awaitingTextSendIndexes(applied), [2, 3]);
  const beforeDispatch = mergeTextRequest(applied, { index: 3, cancelledBeforeSend: true });
  assert.deepEqual(awaitingTextSendIndexes(beforeDispatch), [2]);
  const rejected = mergeTextRequest(beforeDispatch, { index: 2, sendTerminal: 'rejection' });
  assert.deepEqual(awaitingTextSendIndexes(rejected), []);
});

test('one request retains the distinct usage of a complete rejection and its compatibility fallback', () => {
  const { total } = summarizeRequestArtifacts([{ id: 'two-receipts', events: [
    { type: 'send-terminal', index: 1, terminal: 'rejection', usage: { inputTokens: 3, outputTokens: 0, cost: 0.01 }, costCurrency: 'USD' },
    { type: 'send-terminal', index: 2, terminal: 'response', usage: { inputTokens: 5, outputTokens: 1, cost: 0.02 }, costCurrency: 'USD' },
  ], result: { status: 'received', summary: { transportRequests: 2, usage: { inputTokens: 5, outputTokens: 1, cost: 0.02 }, costCurrency: 'USD' } } }]);
  assert.deepEqual([total.httpAttempts, total.totalTokens, total.knownCost, total.unknownCostAttempts, total.unresolvedRequests], [2, 9, 0.03, 0, 0]);
});

test('token and amount admission retain unknowns, price exact boundary, and count each compatibility send', () => {
  const budget = { maxActualSends: 4, maxEvidenceContinuations: 1, maxTokens: 100, maxCost: 0.3, currency: 'USD' };
  const reservation = { tokens: 50, cost: 0.1, currency: 'USD' };
  const first = mergeTextRequest({}, { requestId: 'r', index: 1, intent: true, dispatched: true, evidenceContinuation: true,
    reservation, status: 'received', usage: normalizeUsage({ inputTokens: 1, cost: 0 }) });
  const check = (entry, patch) => textSendStopReason([entry], patch.current ?? entry, {
    index: 2, evidenceContinuation: true, budget, reservation: { tokens: 50, cost: 0.2, currency: 'USD' }, ...patch,
  });
  assert.equal(check(first, {}), undefined, 'same logical continuation and exact upper bounds are allowed');
  assert.equal(check(first, { current: {} }), 'text-evidence-limit');
  assert.equal(check(first, { reservation: { tokens: 51, cost: 0.1, currency: 'USD' } }), 'text-token-limit');
  assert.equal(check(first, { reservation: { tokens: 1, cost: 0.200001, currency: 'USD' } }), 'text-cost-limit');
  assert.equal(check(first, { reservation: { tokens: 1, cost: 0, currency: 'EUR' } }), 'text-cost-bound-unavailable');
  const priced = mergeTextRequest(first, { costCurrency: 'USD', usage: normalizeUsage({ cost: 0 }) });
  assert.equal(check(priced, { reservation: { tokens: 1, cost: 0.3, currency: 'USD' } }), undefined, 'explicit same-currency zero releases its bound');
  const inconsistent = mergeTextRequest({}, { index: 1, dispatched: true, reservation, status: 'received',
    usage: normalizeUsage({ inputTokens: 80, outputTokens: 5, totalTokens: 1 }) });
  assert.equal(check(inconsistent, { reservation: { tokens: 20, cost: 0.1, currency: 'USD' } }), 'text-token-limit',
    'an understated reported total cannot override the reported component sum');
  const old = mergeTextRequest({}, { index: 1, dispatched: true });
  assert.equal(check(old, {}), 'text-token-bound-unavailable');
  assert.equal(check(old, { budget: { maxCost: 0.3, currency: 'USD' } }), 'text-cost-bound-unavailable');
  const oldPriced = mergeTextRequest(old, { status: 'received', costCurrency: 'USD', usage: normalizeUsage({ cost: 0.1 }) });
  assert.equal(check(oldPriced, { budget: { maxCost: 0.3, currency: 'USD' } }), undefined,
    'a historical same-currency charge can settle without a historical reservation');
  assert.equal(check(oldPriced, { budget: { maxCost: 0.2, currency: 'USD' } }), 'text-cost-limit');
  const conflicting = mergeTextRequest(oldPriced, { costCurrency: 'EUR', usage: normalizeUsage({ cost: 0.2 }) });
  assert.equal(conflicting.costCurrency, null);
  assert.equal(check(conflicting, { budget: { maxCost: 1, currency: 'USD' } }), 'text-cost-bound-unavailable',
    'conflicting receipts cannot change the currency of the retained amount');
  const foreign = mergeTextRequest(first, { costCurrency: 'EUR', usage: normalizeUsage({ cost: 0 }) });
  assert.equal(check(foreign, { budget: { maxCost: 1, currency: 'USD' } }), 'text-cost-bound-unavailable',
    'a same-currency prior reservation cannot hide a foreign-currency terminal charge');
  const current = { index: 1, reservation: { tokens: 1, cost: 0.01, currency: 'USD' } };
  assert.equal(textSendStopReason([], {}, { ...current, budget: { maxTokens: 0 } }), 'text-token-limit');
  assert.equal(textSendStopReason([], {}, { ...current, budget: { maxCost: 0, currency: 'USD' } }), 'text-cost-limit');
  assert.equal(textSendStopReason([], {}, { ...current, evidenceContinuation: true, budget: { maxEvidenceContinuations: 0 } }), 'text-evidence-limit');
});

test('text-only artifact projections exclude other channels and explicitly expose unassigned historical evidence', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-usage-channel-filter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const save = async (id, request, cost) => {
    const root = path.join(directory, id); await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'request.json'), JSON.stringify(request));
    await writeFile(path.join(root, 'result.json'), JSON.stringify({ id, status: 'received', summary: { transportRequests: 1, usage: { inputTokens: 10, cost } } }));
  };
  await save('translation', { role: 'translation' }, 1);
  await save('proofreading', { requestContext: { purpose: 'proofreading' } }, 2);
  await save('known-assist', { role: 'recollection' }, 4);
  await save('images/old-image', {}, 8);
  await save('recollection/old-assist', {}, 16);
  await save('unassigned', {}, 32);
  const full = await loadRequestUsageSummary(directory), text = await loadRequestUsageSummary(directory, { roles: ['translation', 'proofreading'] });
  assert.equal(full.total.requests, 6); assert.equal(full.total.knownCost, 63);
  assert.equal(text.total.requests, 2); assert.equal(text.total.knownCost, 3);
  assert.equal(text.excludedRequests, 3); assert.equal(text.unassignedRequests, 1);
  assert.equal(text.evidenceComplete, false); assert.ok(text.warnings.some(warning => warning.code === 'UNASSIGNED_REQUEST_ROLE'));
});
