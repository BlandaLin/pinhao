import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { sdkProvider, receiveTextResponse, retryAfterMilliseconds, REVIEW_PROTOCOL, acquireModelRequestSlot, acquireRequestSlot, configureRequestSlots, liveRequestSlots, sharedCooldown, normalizeFragmentTranslation, assertFormatSlotsPreserved } from './provider.mjs';
import { applyTextRepair, repairTextPrompt, taskPrompt, compactEvidenceHistory, modelCompatibilityKey, modelConnectionKey, normalizeTextRequestBudget, normalizeVerifiedBilling, runTextRequestBudget } from './provider.mjs';
import { setModelSystemFetch } from './model-network.mjs';
import { providerCapacityFailure } from './request-recovery.mjs';
import { createTextWire } from './text-wire.mjs';
import { awaitingTextSendIndexes, mergeTextRequest, mergeUsage, textRequestFromArtifact, textSendStopReason, usageEntries } from './usage.mjs';
import { createNetworkFixture } from '../../apps/desktop/electron/tests/fixtures/network-fixture.mjs';

const units = [{ id: 'u1', source: 'Start', revision: 1 }, { id: 'u2', source: 'Continue', revision: 1 }];
const wire = createTextWire({ task: 'translation', units, referenceOnly: [], glossary: [] });
const request = { system: 'Return the current short-reference text protocol.', prompt: wire.prompt, wire };
const reviewWire = createTextWire({ task: 'proofreading', responseProtocol: REVIEW_PROTOCOL, units: units.slice(0, 1), referenceOnly: [], glossary: [] });
const reviewRequest = { ...request, prompt: reviewWire.prompt, wire: reviewWire, responseProtocol: REVIEW_PROTOCOL };
const plainResponse = (rows = [], auxiliary) => [...rows.map(([ref, text]) => `[${ref}]\n${text}`), '[完成]',
  ...(auxiliary ? [`[附加信息]\n${JSON.stringify(auxiliary)}`] : [])].join('\n');

test('repair feedback stays with the failed revision and never narrows a mixed delivery page', () => {
  const failed = { id: 'failed-target', source: 'Try again.', sourceHash: 'first', revision: 1 };
  const fresh = { id: 'fresh-target', source: 'Continue inside.', sourceHash: 'second', revision: 1 };
  const build = pending => taskPrompt('translation', pending, 'zh-Hans');
  const task = { error: 'Stale task diagnostic', textRepair: [{ targets: [failed], message: 'Missing the required marker.',
    rejectedEntries: [{ unitId: failed.id, message: 'Use the original marker.' }] }] };
  const pending = [fresh, failed], prompt = build(pending);
  const repaired = applyTextRepair(prompt, task, pending);
  assert.deepEqual(repaired.wire.targetIds, pending.map(({ id }) => id));
  assert.deepEqual(repaired.wire.state, prompt.wire.state);
  assert.match(repaired.prompt, /\[u2\]：Use the original marker\./);
  assert.doesNotMatch(repaired.prompt, /\[u1\]：|Stale task diagnostic/);
  assert.match(repaired.prompt, /本次待处理文字每条各交一次/);

  const changed = [fresh, { ...failed, revision: 2 }], ordinary = build(changed);
  assert.equal(applyTextRepair(ordinary, task, changed), ordinary);
  assert.equal(repairTextPrompt(ordinary, 'Off-page failure', { missingIds: ['old-target'] }), ordinary);
});

test('managed fragment boundaries are restored', () => {
  assert.equal(normalizeFragmentTranslation({ id: 'tail', source: 'Ingredients  ', context: { fragment: true } }, '食材'), '食材  ');
  assert.equal(normalizeFragmentTranslation({ id: 'head', source: ' accepted', context: { fragment: true } }, '已接受'), ' 已接受');
  assert.equal(normalizeFragmentTranslation({ id: 'exact', source: 'Ingredients  ', context: { fragment: true } }, '食材  '), '食材  ');
  assert.equal(normalizeFragmentTranslation({ id: 'ctrl', source: '{{CTRL0001}}Ingredients  ', context: { fragment: true }, tokens: ['{{CTRL0001}}'] }, '{{CTRL0001}}食材'), '{{CTRL0001}}食材  ');
  assert.equal(normalizeFragmentTranslation({ id: 'ctrl-tail', source: 'Ingredients{{CTRL0001}}  ', context: { fragment: true }, tokens: ['{{CTRL0001}}'] }, '食材{{CTRL0001}}'), '食材{{CTRL0001}}  ');
  assert.equal(normalizeFragmentTranslation({ id: 'raw', source: 'Ingredients', rawSource: 'Ingredients  ', context: { fragment: true } }, '食材'), '食材  ');
  assert.equal(normalizeFragmentTranslation({ id: 'token-edge', source: 'Ingredients{{CTRL0001}}', rawSource: 'Ingredients\n', context: { fragment: true }, tokens: ['{{CTRL0001}}'] }, '食材{{CTRL0001}}'), '食材{{CTRL0001}}');
  assert.equal(normalizeFragmentTranslation({ id: 'ordinary', source: 'Plain line  ' }, '普通文本'), '普通文本');
});

const formatUnit = (source, controlBindings) => ({ id: 'format', source, context: { siteKind: 'format-template', controlBindings } });

test('proven format templates reject missing occurrences, unbound indices and changed format constraints', () => {
  const level = formatUnit('Level {0}');
  assert.throws(() => assertFormatSlotsPreserved(level, '等级'), /格式占位符缺失/);
  assert.throws(() => assertFormatSlotsPreserved(level, '等级 {{0}}'), /格式占位符缺失/);
  assert.throws(() => assertFormatSlotsPreserved(level, '等级 {0} {3}'), /格式占位符新增.*\{3\}/);
  assert.throws(() => assertFormatSlotsPreserved(formatUnit('Pair {0} / {0}'), '一对 {0}'), /格式占位符缺失/);
  const aligned = formatUnit('Rate {1,-4:0.0}');
  for (const translation of ['比率 {1,4:0.0}', '比率 {1,-4:F2}', '比率 {1}', '比率 {{{1,-4:0.0}}}']) {
    assert.throws(() => assertFormatSlotsPreserved(aligned, translation), /格式占位符新增或格式改变/);
  }
  for (const translation of ['等级 {0} }', '等级 {0} {label}', '等级 { 0}', '等级 {0,+4}', '等级 {0:bad{format}']) {
    assert.throws(() => assertFormatSlotsPreserved(level, translation), /格式模板语法无效/);
  }
  assert.throws(() => assertFormatSlotsPreserved(formatUnit('Fixed {{0}}'), '固定 {0}'), /格式占位符新增/);
});

test('proven templates allow reordering, same-format reuse, escaped braces and restored controls', () => {
  const unit = formatUnit('Rate {{CTRL0001}} of {{CTRL0002}}', { '{{CTRL0001}}': '{0, -4:0.0}', '{{CTRL0002}}': '{1}' });
  assert.doesNotThrow(() => assertFormatSlotsPreserved(unit, '比率 {{{{CTRL0002}}}} / {00,-04:0.0} {{CTRL0001}} / {{3}} / {{ }}'));
  assert.doesNotThrow(() => assertFormatSlotsPreserved(formatUnit('Fixed {{0}}'), '固定 {{3}}'));
  assert.doesNotThrow(() => assertFormatSlotsPreserved(formatUnit('Rate {{{0:D2}}}'), '比率 {{{0:D2}}}'));
});

test('ordinary and legacy untyped display text is not interpreted as a format template', () => {
  assert.doesNotThrow(() => assertFormatSlotsPreserved({ source: 'Text {0}', context: { siteKind: 'concat-fragment' } }, '说明 {3}'));
  assert.doesNotThrow(() => assertFormatSlotsPreserved({ source: 'Text {0}', context: { fragment: true } }, '说明'));
  assert.doesNotThrow(() => assertFormatSlotsPreserved({ source: 'Text }' }, '说明 {'));
});

test('archived evidence keeps exact raw intervals and independent body and relationship cursors', () => {
  const evidence = { unitId: 'u1', section: 'reading' }, story = { kind: 'scene', id: 'scene' };
  const receipts = compactEvidenceHistory([
    { query: { evidence, offset: 4 }, rawEvidence: ['a', 'b', 'c'], returnedIds: ['u1'], total: 7, nextOffset: null },
    { query: { story, offset: 0 }, scopeVersion: 's', dependencyVersion: 'v', returnedIds: ['a', 'b'],
      readRanges: [[0, 1], [4, 5]], nextOffset: 5, relationships: ['r1', 'r2'], relationshipReadRanges: [[0, 2]],
      relationshipTotal: 5, nextRelationshipOffset: 2 },
    { query: { story: { ...story, mode: 'relationships' }, offset: 2 }, scopeVersion: 's', dependencyVersion: 'v',
      readRanges: [[2, 5]], total: 5, nextOffset: null },
    { query: { story, offset: 0 }, scopeVersion: 's', dependencyVersion: 'v', cached: true, returnedIds: ['a', 'b'], nextOffset: 1 },
  ]);
  assert.deepEqual(receipts.map(({ readRanges, cursor }) => [readRanges, cursor]), [
    [[[4, 7]], null], [[[0, 1], [4, 5]], 5], [[[0, 5]], null],
  ]);
});

test('reopening a seen reference after completion, auxiliary or fence revokes the whole delivery', () => {
  for (const boundary of ['[完成]', '[附加信息]\n{}', '[完成]\n```']) {
    const prefix = boundary.endsWith('```') ? '```text\n' : '';
    const raw = `${prefix}[u1]\nfirst\n[u2]\nsecond\n${boundary}\n[u1]\nother delivery\n[完成]`;
    for (const responseWire of [wire, createTextWire({ task: 'proofreading', responseProtocol: REVIEW_PROTOCOL, units, referenceOnly: [], glossary: [] })]) {
      assert.throws(() => receiveTextResponse(raw, { wire: responseWire, finishReason: 'stop' }), error => {
        assert.deepEqual(new Set(error.invalidatedIds), new Set(['u1', 'u2']));
        assert.deepEqual(error.completedRecords, []);
        assert.equal(error.partialReview, undefined); return true;
      });
    }
  }
  assert.throws(() => receiveTextResponse('[u1]\nfirst\n[u2]\nsecond\n[u1]\nduplicate', { wire, finishReason: 'stop' }), error => {
    assert.deepEqual(error.invalidatedIds, ['u1']);
    assert.deepEqual(error.completedRecords, [{ id: 'u2', translation: 'second', notes: '' }]); return true;
  });
});

test('fenced trailing prose is diagnosed without becoming translation or buying response repair', () => {
  const raw = '```text\n[u1]\nfirst\n[u2]\nsecond\n[完成]\n```\nThis was only a suggested example, do not use it.';
  const result = receiveTextResponse(raw, { wire, finishReason: 'stop' });
  assert.deepEqual(result.records.map(row => row.translation), ['first', 'second']);
  assert.equal(result.responseWarnings[0].code, 'RESPONSE_WRAPPER_TRAILING_PROSE');
  assert.equal(result.responseRepair, undefined);
  assert.throws(() => receiveTextResponse(raw + '\n[u1]\ncompeting\n[完成]', { wire, finishReason: 'stop' }), error => {
    assert.deepEqual(new Set(error.invalidatedIds), new Set(['u1', 'u2']));
    assert.deepEqual(error.completedRecords, []); return true;
  });
});

for (const kind of ['disk', 'size', 'error-size']) test(`hard receive failure aborts its own still-generating SDK transport: ${kind}`, async t => {
  let aborted = false, produced = 0, timer;
  const failure = Object.assign(new Error('Synthetic disk full during receipt'), { code: 'ENOSPC' });
  t.after(() => clearInterval(timer));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const stream = new ReadableStream({
      start(controller) {
        options.signal.addEventListener('abort', () => {
          aborted = true; clearInterval(timer); controller.error(options.signal.reason);
        }, { once: true });
        timer = setInterval(() => {
          produced++;
          const content = kind === 'size' ? 'x'.repeat(2048) : '[u1]\nneutral\n[u2]\n';
          controller.enqueue(new TextEncoder().encode(kind === 'error-size' ? 'x'.repeat(1024)
            : `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`));
        }, 25);
      },
    });
    return new Response(stream, { status: kind === 'error-size' ? 402 : 200,
      headers: { 'content-type': kind === 'error-size' ? 'application/json' : 'text/event-stream' } });
  });
  await assert.rejects(sdkProvider({ ...request, connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'synthetic-memory' },
    maxResponseBytes: kind === 'disk' ? 1024 * 1024 : 1024,
    onTransport: event => { if (kind === 'disk' && event.type === 'text-delta') throw failure; },
  }), error => {
    if (kind === 'disk') assert.equal(error, failure);
    else assert.equal(error.code, 'RESPONSE_SIZE_LIMIT');
    assert.equal(error.category, 'transport'); return true;
  });
  const atFailure = produced;
  await delay(220);
  assert.equal(aborted, true, 'the actual SDK request signal was aborted');
  assert.equal(produced, atFailure, 'the synthetic upstream does not keep producing a delayed tail');
  if (kind === 'error-size') assert.equal(produced, 2, '402 diagnosis cannot bypass the common byte fuse and drain the full body');
  assert.equal(liveRequestSlots(), 0);
});

test('only an explicit in-flight budget response receives temporary capacity classification and its actual Retry-After', () => {
  const body = { error: { code: 402, message: 'Current in-flight budget exceeded.', metadata: { reason: 'in_flight_budget_exhausted', headers: { 'Retry-After': '120' } } } };
  const failure = providerCapacityFailure({ statusCode: 402, body: JSON.stringify(body), responseHeaders: new Headers() });
  assert.equal(failure.code, 'PROVIDER_CAPACITY');
  assert.equal(failure.retryAfterMs, 120000);
  assert.equal(failure.providerReason, 'in_flight_budget_exhausted');
  assert.equal(providerCapacityFailure({ statusCode: 402, body: { error: { code: 402, message: 'Insufficient credits.' } } }), undefined);
  assert.equal(providerCapacityFailure({ statusCode: 400, body }), undefined);
  assert.equal(providerCapacityFailure({ statusCode: 402, body: 'invalid JSON' }), undefined);
});

test('a request queued behind a slot rechecks new cooldowns, releases its slot while waiting and remains cancellable', async t => {
  configureRequestSlots(1);
  const releases = [];
  t.after(() => { releases.forEach(release => release()); configureRequestSlots(Infinity); });
  const held = await acquireRequestSlot(); releases.push(held);
  const key = `neutral-capacity-${Date.now()}`;
  let admitted = false;
  const pending = acquireModelRequestSlot({ key }).then(release => { admitted = true; releases.push(release); return release; });
  await delay(30);
  sharedCooldown.defer(key, { retryAfterMs: 50 });
  held();
  await delay(60);
  assert.equal(admitted, false);
  assert.equal(liveRequestSlots(), 0, 'a newly cooled connection gives its queued slot back');
  const independent = await acquireModelRequestSlot({ key: `${key}-independent` }); independent();
  const controller = new AbortController();
  const cancelled = acquireModelRequestSlot({ key, signal: controller.signal });
  controller.abort(new Error('Neutral cancelled capacity wait.'));
  await assert.rejects(cancelled, /Neutral cancelled capacity wait/);
  assert.equal(liveRequestSlots(), 0);
  (await pending)();
  assert.equal(liveRequestSlots(), 0);
});

test('OpenAI-compatible local endpoint accepts an empty key, trailing slash and separate reasoning', async t => {
  let requestBody, authorization, pathname, requests = 0;
  const server = createServer(async (request, response) => {
    requests++;
    authorization = request.headers.authorization;
    pathname = request.url;
    let body = '';
    for await (const chunk of request) body += chunk;
    requestBody = JSON.parse(body);
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('x-request-id', 'neutral-json-request');
    response.end(JSON.stringify({
      id: 'local-model-fixture', object: 'chat.completion', created: 1, model: requestBody.model,
      choices: [{ index: 0, message: { role: 'assistant', reasoning_content: 'Neutral reasoning.', content: '```text\n[u1]\n开始游戏\n[完成]\n```' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 12, total_tokens: 20 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const checkpoints = [];
  const result = await sdkProvider({
    connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1/`, model: 'local-qwen-fixture', apiKey: '' },
    ...request, signal: AbortSignal.timeout(10_000),
    onRecords: records => checkpoints.push(...records),
  });
  assert.equal(pathname, '/v1/chat/completions');
  assert.equal(authorization, undefined);
  assert.equal(requestBody.model, 'local-qwen-fixture');
  assert.equal(requestBody.stream, true);
  // Bounded output: an unbounded request is what lets reasoning tokens dominate the bill.
  const declaredCeiling = requestBody.max_tokens ?? requestBody.max_completion_tokens;
  assert.ok(Number.isInteger(declaredCeiling) && declaredCeiling > 0,
    `translation requests declare a positive output ceiling, got ${JSON.stringify({ max_tokens: requestBody.max_tokens, max_completion_tokens: requestBody.max_completion_tokens })}`);
  // `reasoning`/`reasoning_effort` are provider-specific fields: injecting them blindly makes an
  // otherwise working compatible host answer 400, so a non-OpenRouter endpoint receives neither.
  assert.equal(requestBody.reasoning, undefined);
  assert.equal(requestBody.reasoning_effort, undefined);
  assert.equal(requests, 1, 'a JSON-only response must be reused without a second request');
  assert.deepEqual(requestBody.messages.map(message => message.role), ['system', 'user']);
  assert.deepEqual(result.records, [{ id: 'u1', translation: '开始游戏', notes: '' }]);
  assert.deepEqual(checkpoints, [], 'SDK returns one canonical result, never callback admission');
  assert.equal(result.requestId, 'neutral-json-request');
  assert.equal(result.transportRequests, 1);
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.inputTokens, 8);
});

async function localEndpoint(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const input = JSON.parse(body); requests.push(input);
    try { await respond(response, input, request); }
    catch (error) { if (!response.destroyed) response.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'neutral-stream-model' }, requests, server };
}

function rejectAnthropic(response, message, usage, status = 400) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message }, usage }));
}

function finishAnthropic(response, model, text = plainResponse(), stop_reason = 'end_turn') {
  response.writeHead(200, { 'content-type': 'application/json', 'request-id': 'anthropic-json-fixture' });
  response.end(JSON.stringify({ id: 'msg_json', type: 'message', role: 'assistant', model, stop_reason,
    content: [{ type: 'text', text }] }));
}

function writeAnthropicEvent(response, type, event = {}) {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`);
}

test('native disabled reasoning retries low through admission and records both cache counters in the ledger receipt', async t => {
  const requestsOnWire = [];
  const { connection, requests } = await localEndpoint(t, (response, body, incoming) => {
    requestsOnWire.push({ url: incoming.url, headers: incoming.headers });
    if (incoming.url.endsWith('/chat/completions')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: plainResponse() }, finish_reason: 'stop' }] }));
      return;
    }
    if (body.thinking?.type === 'disabled') {
      rejectAnthropic(response, '"thinking.type.disabled" is not supported for this model.');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'anthropic-sse-fixture' });
    const send = (type, event) => writeAnthropicEvent(response, type, event);
    send('message_start', { message: { id: 'msg_sse', model: body.model,
      usage: { input_tokens: 27, cache_creation_input_tokens: 19, cache_read_input_tokens: 41, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: plainResponse([['u1', '开始']]) } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
    send('message_stop', {});
    response.end();
  });
  const native = { ...connection, baseUrl: `${connection.baseUrl}/messages/`, protocol: 'anthropic', apiKey: 'synthetic-native-key', reasoning: 'disabled' };
  const reservations = [], terminalEvents = [];
  const result = await sdkProvider({ ...request, connection: native, textRequestBudget: normalizeTextRequestBudget({ maxActualSends: 2 }),
    reserveSend: intent => { reservations.push([intent.index, intent.compatibilityField]); return { ok: true }; },
    onTransport: event => { if (event.type === 'send-terminal') terminalEvents.push(event); } });
  assert.deepEqual(reservations, [[1, undefined], [2, 'reasoning']]);
  assert.deepEqual(requests.map(({ thinking, output_config }) => [thinking, output_config]),
    [[{ type: 'disabled' }, undefined], [{ type: 'adaptive' }, { effort: 'low' }]]);
  for (const { url, headers } of requestsOnWire) {
    assert.equal(url, '/v1/messages');
    assert.equal(headers['x-api-key'], 'synthetic-native-key');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.equal(headers.authorization, undefined);
  }
  assert.deepEqual(requests[0].system, [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }]);
  assert.equal(result.requestId, 'anthropic-sse-fixture');
  assert.equal(result.reasoningFallback, 'low');
  assert.deepEqual(result.records, [{ id: 'u1', translation: '开始', notes: '' }]);
  const terminal = terminalEvents.find(event => event.terminal === 'response');
  assert.equal(terminal.index, 2);
  const { promptTokens, completionTokens, totalTokens, cacheReadTokens, cacheWriteTokens } = mergeUsage(terminal.rawUsage, terminal.usage);
  assert.deepEqual({ promptTokens, completionTokens, totalTokens, cacheReadTokens, cacheWriteTokens },
    { promptTokens: 87, completionTokens: 5, totalTokens: 92, cacheReadTokens: 41, cacheWriteTokens: 19 });

  const reused = await sdkProvider({ ...request, connection: { ...native, baseUrl: connection.baseUrl } });
  assert.equal(reused.transportRequests, 1);
  assert.equal(requests.at(-1).thinking.type, 'adaptive');
  const compatible = { ...connection, protocol: 'openai-compatible', reasoning: 'disabled', reasoningProtocol: 'thinking-object' };
  assert.notEqual(modelCompatibilityKey(native), modelCompatibilityKey(compatible));
  await sdkProvider({ ...request, connection: compatible });
  assert.equal(requestsOnWire.at(-1).url, '/v1/chat/completions');
  assert.deepEqual(requests.at(-1).thinking, { type: 'disabled' });
});

for (const [maxOutputTokens, acceptsLegacy, expected] of [
  [4096, true, ['adaptive', 'enabled']], [4096, false, ['adaptive', 'enabled', undefined]], [1024, false, ['adaptive', undefined]],
]) test(`native enabled reasoning retries ${expected.slice(1).map(mode => mode ?? 'omit').join(' then ')} with a ${maxOutputTokens}-token fuse`, async t => {
  const { connection, requests } = await localEndpoint(t, (response, body) => {
    if (body.thinking?.type === 'adaptive') return rejectAnthropic(response, 'adaptive thinking is not supported on this model');
    if (body.thinking?.type === 'enabled' && !acceptsLegacy) return rejectAnthropic(response, 'Unsupported parameter: thinking.budget_tokens');
    finishAnthropic(response, body.model);
  });
  Object.assign(connection, { protocol: 'anthropic', reasoning: 'enabled', maxOutputTokens });
  const result = await sdkProvider({ ...request, connection });
  assert.deepEqual(requests.map(body => body.thinking?.type), expected);
  assert.deepEqual(requests[0].output_config, { effort: 'high' });
  assert.ok(requests.every(body => body.max_tokens === maxOutputTokens));
  if (maxOutputTokens === 4096) assert.deepEqual(requests[1].thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(result.reasoningFallback, acceptsLegacy ? 'legacy-enabled' : 'omit');
});

test('native reasoning recovery honors the hard send cap and retains rejected-send usage', async t => {
  const { connection, requests } = await localEndpoint(t, response => rejectAnthropic(response,
    'adaptive thinking is not supported on this model', { input_tokens: 6, cache_creation_input_tokens: 5, cache_read_input_tokens: 3, output_tokens: 0 }, 422));
  const budget = normalizeTextRequestBudget({ maxActualSends: 1, maxTokens: 6000 });
  Object.assign(connection, { protocol: 'anthropic', reasoning: 'enabled', verifiedBilling: { maxInputTokens: 1200, outputLimitField: 'max_tokens' } });
  const compatibleVerification = normalizeVerifiedBilling({ ...connection, protocol: 'openai-compatible' });
  assert.equal(normalizeVerifiedBilling({ ...connection, verifiedBilling: compatibleVerification }), undefined);
  await assert.rejects(sdkProvider({ ...request, textRequestBudget: budget,
    connection: { ...connection, verifiedBilling: { ...connection.verifiedBilling, outputLimitField: 'max_completion_tokens' } },
    reserveSend: () => assert.fail('an OpenAI-only field cannot verify the native bound'),
  }), { code: 'TEXT_REQUEST_BUDGET_STOP', stopReason: 'unbounded-output', transportRequests: 0 });
  const intents = [];
  let ledger = {};
  await assert.rejects(sdkProvider({ ...request, connection, textRequestBudget: budget,
    reserveSend: intent => {
      intents.push(intent);
      const reason = textSendStopReason([ledger], ledger, { ...intent, budget });
      if (!reason) ledger = mergeTextRequest(ledger, { ...intent, intent: true });
      return { ok: !reason, reason };
    },
    onTransport: event => {
      if (event.type === 'send-terminal') ledger = mergeTextRequest(ledger, { index: event.index, dispatched: true,
        sendTerminal: event.terminal, sendUsage: mergeUsage(event.rawUsage, event.usage) });
    },
  }), { code: 'TEXT_REQUEST_BUDGET_STOP', stopReason: 'text-send-limit', transportRequests: 1 });
  assert.equal(requests.length, 1);
  assert.deepEqual(intents, [{ index: 1, reservation: { tokens: 5296 } },
    { index: 2, reservation: { tokens: 5296 }, compatibilityField: 'reasoning' }]);
  assert.equal(ledger.sends[1].usage.totalTokens, 14);
  assert.equal(ledger.sends[1].usage.cacheWriteTokens, 5);
  assert.equal(ledger.sends[1].usage.cacheReadTokens, 3);
});

test('native refusal is recognized even when the visible content parses as a response', async t => {
  const { connection, requests } = await localEndpoint(t, (response, body) => finishAnthropic(response, body.model, '{"records":[]}', 'refusal'));
  await assert.rejects(sdkProvider({ ...request, wire: undefined, connection: { ...connection, protocol: 'anthropic' } }),
    { code: 'MODEL_REFUSAL', category: 'model_refusal', transportRequests: 1 });
  assert.equal(requests.length, 1);
});

test('an interrupted native stream preserves reported cache usage while leaving the send unsettled', async t => {
  const { connection } = await localEndpoint(t, (response, body) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    writeAnthropicEvent(response, 'message_start', { message: { id: 'msg_interrupted', model: body.model,
      usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 1 } } });
    response.end();
  });
  const events = [];
  await assert.rejects(sdkProvider({ ...request, connection: { ...connection, protocol: 'anthropic' },
    reserveSend: () => ({ ok: true }), onTransport: event => events.push(event) }), error => {
    assert.equal(error.code, 'ECONNRESET');
    assert.equal(error.rawUsage.prompt_tokens, 12);
    assert.equal(error.rawUsage.cache_creation_input_tokens, 3);
    assert.equal(error.rawUsage.cache_read_input_tokens, 7);
    return true;
  });
  assert.ok(events.some(event => event.type === 'send' && event.dispatched));
  assert.ok(events.every(event => event.type !== 'send-terminal'));
});

for (const streaming of [false, true]) test(`native ${streaming ? 'SSE' : 'HTTP'} overload activates the shared cooldown`, async t => {
  const { connection } = await localEndpoint(t, (response, body) => {
    const error = { type: 'overloaded_error', message: 'Fixture overloaded' };
    if (!streaming) {
      response.writeHead(529, { 'content-type': 'application/json', 'retry-after': '3' }).end(JSON.stringify({ error }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'retry-after': '3' });
    writeAnthropicEvent(response, 'message_start', { message: { id: 'msg_overloaded', model: body.model } });
    writeAnthropicEvent(response, 'error', { error });
    response.end();
  });
  await assert.rejects(sdkProvider({ ...request, connection: { ...connection, protocol: 'anthropic' } }), { statusCode: 529, transportRequests: 1 });
  assert.ok(sharedCooldown.remaining(modelConnectionKey(connection)) > 0);
});

function fixtureProxyEnvironment(t, overrides = {}) {
  const entries = () => Object.entries(process.env).filter(([key]) => /^(?:https?_proxy|all_proxy|no_proxy)$/i.test(key));
  const original = entries();
  const clear = () => { for (const [key] of entries()) delete process.env[key]; };
  clear();
  Object.assign(process.env, overrides);
  t.after(() => { clear(); Object.assign(process.env, Object.fromEntries(original)); });
}

test('draining an unsent request never buys a call or leaks an acquired model slot', async t => {
  const { connection, requests } = await localEndpoint(t, response => response.end());
  const queue = new AbortController();
  await assert.rejects(sdkProvider({ connection, ...request, signal: AbortSignal.timeout(3000), queueSignal: queue.signal,
    onTransport: event => { if (event.type === 'send') queue.abort(new Error('Stop unpaid admission')); },
  }), error => { assert.equal(error.transportRequests, 0); return /Stop unpaid admission/.test(error.message); });
  assert.equal(requests.length, 0);
  assert.equal(liveRequestSlots(), 0);
});

test('draining admission does not cancel an HTTP response that is already in flight', async t => {
  let received, release;
  const entered = new Promise(resolve => { received = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const { connection, requests } = await localEndpoint(t, async response => {
    received(); await hold;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ id: 'drain-http', object: 'chat.completion', created: 1, model: connection.model,
      choices: [{ index: 0, message: { role: 'assistant', content: plainResponse([['u1', '开始游戏']]) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  t.after(() => release());
  const queue = new AbortController(), user = new AbortController();
  const pending = sdkProvider({ connection, ...request, signal: user.signal, queueSignal: queue.signal });
  await entered;
  queue.abort(new Error('Stop new work, retain this response')); release();
  const result = await pending;
  assert.equal(user.signal.aborted, false);
  assert.equal(requests.length, 1);
  assert.deepEqual(result.records, [{ id: 'u1', translation: '开始游戏', notes: '' }]);
  assert.equal(liveRequestSlots(), 0);
});

test('an admission cancelled behind a full model slot never reaches HTTP', async t => {
  configureRequestSlots(1);
  const held = await acquireRequestSlot();
  t.after(() => { held(); configureRequestSlots(Infinity); });
  const { connection, requests } = await localEndpoint(t, response => response.end());
  const queue = new AbortController();
  const pending = sdkProvider({ connection, ...request, signal: AbortSignal.timeout(3000), queueSignal: queue.signal });
  await delay(30); queue.abort(new Error('Stop queued admission'));
  await assert.rejects(pending, error => error === queue.signal.reason || error.cause === queue.signal.reason);
  assert.equal(requests.length, 0);
  assert.equal(liveRequestSlots(), 1);
  held(); assert.equal(liveRequestSlots(), 0);
});

test('terminal text checkpoints retain optional term choices from the same paid response', async t => {
  const termWire = createTextWire({ task: 'translation', units: [{ id: 'name-canonical', source: 'Alice enters the Guild.' }], referenceOnly: [], glossary: [] });
  const { connection, requests } = await localEndpoint(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const parts = ['[u1]\n爱丽丝走进公会。\n[完成]\n', '[附加信息]\n' + JSON.stringify({
      terms: [['u1', 'Alice', '爱丽丝'], ['u1', 'Guild', '公会'], ['unknown', 'Alice', '爱丽丝']] })];
    for (const content of parts) response.write(`data: ${JSON.stringify({ id: 'neutral-terms', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ id: 'neutral-terms', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const checkpoints = [];
  const result = await sdkProvider({ connection, system: 'Neutral first translation.', prompt: termWire.prompt, wire: termWire,
    onRecords: records => checkpoints.push(...records) });
  assert.equal(requests.length, 1, 'optional sidecars never need an additional model call');
  assert.deepEqual(checkpoints, []);
  assert.deepEqual(result.records, [{ id: 'name-canonical', translation: '爱丽丝走进公会。', notes: '', termChoices: [{ source: 'Alice', translation: '爱丽丝' }, { source: 'Guild', translation: '公会' }] }]);
  assert.equal(result.termWarnings[0].code, 'UNKNOWN_TERM_TARGET');
});

function startStream(response) {
  response.setHeader('content-type', 'text/event-stream');
  response.setHeader('x-request-id', 'neutral-stream-request');
}

function sendChunk(response, delta = {}, finishReason = null) {
  response.write(`data: ${JSON.stringify({ id: 'neutral-completion', object: 'chat.completion.chunk', created: 1, model: 'neutral-stream-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
}

function finishStream(response, reason = 'stop') {
  sendChunk(response, {}, reason);
  response.end('data: [DONE]\n\n');
}

test('an actual temporary 402 response defers the next request outside the first-answer timeout without retrying the rejected request', async t => {
  let attempts = 0;
  const { connection, requests } = await localEndpoint(t, async response => {
    response.setHeader('content-type', 'application/json');
    if (++attempts === 1) {
      response.statusCode = 402;
      response.end(JSON.stringify({ error: { code: 402, message: 'In-flight reservation limit.',
        metadata: { reason: 'in_flight_budget_exhausted', headers: { 'Retry-After': '0.01' } } } }));
    } else response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: plainResponse() }, finish_reason: 'stop' }] }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => error.code === 'PROVIDER_CAPACITY'
    && error.statusCode === 402 && error.retryAfterMs === 10 && error.category === 'provider_capacity');
  assert.equal(requests.length, 1, 'the provider never adds a hidden retry loop');
  const started = Date.now();
  const result = await sdkProvider({ connection, ...request, timeout: { firstChunkMs: 100, chunkMs: 100, totalMs: 1000 } });
  assert.ok(Date.now() - started >= 350, 'the existing 500ms minimum cooldown actually exceeded the 100ms response deadline');
  assert.deepEqual(result.records, []);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_tokens, requests[1].max_tokens, 'capacity recovery does not cut output ability');
});

test('ordinary credit exhaustion remains an unretried HTTP failure rather than temporary provider capacity', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    response.writeHead(402, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 402, message: 'Insufficient credits.' } }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => error.statusCode === 402 && error.code !== 'PROVIDER_CAPACITY');
  assert.equal(requests.length, 1);
});

test('JSON-only servers without an optional finish reason remain compatible without repeated requests', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: plainResponse() } }] }));
  });
  const result = await sdkProvider({ connection, ...request });
  assert.deepEqual(result.records, []); assert.equal(result.finishReason, 'other'); assert.equal(requests.length, 1);
});

test('without a user override thinking stays the model default on every host', async t => {
  const bodies = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const input = JSON.parse(body); bodies.push(input);
    response.setHeader('content-type', 'application/json');
    response.setHeader('x-request-id', 'neutral-thinking-default');
    response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: plainResponse() }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const connection = { baseUrl: `http://127.0.0.1:${server.address().port}/openrouter/v1`, model: 'neutral-router-model' };
  const result = await sdkProvider({ connection, ...request });
  assert.deepEqual(result.records, []);
  // Cost optimizations must not silently suppress reasoning; the default still belongs to the model.
  assert.equal(bodies[0].reasoning, undefined, 'no reasoning opt-out is sent');
  assert.equal(bodies[0].reasoning_effort, undefined, 'no blind effort hint is sent either');
  assert.ok(Number.isInteger(bodies[0].max_tokens) && bodies[0].max_tokens > 0, 'the output ceiling fuse still rides along');
  assert.equal(bodies.length, 1, 'nothing is sent for a host to reject, so there is no degradation retry');
});

for (const [status, message] of [[400, 'stream is not supported; use stream=false'], [422, 'Unknown parameter: "stream"']]) {
  test(`an explicit ${status} stream rejection falls back once with the same connection`, async t => {
    const output = plainResponse([['u1', 'Complete']]);
    const { connection, requests } = await localEndpoint(t, async (response, input) => {
      response.setHeader('content-type', 'application/json');
      if (input.stream) { response.statusCode = status; response.end(JSON.stringify({ error: { message } })); return; }
      response.setHeader('x-request-id', 'neutral-nonstream-fallback');
      response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: output }, finish_reason: 'stop' }] }));
    });
    const checkpoints = [];
    const result = await sdkProvider({ connection, ...request, onRecords: records => checkpoints.push(...records) });
    assert.deepEqual(requests.map(input => input.stream), [true, false]);
    assert.equal(requests[0].model, requests[1].model);
    // The downgrade repeats the material only because the streaming attempt was rejected
    // before any output existed. Equal payloads are not a specification here: what matters is
    // that the retried material is the same request, and that nothing already produced is
    // charged or checkpointed twice.
    assert.deepEqual(requests[1].messages.map(message => message.role), requests[0].messages.map(message => message.role));
    const records = [{ id: 'u1', translation: 'Complete', notes: '' }];
    assert.deepEqual(checkpoints, []); assert.deepEqual(result.records, records);
    assert.equal(result.transportRequests, 2); assert.equal(result.requestId, 'neutral-nonstream-fallback');
  });
}

for (const [name, message, field] of [['output ceiling', 'Unsupported parameter: max_tokens', 'ceiling'], ['stream', 'stream is not supported', 'stream']]) {
  test(`one remaining text send prevents ${name} compatibility redispatch`, async t => {
    const { connection, requests } = await localEndpoint(t, response => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message }, usage: { prompt_tokens: 0, completion_tokens: 0 } }));
    });
    const intents = [], dispatched = [], events = [];
    await assert.rejects(sdkProvider({ connection, ...request, textRequestBudget: normalizeTextRequestBudget({ maxActualSends: 1 }),
      reserveSend: ({ index, reservation, compatibilityField }) => {
        intents.push([index, reservation, compatibilityField]); return index === 1 ? { ok: true } : { ok: false, reason: 'actual-sends' };
      },
      onDispatched: ({ index }) => dispatched.push(index), onTransport: event => events.push(event),
    }), error => {
      assert.equal(error.code, 'TEXT_REQUEST_BUDGET_STOP');
      assert.equal(error.stopReason, 'actual-sends');
      assert.equal(error.transportRequests, 1);
      assert.deepEqual(error.rawUsage, { prompt_tokens: 0, completion_tokens: 0 });
      return true;
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(intents, [[1, {}, undefined], [2, {}, field]]);
    assert.deepEqual(dispatched, [1]);
    assert.deepEqual(events.filter(event => event.type === 'send').map(event => [event.index, event.dispatched]), [[1, true]]);
  });
}

test('exhausted stream compatibility stops locally and preserves the preceding HTTP bill', async t => {
  const { connection, requests } = await localEndpoint(t, response => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'stream is not supported' }, usage: { prompt_tokens: 50, completion_tokens: 10 } }));
  });
  await assert.rejects(sdkProvider({ connection, ...request, textRequestBudget: normalizeTextRequestBudget({}, { auto: true }),
    reserveSend: ({ compatibilityField }) => compatibilityField ? { ok: false, reason: 'text-compatibility-limit' } : { ok: true },
  }), error => {
    assert.equal(error.code, 'TEXT_RECOVERY_STOP');
    assert.equal(error.category, 'text_recovery');
    assert.equal(error.stopReason, 'text-compatibility-limit');
    assert.equal(error.transportRequests, 1);
    assert.deepEqual(error.rawUsage, { prompt_tokens: 50, completion_tokens: 10 });
    return true;
  });
  assert.deepEqual(requests.map(body => body.stream), [true]);
});

test('a refused compatibility connection proves only its second send index was unwritten', async t => {
  const usage = { prompt_tokens: 50, completion_tokens: 10 };
  const { connection, requests, server } = await localEndpoint(t, response => {
    server.close();
    response.writeHead(400, { 'content-type': 'application/json', connection: 'close', 'x-request-id': 'remote-rejection' });
    response.end(JSON.stringify({ error: { message: 'stream is not supported' }, usage }));
  });
  const events = [], admitted = [];
  await assert.rejects(sdkProvider({ connection, ...request, localRequestId: 'local-compatibility',
    textRequestBudget: normalizeTextRequestBudget({ maxActualSends: 2 }), onTransport: event => events.push(event),
    reserveSend: ({ index }) => { admitted.push(index); return { ok: true }; },
  }), { code: 'TEXT_SEND_NOT_WRITTEN', category: 'transport', transportRequests: 2 });
  assert.deepEqual(requests.map(body => body.stream), [true]);
  assert.deepEqual(admitted, [1, 2]);
  assert.deepEqual(events.filter(event => event.type === 'send-not-written').map(event => [event.index, event.proof]),
    [[2, { requestId: 'local-compatibility', sendIndex: 2, stage: 'tcp', code: 'ECONNREFUSED' }]]);
  const terminals = events.filter(event => event.type === 'send-terminal');
  assert.ok(terminals.length > 0 && terminals.every(event => event.index === 1 && event.terminal === 'rejection'));
  assert.deepEqual(terminals.find(event => event.rawUsage)?.rawUsage, usage);
});

test('concurrent HTTPS requests through one proxy keep rejection proof on the TLS-failed request', { timeout: 15000 }, async t => {
  const fixture = await createNetworkFixture(t);
  fixtureProxyEnvironment(t, { HTTPS_PROXY: fixture.proxyUrl });
  const roots = getCACertificates('default');
  setDefaultCACertificates([...roots, await readFile(fixture.root, 'utf8')]);
  t.after(() => setDefaultCACertificates(roots));

  const sentEvents = [], failedEvents = [], controller = new AbortController();
  const posted = Promise.withResolvers(), releaseHeaders = Promise.withResolvers();
  const args = { ...request, textRequestBudget: normalizeTextRequestBudget({ maxActualSends: 1 }), reserveSend: () => ({ ok: true }) };
  const sent = sdkProvider({ ...args, connection: { baseUrl: `${fixture.proxyTargets.trusted}/sse`, model: 'fixture' },
    signal: controller.signal, localRequestId: 'local-proxied-post', async onTransport(event) {
      sentEvents.push(event);
      if (event.type === 'headers') { posted.resolve(); await releaseHeaders.promise; }
    },
  });
  void sent.catch(posted.reject);
  const aborted = assert.rejects(sent, { name: 'AbortError' });
  void aborted.catch(() => {});
  try {
    await assert.rejects(sdkProvider({ ...args, connection: { baseUrl: fixture.proxyTargets.wrong, model: 'fixture' },
      localRequestId: 'local-proxied-tls-failure', async onTransport(event) {
        failedEvents.push(event);
        if (event.type === 'send-intent') await posted.promise;
      },
    }), { code: 'TEXT_SEND_NOT_WRITTEN' });
  } finally {
    controller.abort();
    releaseHeaders.resolve();
  }
  await aborted;
  assert.deepEqual(fixture.requests.map(({ name, method }) => [name, method]), [['trusted', 'POST']]);
  assert.deepEqual(fixture.tunnels, [fixture.proxyTargets.trusted, fixture.proxyTargets.wrong].map(url => new URL(url).host));
  assert.equal(sentEvents.filter(event => event.type === 'send-not-written' || event.type === 'send-terminal').length, 0);
  assert.deepEqual(failedEvents.filter(event => event.type === 'send-not-written').map(event => [event.index, event.proof]),
    [[1, { requestId: 'local-proxied-tls-failure', sendIndex: 1, stage: 'tls', code: 'ERR_TLS_CERT_ALTNAME_INVALID' }]]);
  const replay = (id, events) => awaitingTextSendIndexes(textRequestFromArtifact({ id, events, request: { role: 'translation' } }, 'project'));
  assert.deepEqual(replay('local-proxied-post', sentEvents), [1]);
  assert.deepEqual(replay('local-proxied-tls-failure', failedEvents), []);
});

test('opaque transport cannot settle a send with a connection failure code', async t => {
  fixtureProxyEnvironment(t);
  const events = [], cause = Object.assign(new Error('failed before writing HTTP'), { code: 'ECONNREFUSED' });
  let calls = 0;
  setModelSystemFetch(() => { calls++; throw cause; });
  t.after(() => setModelSystemFetch(undefined));
  await assert.rejects(sdkProvider({ ...request, connection: { baseUrl: 'https://opaque-transport.invalid', model: 'fixture' },
    localRequestId: 'local-opaque', reserveSend: () => ({ ok: true }), onTransport: event => events.push(event),
  }), error => error.category === 'transport' && error.code !== 'TEXT_SEND_NOT_WRITTEN');
  assert.equal(calls, 1);
  assert.deepEqual(events.filter(event => event.type === 'send').map(event => event.index), [1]);
  assert.equal(events.some(event => event.type === 'send-not-written'), false);
});

test('continuing a saved run carries every zero and legacy hard cap across global budget changes', () => {
  const automatic = normalizeTextRequestBudget({}, { auto: true });
  assert.deepEqual(automatic, { autoVersion: 1 });
  const raised = normalizeTextRequestBudget({
    maxActualSends: 64, maxTokens: 10000, maxCost: 3, currency: 'USD', maxEvidenceContinuations: 48,
  }, { auto: true });
  const zero = { maxActualSends: 0, maxTokens: 0, maxCost: 0, currency: 'USD', maxEvidenceContinuations: 0 };
  const legacy = { maxActualSends: 32, maxTokens: 5000, maxCost: 2, currency: 'USD', maxEvidenceContinuations: 12 };
  for (const saved of [zero, legacy]) for (const configured of [automatic, raised]) {
    assert.deepEqual(runTextRequestBudget(configured, saved), saved);
  }
  const stricter = { ...legacy, maxActualSends: 31, maxTokens: 2000, maxCost: 1, maxEvidenceContinuations: 5 };
  assert.deepEqual(runTextRequestBudget(stricter, legacy), stricter);
  assert.deepEqual(runTextRequestBudget(raised, zero, { allowIncrease: true }), zero);
  assert.deepEqual(runTextRequestBudget(raised, zero, { allowIncrease: ['maxActualSends'] }), { ...zero, maxActualSends: 64 });
  assert.deepEqual(runTextRequestBudget(automatic, legacy, { allowIncrease: ['maxActualSends', 'maxCost'] }), legacy);
  assert.deepEqual(runTextRequestBudget(automatic, legacy, { allowClear: ['maxActualSends', 'maxCost'] }), {
    autoVersion: automatic.autoVersion, maxTokens: 5000, maxEvidenceContinuations: 12,
  });
  assert.deepEqual(runTextRequestBudget(automatic, legacy, { allowClear: ['maxActualSends', 'maxEvidenceContinuations', 'maxTokens', 'maxCost'] }), automatic);
  assert.deepEqual(runTextRequestBudget(raised, { ...automatic, maxTokens: 500, maxEvidenceContinuations: 24 }), {
    ...raised, autoVersion: automatic.autoVersion, maxTokens: 500, maxEvidenceContinuations: 24,
  });
});

test('an invalid saved hard limit or conflicting currency stops budget inheritance', () => {
  const configured = normalizeTextRequestBudget({ maxCost: 2, currency: 'USD' }, { auto: true });
  for (const invalid of [{ autoVersion: 2 }, { maxActualSends: '32' }, { maxTokens: -1 },
    { maxEvidenceContinuations: 1.5 }, { maxCost: 0 }, { maxCost: -1, currency: 'USD' }]) {
    assert.throws(() => runTextRequestBudget(configured, invalid));
  }
  assert.throws(() => runTextRequestBudget(configured, { maxCost: 0, currency: 'EUR' }, { allowIncrease: ['maxCost'] }),
    { code: 'TEXT_REQUEST_BUDGET_STOP', stopReason: 'text-cost-currency-conflict' });
  assert.equal(runTextRequestBudget(configured, { maxCost: 0, currency: ' usd ' }).maxCost, 0);
});

test('hard text cost reserves full verified input and capped output in the same currency', async t => {
  const { connection, requests } = await localEndpoint(t, response => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: plainResponse() }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12, cost: 0.0001, cost_currency: 'USD' } }));
  });
  Object.assign(connection, { maxOutputTokens: 600, verifiedBilling: { maxInputTokens: 1200,
    outputLimitField: 'max_completion_tokens', currency: 'usd', inputPerMillion: 3, outputPerMillion: 10 } });
  const budget = normalizeTextRequestBudget({ maxCost: 0.01, currency: 'USD' });
  assert.deepEqual(budget, { maxCost: 0.01, currency: 'USD' });
  const transport = [], before = usageEntries({ role: 'translation' }).length;
  const result = await sdkProvider({ connection, ...request, role: 'translation', textRequestBudget: budget, onTransport: event => transport.push(event),
    reserveSend: intent => {
      assert.deepEqual(intent, { index: 1, reservation: { tokens: 1800, cost: 0.0096, currency: 'USD' } });
      return { ok: true };
    } });
  assert.equal(result.transportRequests, 1);
  assert.equal(result.costCurrency, 'USD');
  assert.equal(usageEntries({ role: 'translation' }).length, before);
  assert.equal(requests[0].max_completion_tokens, 600);
  assert.equal(requests[0].max_tokens, undefined);
  assert.equal(transport.find(event => event.type === 'parsed').rawUsage.total_tokens, 12);
  assert.equal(transport.find(event => event.type === 'parsed').costCurrency, 'USD');
  assert.equal(transport.find(event => event.type === 'parsed').transportRequests, 1);
});

test('hard cost stops before sending with missing or mismatched provider guarantees', async t => {
  const { connection, requests } = await localEndpoint(t, response => response.end());
  const verifiedBilling = normalizeVerifiedBilling({ ...connection, verifiedBilling: { maxInputTokens: 1200,
    outputLimitField: 'max_tokens', currency: 'USD', inputPerMillion: 0, outputPerMillion: 1 } });
  const cases = [
    [connection, 'unverified-input-bound'],
    [{ ...connection, model: 'another-model', verifiedBilling }, 'unverified-input-bound'],
    [{ ...connection, verifiedBilling: { ...verifiedBilling, outputLimitField: undefined } }, 'unbounded-output'],
    [{ ...connection, verifiedBilling: { ...verifiedBilling, outputPerMillion: undefined } }, 'unverified-pricing'],
    [{ ...connection, verifiedBilling: { ...verifiedBilling, currency: 'CNY' } }, 'unverified-pricing'],
  ];
  for (const [configured, reason] of cases) await assert.rejects(sdkProvider({ connection: configured, ...request,
    textRequestBudget: normalizeTextRequestBudget({ maxCost: 1, currency: 'USD' }), reserveSend: () => assert.fail('invalid guarantees cannot reserve'),
  }), error => error.code === 'TEXT_REQUEST_BUDGET_STOP' && error.stopReason === reason && error.transportRequests === 0);
  assert.equal(requests.length, 0);
});

test('hard budget preserves the output limit across a streaming fallback and stops on its rejection', async t => {
  const { connection, requests } = await localEndpoint(t, (response, input) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: input.stream ? 'stream is not supported' : 'Unsupported parameter: max_tokens' } }));
  });
  connection.verifiedBilling = { maxInputTokens: 10000, outputLimitField: 'max_tokens' };
  const intents = [];
  await assert.rejects(sdkProvider({ connection, ...request, textRequestBudget: normalizeTextRequestBudget({ maxTokens: 30000 }),
    reserveSend: intent => { intents.push(intent); return { ok: true }; },
  }), error => error.code === 'TEXT_REQUEST_BUDGET_STOP' && error.stopReason === 'unbounded-output' && error.transportRequests === 2);
  assert.deepEqual(requests.map(body => [body.stream, body.max_tokens]), [[true, 4096], [false, 4096]]);
  assert.deepEqual(intents, [{ index: 1, reservation: { tokens: 14096 } },
    { index: 2, reservation: { tokens: 14096 }, compatibilityField: 'stream' }]);
});

test('a ledgered request prepares its journal before reserving and never dispatches after the preparation fails', async t => {
  const { connection, requests } = await localEndpoint(t, response => response.end());
  const disk = Object.assign(new Error('Disk is full'), { code: 'ENOSPC' });
  await assert.rejects(sdkProvider({ connection, ...request, textRequestBudget: normalizeTextRequestBudget(),
    reserveSend: () => assert.fail('the write failure precedes admission'),
    onTransport: event => { if (event.type === 'send-intent') throw disk; },
  }), error => error.code === 'ENOSPC' && error.transportRequests === 0);
  assert.equal(requests.length, 0);
});

test('aborting a ledgered send at admission records explicit pre-dispatch evidence', async t => {
  const { connection, requests } = await localEndpoint(t, response => response.end());
  const user = new AbortController(), events = [];
  await assert.rejects(sdkProvider({ connection, ...request, signal: user.signal, onTransport: event => events.push(event),
    reserveSend: () => { user.abort(); return { ok: true }; },
  }), error => error.category === 'cancelled' && error.transportRequests === 0);
  assert.equal(requests.length, 0);
  assert.deepEqual(events.filter(event => event.type === 'send-cancelled-before-dispatch').map(event => event.index), [1]);
  assert.equal(events.some(event => event.type === 'send' || event.type === 'send-terminal'), false);
});

test('aborting a ledgered POST after rejection headers records no terminal receipt', async t => {
  const { connection, requests } = await localEndpoint(t, response => {
    response.writeHead(400, { 'content-type': 'application/json' }).flushHeaders();
    response.write('{"error":');
  });
  const user = new AbortController(), events = [];
  await assert.rejects(sdkProvider({ connection, ...request, signal: user.signal, reserveSend: () => ({ ok: true }),
    onTransport: event => { events.push(event); if (event.type === 'headers') user.abort(); },
  }), error => error.category === 'cancelled' && error.transportRequests === 1);
  assert.equal(requests.length, 1);
  assert.equal(events.some(event => event.type === 'send' && event.dispatched), true);
  assert.equal(events.some(event => event.type === 'headers' && event.statusCode === 400), true);
  assert.equal(events.some(event => event.type === 'send-terminal' || event.type === 'send-cancelled-before-dispatch'), false);
});

test('ledgered fetch does not follow a redirect to a second unreserved endpoint', async t => {
  const { connection, requests } = await localEndpoint(t, response => {
    response.writeHead(307, { location: '/other/completions' }); response.end();
  });
  const admitted = [];
  await assert.rejects(sdkProvider({ connection, ...request, textRequestBudget: normalizeTextRequestBudget(),
    reserveSend: ({ index }) => { admitted.push(index); return { ok: true }; },
  }), error => error.statusCode === 307 && error.transportRequests === 1);
  assert.deepEqual(admitted, [1]);
  assert.equal(requests.length, 1);
});

test('an unrelated HTTP 400 error mentioning stream is not retried as non-streaming', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Unsupported model name; stream=true is valid.' } }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => {
    assert.equal(error.statusCode, 400); assert.equal(error.transportRequests, 1); return true;
  });
  assert.equal(requests.length, 1);
});

test('a 200 JSON error is not sent again even when its message mentions unsupported streaming', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ error: { message: 'stream is not supported' } }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => {
    assert.equal(error.transportRequests, 1); return true;
  });
  assert.equal(requests.length, 1);
});

for (const headers of [false, true]) {
  test(`first meaningful output timeout covers a stalled ${headers ? 'JSON response body' : 'HTTP response header'}`, async t => {
    const { connection, requests } = await localEndpoint(t, async response => {
      if (headers) { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"choices":['); }
    });
    await assert.rejects(sdkProvider({ connection, ...request, timeout: { firstChunkMs: 120, chunkMs: 120, totalMs: 2000 } }), error => {
      assert.equal(error.code, 'ETIMEDOUT'); assert.match(error.message, /First chunk timeout of 120ms/);
      assert.equal(error.transportRequests, 1); return true;
    });
    assert.equal(requests.length, 1);
  });
}

test('the non-streaming fallback shares the original total timeout rather than starting another deadline', async t => {
  const { connection, requests } = await localEndpoint(t, async (response, input) => {
    if (input.stream) {
      await delay(70); response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'stream is not supported' } })); return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"choices":[');
  });
  await assert.rejects(sdkProvider({ connection, ...request, timeout: { firstChunkMs: 2000, chunkMs: 2000, totalMs: 160 } }), error => {
    assert.equal(error.code, 'ETIMEDOUT'); assert.equal(error.transportRequests, 2);
    assert.doesNotMatch(error.message, /First chunk/); return true;
  });
  assert.deepEqual(requests.map(input => input.stream), [true, false]);
});

test('complete records are checkpointed once after terminal diagnosis across literal quotes and multiline text', async t => {
  const records = [
    { id: 'u1', translation: 'Quoted "{braces}" and \\ slash\nnext line 完整中文', notes: '' },
    { id: 'u2', translation: 'Second record', notes: '' },
  ];
  let finished = false;
  const { connection } = await localEndpoint(t, async response => {
    startStream(response);
    sendChunk(response, { content: '```text\n[u1]\n' });
    const first = `${records[0].translation}\n[u2]\n`;
    for (let index = 0; index < first.length; index += 3) sendChunk(response, { content: first.slice(index, index + 3) });
    await delay(20);
    sendChunk(response, { content: `${records[1].translation}\n[完成]\n\`\`\`` });
    finished = true; finishStream(response);
  });
  const checkpoints = [];
  const result = await sdkProvider({ connection, ...request, signal: AbortSignal.timeout(2000), onRecords: batch => {
    assert.equal(finished, true);
    checkpoints.push(batch);
  } });
  assert.equal(finished, true);
  assert.deepEqual(checkpoints, []);
  assert.deepEqual(result.records, records);
  assert.equal(result.requestId, 'neutral-stream-request');
});

test('a truncated SSE response throws after retaining only its completed records', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    startStream(response);
    sendChunk(response, { content: '[u1]\nComplete\n[u2]\n' });
    sendChunk(response, { content: 'unfinished' });
    response.end();
  });
  const checkpoints = [];
  await assert.rejects(sdkProvider({ connection, ...request, onRecords: records => checkpoints.push(...records) }), error => {
    assert.match(error.message, /without a finish reason/);
    assert.equal(error.code, 'ECONNRESET'); assert.equal(error.category, 'transport');
    assert.equal(error.requestId, 'neutral-stream-request');
    checkpoints.push(...error.completedRecords); return true;
  });
  assert.deepEqual(checkpoints, [{ id: 'u1', translation: 'Complete', notes: '' }]);
  assert.equal(requests.length, 1);
});

test('an interrupted plain response preserves closed records but never emits a partial translation', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response);
    sendChunk(response, { content: '[u1]\nComplete\n[u2]\nhalf' });
    finishStream(response, 'length');
  });
  const checkpoints = [];
  await assert.rejects(sdkProvider({ connection, ...request, onRecords: records => checkpoints.push(...records) }), error => {
    assert.equal(error.code, 'MODEL_OUTPUT_TRUNCATED'); checkpoints.push(...error.completedRecords); return true;
  });
  assert.deepEqual(checkpoints, [{ id: 'u1', translation: 'Complete', notes: '' }]);
});

test('reasoning activity resets idle timeout without entering the returned records', async t => {
  const output = plainResponse([['u1', 'Complete']]);
  const { connection } = await localEndpoint(t, async response => {
    startStream(response);
    for (let index = 0; index < 8; index++) { sendChunk(response, { reasoning_content: 'neutral thinking ' }); await delay(30); }
    sendChunk(response, { content: output }); finishStream(response);
  });
  const progress = [];
  const result = await sdkProvider({ connection, ...request, timeout: { firstChunkMs: 1000, chunkMs: 150, totalMs: 2000 }, onProgress: event => progress.push(event) });
  assert.deepEqual(result.records, [{ id: 'u1', translation: 'Complete', notes: '' }]);
  assert.equal(progress.at(-1).receivedCharacters, progress.at(-1).textCharacters + progress.at(-1).reasoningCharacters);
  assert.ok(progress.at(-1).reasoningCharacters > 0);
  assert.ok(progress.at(-1).textCharacters > 0);
});

test('SSE heartbeats do not postpone the first meaningful chunk timeout', async t => {
  const { connection, requests } = await localEndpoint(t, async response => {
    startStream(response); response.write(': heartbeat\n\n');
    const timer = setInterval(() => { if (!response.destroyed) response.write(': heartbeat\n\n'); }, 15);
    t.after(() => clearInterval(timer)); response.once('close', () => clearInterval(timer));
  });
  await assert.rejects(sdkProvider({ connection, ...request, timeout: { firstChunkMs: 100, chunkMs: 100, totalMs: 1000 } }), error => {
    assert.equal(error.code, 'ETIMEDOUT'); assert.match(error.message, /First chunk/); return true;
  });
  assert.equal(requests.length, 1);
});

// Retry policy: a 5xx, a 429 and a stalled stream are retried by the service.mjs attempts loop,
// never here. Retrying an idle timeout or a truncation would pay twice for tokens the failed
// attempt already generated, and two layers of retries multiply one logical failure into six.
test('idle timeout retains the completed candidate and reports a timeout', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response);
    sendChunk(response, { content: '[u1]\nComplete\n[u2]\n' });
  });
  const checkpoints = [];
  await assert.rejects(sdkProvider({ connection, ...request, timeout: { firstChunkMs: 1000, chunkMs: 100, totalMs: 2000 }, onRecords: records => checkpoints.push(...records) }), error => {
    assert.equal(error.code, 'ETIMEDOUT'); assert.match(error.message, /Chunk timeout/);
    checkpoints.push(...error.completedRecords); return true;
  });
  assert.ok(checkpoints.some(record => record.id === 'u1'), 'the completed candidate survives the failed attempt');
});

test('the total timeout still caps a response that keeps generating', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { reasoning_content: 'neutral thinking ' });
    const timer = setInterval(() => { if (!response.destroyed) sendChunk(response, { reasoning_content: 'more neutral thinking ' }); }, 20);
    t.after(() => clearInterval(timer)); response.once('close', () => clearInterval(timer));
  });
  await assert.rejects(sdkProvider({ connection, ...request, timeout: { firstChunkMs: 1000, chunkMs: 1000, totalMs: 150 } }), { code: 'ETIMEDOUT' });
});

test('user cancellation retains completed candidates and the original cancellation reason', async t => {
  const controller = new AbortController(), canceled = new Error('neutral user pause');
  const { connection, requests } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: '[u1]\nComplete\n[u2]\n' });
  });
  const checkpoints = [];
  await assert.rejects(sdkProvider({ connection, ...request, signal: controller.signal,
    onProgress: event => { if (event.textCharacters) controller.abort(canceled); },
    onRecords: records => checkpoints.push(...records) }), error => {
    assert.equal(error, canceled); checkpoints.push(...error.completedRecords); return true;
  });
  assert.deepEqual(checkpoints, [{ id: 'u1', translation: 'Complete', notes: '' }]);
  assert.equal(requests.length, 1);
});

test('duplicate short references are rejected before a second checkpoint can overwrite a result', async t => {
  const text = [['u1', 'First'], ['u1', 'Second']];
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: plainResponse(text) }); finishStream(response);
  });
  const checkpoints = [];
  await assert.rejects(sdkProvider({ connection, ...request, onRecords: batch => checkpoints.push(...batch) }), { code: 'INVALID_RESPONSE' });
  assert.ok(checkpoints.length <= 1); assert.ok(checkpoints.every(record => record.translation === 'First'));
});

test('HTTP failures preserve request identity, status and usage reported by the error body', async t => {
  const rawUsage = { prompt_tokens: 83, completion_tokens: 5, prompt_cache_hit_tokens: 22, total_cost: 0.02 };
  const before = usageEntries().length;
  const { connection } = await localEndpoint(t, async response => {
    response.writeHead(503, { 'content-type': 'application/json', 'x-request-id': 'neutral-failed-request' });
    response.end(JSON.stringify({ error: { message: 'neutral unavailable' }, usage: rawUsage }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => {
    assert.equal(error.statusCode, 503); assert.equal(error.requestId, 'neutral-failed-request');
    assert.deepEqual(error.rawUsage, rawUsage);
    return true;
  });
  const entries = usageEntries().slice(before);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, 'failed');
  assert.deepEqual(entries[0].usage, { promptTokens: 83, completionTokens: 5, reasoningTokens: null,
    totalTokens: 88, cacheReadTokens: 22, cacheWriteTokens: null, cost: 0.02 });
});

test('Retry-After supports seconds and HTTP dates with invalid and past values handled explicitly', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retryAfterMilliseconds('2', now), 2000);
  assert.equal(retryAfterMilliseconds('0.5', now), 500);
  assert.equal(retryAfterMilliseconds(new Date(now + 3000).toUTCString(), now), 3000);
  assert.equal(retryAfterMilliseconds(new Date(now - 3000).toUTCString(), now), 0);
  assert.equal(retryAfterMilliseconds('invalid', now), undefined);
  assert.equal(retryAfterMilliseconds('', now), undefined);
  assert.equal(retryAfterMilliseconds('-1', now), undefined);
  assert.equal(retryAfterMilliseconds('9'.repeat(400), now), undefined);
});

test('HTTP rate limits retain request identity, Retry-After and classification for the service layer', async t => {
  const { connection } = await localEndpoint(t, async response => {
    response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2', 'x-request-id': 'neutral-rate-limit' });
    response.end(JSON.stringify({ error: { message: 'temporary rate limit' } }));
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => {
    assert.equal(error.statusCode, 429); assert.equal(error.retryAfterMs, 2000); assert.equal(error.category, 'rate_limit');
    assert.equal(error.requestId, 'neutral-rate-limit'); return true;
  });
});

test('truncated terminal plain text preserves usage, finish reason and completed candidate IDs', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response);
    sendChunk(response, { content: '[u1]\nComplete\n[u2]\nunfinished' });
    response.write(`data: ${JSON.stringify({ id: 'neutral-truncated', choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 123, completion_tokens: 456, total_tokens: 579, prompt_tokens_details: { cached_tokens: 17 } } })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await assert.rejects(sdkProvider({ connection, ...request }), error => {
    assert.equal(error.code, 'MODEL_OUTPUT_TRUNCATED'); assert.equal(error.finishReason, 'length'); assert.equal(error.category, 'output_truncated');
    assert.equal(error.usage.inputTokens, 123); assert.equal(error.usage.outputTokens, 456);
    assert.equal(error.rawUsage.prompt_tokens_details.cached_tokens, 17);
    assert.deepEqual(error.completedIds, ['u1']); return true;
  });
});

test('differential review completion stays distinct from streamed translation checkpoints', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: '[完成]' }); finishStream(response);
  });
  const checkpointed = [];
  const result = await sdkProvider({ connection, ...reviewRequest, onRecords: records => checkpointed.push(...records) });
  assert.deepEqual(result.review, { protocol: REVIEW_PROTOCOL, reviewedIds: ['u1'], issues: [], edits: [] });
  assert.deepEqual(result.records, []); assert.deepEqual(checkpointed, []);
});

test('a differential request cannot checkpoint a legacy records envelope before review validation', async t => {
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: '{"records":[{"id":"u1","translation":"changed without review"}]}' }); finishStream(response);
  });
  const checkpointed = [];
  await assert.rejects(sdkProvider({ connection, ...reviewRequest, onRecords: records => checkpointed.push(...records) }), { code: 'INVALID_RESPONSE' });
  assert.deepEqual(checkpointed, []);
});

test('differential review can request indexed evidence before emitting its final completion', async t => {
  const lookup = { read: [{ text: 'Captain', reason: 'Resolve speaker identity' }], notes: 'u1: Captain is a rank, identity remains unknown.' };
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: `[附加信息]\n${JSON.stringify(lookup)}` }); finishStream(response);
  });
  const result = await sdkProvider({ connection, ...reviewRequest });
  assert.deepEqual(result.evidenceRequests, [{ query: { text: 'Captain' }, reason: 'Resolve speaker identity' }]);
  assert.deepEqual(result.records, []); assert.equal(result.readingNotes, lookup.notes);
});

test('ordinary responses retain optional scoped semantic decisions', async t => {
  const decisions = [{ entity: 'actor', sense: 'name', scope: { unitIds: ['u1'] }, evidenceIds: ['u1'] }];
  const { connection } = await localEndpoint(t, async response => {
    startStream(response); sendChunk(response, { content: plainResponse([['u1', '萝丝']], { decisions }) }); finishStream(response);
  });
  const result = await sdkProvider({ connection, ...request });
  assert.deepEqual(result.semanticDecisions.map(({ id, expectedRevision, ...decision }) => decision), decisions);
  assert.match(result.semanticDecisions[0].id, /^meaning-[a-f0-9]{24}$/); assert.equal(result.semanticDecisions[0].expectedRevision, 0);
  assert.equal(result.records.length, 1);
});

for (const [name, message, finish, expectedCode, expectedCategory] of [
  ['truncated reasoning', { reasoning_content: 'Neutral reasoning.', content: '' }, 'length', 'MODEL_OUTPUT_TRUNCATED', 'output_truncated'],
  ['reasoning without final', { reasoning_content: 'Neutral reasoning.', content: '' }, 'stop', 'MODEL_REASONING_ONLY', 'reasoning_only'],
  ['empty final', { content: '' }, 'stop', 'MODEL_EMPTY_RESPONSE', 'empty_response'],
  ['explicit refusal', { content: '', refusal: 'Cannot fulfil.' }, 'stop', 'MODEL_REFUSAL', 'model_refusal'],
  ['wrong records field', { content: '{"units":[{"id":"u1","translation":"Welcome"}]}' }, 'stop', 'INVALID_RESPONSE', 'response_structure'],
]) {
  test(`actual compatible response distinguishes ${name}`, async t => {
    const { connection, requests } = await localEndpoint(t, async response => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }] }));
    });
    await assert.rejects(sdkProvider({ connection, ...request }), error => {
      assert.equal(error.code, expectedCode); assert.equal(error.category, expectedCategory); assert.equal(error.transportRequests, 1); return true;
    });
    assert.equal(requests.length, 1);
  });
}
