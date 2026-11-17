import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sdkProvider, modelCompatibilityKey, taskPrompt, rejectsCeiling } from './provider.mjs';
import { packRequestBatches } from './request-batches.mjs';
import { textRequestLimits, estimateTextTokens, assertTextRequestCapacity, textRequestEstimate } from './text-capacity.mjs';

const unit = (id, source = 'Complete neutral sentence.') => ({ id, source, translation: source, kind: 'message', context: {}, tokens: [] });

const tailCapacityErrors = ['. ', '; ', '\n'].flatMap(separator => [
  `max_tokens is not allowed${separator}Must be a positive integer`,
  `max_tokens is not supported${separator}exceeds maximum 2048`,
]);
const capacityErrors = [
  'max_tokens is too large: 4096 exceeds maximum 2048',
  "Invalid value for 'max_tokens': must be less than 2048",
  'maximum context length is 8192; requested max_tokens 4096 plus input 6000',
  'max_completion_tokens out of range: maximum 2048',
  'unsupported value for max_tokens: 4096',
  'Unknown parameter: temperature; max_tokens exceeds maximum 2048',
  'Invalid parameter: max_tokens',
  'max_tokens is not supported with this value: 4096',
  'max_tokens is not allowed: must be a positive integer',
  'max_tokens is unsupported for this model with value 4096',
  ...tailCapacityErrors,
];
const fieldErrors = [
  'Unknown parameter: max_tokens', 'Unsupported parameter: max_tokens',
  'Unrecognized request argument supplied: max_tokens',
  'max_tokens is not supported for this model; use max_completion_tokens instead',
  "Unsupported parameter: 'max_completion_tokens'",
  'max_tokens is not supported for this model. Provided value: 4096',
  'Unsupported parameter: max_tokens. Provided value: 4096',
];
const apiError = message => JSON.stringify({ error: { message } });

test('W09 ceiling diagnosis requires a rejection of the field, not its value', () => {
  for (const message of capacityErrors) assert.equal(rejectsCeiling(apiError(message)), false, message);
  for (const message of fieldErrors) assert.equal(rejectsCeiling(apiError(message)), true, message);
  assert.equal(rejectsCeiling(JSON.stringify({ error: { message: fieldErrors[0], value: 4096 } })), true);
  assert.equal(rejectsCeiling(JSON.stringify({ error: { message: fieldErrors[3], value: 4096 } })), true);
});

for (const status of [400, 422]) for (const rejection of ['capacity', 'field', 'field-value', 'field-metadata',
  ...tailCapacityErrors.map((_, index) => `capacity-tail-${index}`)])
  test(`W09 core ${status} ${rejection} preserves the output capacity contract`, async t => {
    const isCapacity = rejection.startsWith('capacity');
    const bodies = [], message = rejection === 'capacity' ? capacityErrors[0]
      : isCapacity ? tailCapacityErrors[Number(rejection.slice('capacity-tail-'.length))]
      : rejection === 'field-value' ? fieldErrors.at(-1) : fieldErrors[0];
    const rawError = JSON.stringify({ error: { message, ...(rejection === 'field-metadata' ? { value: 4096 } : {}) } });
    const baseUrl = `http://w09-core-${status}-${rejection}.invalid/v1`;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const body = JSON.parse(options.body); bodies.push({ url: String(url), ...body });
      const content = bodies.length === 1 ? rawError : JSON.stringify({ choices: [{ index: 0,
        message: { role: 'assistant', content: '{"records":[]}' }, finish_reason: 'stop' }] });
      return new Response(content, { status: bodies.length === 1 ? status : 200,
        headers: { 'content-type': 'application/json' } });
    });
    const call = (model = 'same', url = baseUrl) => sdkProvider({
      connection: { baseUrl: url, model, contextWindow: 32768, maxOutputTokens: 1800 },
      system: 'Synthetic only.', prompt: 'Neutral fixture.' });
    if (isCapacity) {
      await assert.rejects(call(), error => {
        assert.equal(error.statusCode, status); assert.equal(error.responseBody, rawError); return true;
      });
      assert.equal(bodies.length, 1, 'No unbounded retry after a numeric rejection');
    } else {
      await call(); assert.equal(bodies.length, 2);
      assert.equal(bodies[1].max_tokens, undefined);
    }
    const next = bodies.length;
    await call(); await call('other'); await call('same', baseUrl.replace('/v1', '/other'));
    assert.equal(bodies.length, next + 3);
    assert.equal(bodies[0].max_tokens, 1800);
    assert.equal(bodies[next].max_tokens, isCapacity ? 1800 : undefined);
    assert.equal(bodies[next + 1].max_tokens, 1800, 'A different model keeps its ceiling');
    assert.equal(bodies[next + 2].max_tokens, 1800, 'A different endpoint keeps its ceiling');
  });

test('text capacity has explicit defaults and preserves selected configured capacity', () => {
  const defaults = textRequestLimits();
  assert.equal(defaults.contextWindow, 32768); assert.equal(defaults.maxOutputTokens, 4096);
  assert.equal(defaults.capacitySource.contextWindow, 'conservative-default');
  assert.equal(textRequestLimits({ contextWindow: 64000, maxOutputTokens: 12000 }).maxOutputTokens, 12000);
  assert.throws(() => textRequestLimits({ contextWindow: 2048, maxOutputTokens: 4096 }), { code: 'MODEL_CAPACITY_CONFIGURATION' });
  assert.ok(estimateTextTokens('Neutral sentence.') < estimateTextTokens('完整对白句子需要保持。'.repeat(10)));
});

test('capacity packs more short units and fewer long units while keeping logical groups whole', () => {
  const connection = { contextWindow: 32768, maxOutputTokens: 4096 };
  const short = Array.from({ length: 35 }, (_, index) => [unit(String(index))]);
  const batches = packRequestBatches(short, { connection, referenceSelector: () => [] });
  assert.ok(batches[0].length > 16); assert.deepEqual(batches.flat(), short.flat());
  const long = Array.from({ length: 4 }, (_, index) => [unit(String(index), '完整的中性对白。'.repeat(70))]);
  const smaller = packRequestBatches(long, { connection, referenceSelector: () => [] });
  assert.ok(smaller.length > 1); assert.deepEqual(smaller.flat(), long.flat());
  const linked = [unit('a', '完整句子。'.repeat(1000)), unit('b')];
  assert.throws(() => packRequestBatches([linked], { connection, referenceSelector: () => [] }), error => {
    assert.equal(error.code, 'TEXT_GROUP_CAPACITY_EXCEEDED'); assert.deepEqual(error.unitIds, ['a', 'b']); return true;
  });
});

test('actual text SDK respects configured output and isolates compatibility by endpoint and model', async t => {
  const bodies = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); bodies.push({ url: request.url, ...body });
    response.setHeader('content-type', 'application/json');
    if (body.model === 'no-ceiling' && body.max_tokens !== undefined) {
      response.statusCode = 400; response.end(JSON.stringify({ error: { message: 'Unknown parameter: max_tokens' } })); return;
    }
    response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"records":[]}' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const call = (model, url = baseUrl) => sdkProvider({ connection: { baseUrl: url, model, contextWindow: 32768, maxOutputTokens: 1800 }, system: 'Return JSON.', prompt: 'Neutral test.' });
  await call('no-ceiling'); await call('no-ceiling'); await call('supported'); await call('supported', baseUrl.replace('/v1', '/other'));
  assert.deepEqual(bodies.map(body => body.max_tokens), [1800, undefined, undefined, 1800, 1800]);
  assert.deepEqual(bodies.map(body => body.model), ['no-ceiling', 'no-ceiling', 'no-ceiling', 'supported', 'supported']);
  assert.equal(modelCompatibilityKey({ baseUrl, model: 'same' }), modelCompatibilityKey({ url: `${baseUrl}/chat/completions`, model: 'same' }));
});

test('final required evidence above capacity is preserved and rejected before any direct SDK fetch', async t => {
  const required = 'Complete neutral evidence. '.repeat(7000);
  const source = unit('target'), reference = unit('required-evidence', required);
  const connection = { baseUrl: 'http://localhost:1/v1', model: 'neutral-no-dispatch', contextWindow: 32768, maxOutputTokens: 4096 };
  const prepared = taskPrompt('translation', [source], 'zh-Hans', [reference], [], {
    evidenceResults: [{ query: { ids: [reference.id] }, returnedIds: [reference.id], total: 1, nextOffset: null }],
    maxCharacters: textRequestLimits(connection).maxCharacters,
  });
  assert.ok(prepared.prompt.includes(required), 'Mandatory evidence is never silently removed to fit a request');
  const check = error => {
    assert.equal(error.code, 'TEXT_REQUEST_CAPACITY_EXCEEDED'); assert.equal(error.fetchStarted, false);
    assert.equal(error.transportRequests, 0); assert.ok(error.estimatedInputTokens > connection.contextWindow); return true;
  };
  assert.throws(() => assertTextRequestCapacity({ connection, ...prepared }), check);
  let fetches = 0; t.mock.method(globalThis, 'fetch', () => { fetches++; throw new Error('No fetch permitted'); });
  await assert.rejects(sdkProvider({ connection, ...prepared }), check);
  assert.equal(fetches, 0);
});

test('service-style and final body projections use the same capacity assertion', () => {
  const connection = { contextWindow: 32768, maxOutputTokens: 4096 }, system = 'Neutral system.', prompt = 'Neutral complete paragraph.';
  const expected = assertTextRequestCapacity({ connection, system, prompt });
  assert.deepEqual(assertTextRequestCapacity({ connection, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }), expected);
  assert.throws(() => assertTextRequestCapacity({ connection, messages: [{ role: 'user', content: 'x'.repeat(180000) }] }), { code: 'TEXT_REQUEST_CAPACITY_EXCEEDED' });
});

const connection = { baseUrl: 'https://neutral.invalid/v1', model: 'neutral', contextWindow: 32768, maxOutputTokens: 4096 };

test('stable estimates use short plaintext frames and include complete existing review text', () => {
  const units = Array.from({ length: 24 }, (_, index) => unit(String(index)));
  const limits = textRequestLimits(connection), prompt = { system: '', prompt: '' };
  const estimate = textRequestEstimate(prompt, units, limits);
  const oldJsonEstimate = units.reduce((sum, value) => sum + Math.ceil(estimateTextTokens(value.source) * 1.5) + 48, 16);
  assert.ok(estimate.estimatedOutputTokens < oldJsonEstimate - units.length * 35);
  const existing = [{ ...units[0], translation: 'An existing complete paragraph. '.repeat(40) }];
  assert.ok(textRequestEstimate(prompt, existing, limits, { role: 'proofreading' }).estimatedOutputTokens
    > textRequestEstimate(prompt, existing, limits, { role: 'translation' }).estimatedOutputTokens);
  assert.equal(estimate.reasoningReserve, 1024);
});

test('differential review still reserves a complete revision for every target', () => {
  const units = [unit('sample', '完整的中性正文。'.repeat(30))];
  units[0].translation = 'An existing complete paragraph. '.repeat(40);
  const limits = textRequestLimits(connection);
  const full = textRequestEstimate({ system: '', prompt: '' }, units, limits, { role: 'proofreading' });
  const differential = textRequestEstimate({ system: '', prompt: '', responseProtocol: 'pinhao-review-1' }, units, limits, { role: 'proofreading' });
  assert.deepEqual(differential, full, 'A sparse reply protocol does not prove the next scene needs few corrections');
  assert.ok(full.estimatedOutputTokens >= Math.ceil(estimateTextTokens(units[0].translation) * 1.5));
  assert.ok(full.estimatedOutputTokens >= Math.ceil(estimateTextTokens(units[0].source) * 1.5));
});

test('stable capacity depends on current material and configured limits, not previous projects', () => {
  const units = [unit('sample', '完整的中性正文。'.repeat(30))], prompt = { system: 'Neutral rules.', prompt: 'Current scene.' };
  const limits = textRequestLimits(connection);
  for (const role of ['translation', 'proofreading']) {
    const before = textRequestEstimate(prompt, units, limits, { role });
    for (let index = 0; index < 20; index++) {
      const other = [unit(`other-project-${index}`, 'Other complete scene. '.repeat(index * 30 + 1))];
      const otherConnection = { ...connection, model: `model-${index}`, maxOutputTokens: index % 2 ? 1800 : 8192 };
      textRequestEstimate(prompt, other, textRequestLimits(otherConnection), { role });
      assert.deepEqual(textRequestEstimate(prompt, units, limits, { role }), before);
    }
  }
});

test('stable complete output estimates grow with source and current review text', () => {
  const limits = textRequestLimits(connection), prompt = { system: '', prompt: '' };
  const short = [unit('short', 'Neutral complete sentence.')];
  const longer = [unit('long', 'Neutral complete sentence. '.repeat(10))];
  for (const role of ['translation', 'proofreading']) {
    assert.ok(textRequestEstimate(prompt, longer, limits, { role }).estimatedOutputTokens
      > textRequestEstimate(prompt, short, limits, { role }).estimatedOutputTokens);
  }
  const revised = [{ ...short[0], translation: 'Existing complete paragraph. '.repeat(40) }];
  assert.ok(textRequestEstimate(prompt, revised, limits, { role: 'proofreading' }).estimatedOutputTokens
    > textRequestEstimate(prompt, short, limits, { role: 'proofreading' }).estimatedOutputTokens);
  assert.equal(textRequestEstimate(prompt, revised, limits, { role: 'translation' }).estimatedOutputTokens,
    textRequestEstimate(prompt, short, limits, { role: 'translation' }).estimatedOutputTokens);
});

test('true output overflow is still rejected independently of roomy input context', () => {
  const selected = { contextWindow: 65536, maxOutputTokens: 800 }, limits = textRequestLimits(selected);
  const units = [unit('full-paragraph', '完整的中性正文。'.repeat(60))];
  for (const role of ['translation', 'proofreading']) {
    const estimate = textRequestEstimate({ system: '', prompt: '' }, units, limits, { role });
    assert.ok(estimate.estimatedInputTokens + limits.maxOutputTokens < limits.contextWindow);
    assert.ok(estimate.estimatedOutputTokens + estimate.reasoningReserve > limits.maxOutputTokens);
    assert.equal(estimate.overLimit, true);
    assert.throws(() => packRequestBatches([units], { connection: selected, role, referenceSelector: () => [] }), error => {
      assert.equal(error.code, 'TEXT_GROUP_CAPACITY_EXCEEDED');
      assert.deepEqual(error.unitIds, ['full-paragraph']);
      assert.ok(error.reasons.includes('complete-output'));
      assert.ok(!error.reasons.includes('input-context'));
      return true;
    });
  }
});

test('stable estimates do not relax configured context, output or reasoning capacity', () => {
  const limits = textRequestLimits(connection), units = [unit('sample', '完整的中性正文。'.repeat(30))];
  const prompt = { system: '', prompt: 'Required evidence. '.repeat(15000), responseProtocol: 'pinhao-review-1' };
  const estimate = textRequestEstimate(prompt, units, limits, { role: 'proofreading' });
  assert.equal(estimate.overLimit, true);
  assert.equal(estimate.reasoningReserve, 1024);
  assert.deepEqual(textRequestLimits(connection), limits);
  assert.throws(() => assertTextRequestCapacity({ connection, ...prompt }), { code: 'TEXT_REQUEST_CAPACITY_EXCEEDED' });
});
