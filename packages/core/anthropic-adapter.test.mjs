import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptAnthropicResponse, buildAnthropicRequest } from './anthropic-adapter.mjs';
import { normalizeUsage, recordUsage, resetUsage, usageSummary } from './usage.mjs';

const tool = name => ({ type: 'function', function: { name, description: `Run ${name}`, parameters: { type: 'object' } } });
const call = (id, name, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
const event = (type, value = {}) => ({ type, ...value });
const start = (index, content_block) => event('content_block_start', { index, content_block });
const delta = (index, type, value) => event('content_block_delta', { index, delta: { type, ...value } });
const stop = index => event('content_block_stop', { index });
const stream = events => {
  const wire = new TextEncoder().encode(events.map(frame => `event: ${frame.type}\r\ndata: ${JSON.stringify(frame)}\r\n\r\n`).join(''));
  return new Response(new ReadableStream({ start(output) {
    for (let index = 0; index < wire.length; index += 7) output.enqueue(wire.slice(index, index + 7));
    output.close();
  } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'content-encoding': 'gzip', 'content-length': `${wire.length}`, 'cache-control': 'no-cache', 'request-id': 'native-id' } });
};
const dataFrames = text => text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
const expectedCacheUsage = { promptTokens: 4808, completionTokens: 27, reasoningTokens: null, totalTokens: 4835, cacheReadTokens: 3100, cacheWriteTokens: 1700, cost: null };

test('Claude request adds explicit cache breakpoints and places signed thinking and tool results first', () => {
  const signed = { type: 'thinking', thinking: '', signature: 'fixture-signature' };
  const redacted = { type: 'redacted_thinking', data: 'redacted-fixture' };
  const options = { baseUrl: 'https://relay.invalid/custom/v1/messages/?route=abc#ignored', apiKey: 'fixture-key',
    headers: { Authorization: 'Bearer SDK-key', 'x-api-key': 'SDK-key', 'content-length': '100', 'anthropic-beta': 'fixture' }, body: {
      model: 'claude-sonnet-4-6', max_completion_tokens: 1024, stream: true, stream_options: { include_usage: true },
      temperature: 0.3, top_p: 0.9, thinking: { type: 'enabled', budget_tokens: 1024 }, stop: 'end',
      messages: [
        { role: 'system', content: 'Stable first rule' }, { role: 'system', content: [{ type: 'text', text: 'Stable second rule' }] },
        { role: 'user', content: 'Check this' }, { role: 'user', content: 'and then that' },
        { role: 'assistant', content: 'I will check.' },
        { role: 'assistant', content: null, anthropic_thinking: [signed, redacted], tool_calls: [call('tool_1', 'inspect', '{"n":1}'), call('tool_2', 'verify')] },
        { role: 'user', content: 'Continue.' },
        { role: 'tool', tool_call_id: 'tool_1', content: '[1]' }, { role: 'tool', tool_call_id: 'tool_2', content: '[2]' },
      ], tools: [tool('inspect'), tool('verify')],
    } };
  const { url, headers, body } = buildAnthropicRequest(options);
  assert.equal(url.href, 'https://relay.invalid/custom/v1/messages?route=abc');
  assert.deepEqual(Object.fromEntries(headers), { 'x-api-key': 'fixture-key', 'anthropic-beta': 'fixture', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' });
  assert.deepEqual(body.system, [{ type: 'text', text: 'Stable first rule\n\nStable second rule', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(body.tools, [
    { name: 'inspect', description: 'Run inspect', input_schema: { type: 'object' } },
    { name: 'verify', description: 'Run verify', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
  ]);
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Check this' }, { type: 'text', text: 'and then that' }] },
    { role: 'assistant', content: [signed, redacted, { type: 'text', text: 'I will check.' },
      { type: 'tool_use', id: 'tool_1', name: 'inspect', input: { n: 1 } },
      { type: 'tool_use', id: 'tool_2', name: 'verify', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: '[1]' },
      { type: 'tool_result', tool_use_id: 'tool_2', content: '[2]' }, { type: 'text', text: 'Continue.' }] },
  ]);
  assert.equal(body.max_tokens, 1025);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stop_sequences, ['end']);
  for (const field of ['stream_options', 'max_completion_tokens', 'temperature', 'top_p']) assert.ok(!(field in body), field);
  const auto = buildAnthropicRequest({ baseUrl: options.baseUrl, body: { messages: [], max_tokens: 0 }, defaultMaxTokens: 1500 });
  assert.equal(auto.body.max_tokens, 1500);
  assert.ok(!('thinking' in auto.body || 'output_config' in auto.body));
  assert.equal(auto.headers.get('x-api-key'), null);
});

test('Claude SSE preserves UTF-8 chunks, cumulative cache usage and complete thinking blocks for multiple tools', async () => {
  const thinkingByToolCallId = new Map();
  const usage = { input_tokens: 8, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 3100 };
  const response = adaptAnthropicResponse(stream([
    event('message_start', { message: { id: 'message_1', model: 'claude-sonnet-4-6', usage } }), event('ping'),
    start(0, { type: 'thinking', thinking: '' }), delta(0, 'thinking_delta', { thinking: '检查。' }),
    delta(0, 'signature_delta', { signature: 'signed-fixture' }), stop(0),
    start(1, { type: 'redacted_thinking', data: 'opaque-fixture' }), stop(1),
    start(2, { type: 'text', text: '' }), delta(2, 'text_delta', { text: '先读文件。' }), stop(2),
    start(3, { type: 'tool_use', id: 'tool_1', name: 'inspect', input: {} }),
    delta(3, 'input_json_delta', { partial_json: '{"name":' }), delta(3, 'input_json_delta', { partial_json: '"样本"}' }), stop(3),
    start(4, { type: 'tool_use', id: 'tool_2', name: 'verify', input: {} }), stop(4),
    event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20, cache_creation_input_tokens: 1700 } }),
    event('message_delta', { usage: { output_tokens: 27 } }), event('message_stop'),
  ]), { thinkingByToolCallId });
  const raw = await response.text(), chunks = dataFrames(raw), choices = chunks.map(chunk => chunk.choices[0]);
  assert.ok(raw.includes(': ping\n\n'));
  assert.ok(raw.endsWith('data: [DONE]\n\n'));
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.equal(response.headers.get('request-id'), 'native-id');
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(choices.map(choice => choice.delta.content ?? '').join(''), '先读文件。');
  assert.equal(choices.map(choice => choice.delta.reasoning_content ?? '').join(''), '检查。');
  assert.deepEqual(choices.flatMap(choice => choice.delta.tool_calls ?? []), [
    { index: 0, ...call('tool_1', 'inspect', '') }, { index: 0, function: { arguments: '{"name":' } },
    { index: 0, function: { arguments: '"样本"}' } }, { index: 1, ...call('tool_2', 'verify', '') }, { index: 1, function: { arguments: '{}' } },
  ]);
  assert.equal(choices.at(-1).finish_reason, 'tool_calls');
  assert.equal(chunks[0].usage.completion_tokens, 1);
  assert.deepEqual(normalizeUsage(chunks.at(-1).usage), expectedCacheUsage);
  assert.deepEqual(chunks.at(-1).usage.prompt_tokens_details, { cached_tokens: 3100 });
  const blocks = [{ type: 'thinking', thinking: '检查。', signature: 'signed-fixture' }, { type: 'redacted_thinking', data: 'opaque-fixture' }];
  assert.deepEqual(choices.flatMap(choice => choice.delta.anthropic_thinking ?? []), blocks);
  assert.deepEqual(thinkingByToolCallId.get('tool_2'), blocks);
  const replay = buildAnthropicRequest({ baseUrl: 'https://api.anthropic.com/v1', thinkingByToolCallId,
    body: { messages: [{ role: 'assistant', tool_calls: [call('tool_2', 'verify')] }] } });
  assert.deepEqual(replay.body.messages[0].content.slice(0, 2), blocks);
  resetUsage();
  try {
    recordUsage({ role: 'technical', usage: chunks.at(-1).usage });
    const { promptTokens, cacheReadTokens, cacheWriteTokens } = usageSummary().byRole.technical;
    assert.deepEqual([promptTokens, cacheReadTokens, cacheWriteTokens], [4808, 3100, 1700]);
  } finally { resetUsage(); }
});

test('Claude JSON completion keeps text, tools, signatures and cache receipts', async () => {
  const usage = { input_tokens: 8, output_tokens: 27, cache_creation_input_tokens: 1700, cache_read_input_tokens: 3100 };
  const signature = { type: 'thinking', thinking: 'Read the evidence.', signature: 'json-signature' };
  const thinkingByToolCallId = new Map();
  const result = await adaptAnthropicResponse(Response.json({ id: 'message_2', model: 'claude-sonnet-4-6', usage, stop_reason: 'tool_use',
    content: [signature, { type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'tool_3', name: 'inspect', input: { index: 1 } }],
  }), { thinkingByToolCallId }).json();
  assert.equal(result.model, 'claude-sonnet-4-6');
  assert.deepEqual(result.choices, [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: 'Reading.',
    reasoning_content: 'Read the evidence.', anthropic_thinking: [signature], tool_calls: [call('tool_3', 'inspect', '{"index":1}')],
  } }]);
  assert.deepEqual(thinkingByToolCallId.get('tool_3'), [signature]);
  assert.deepEqual(normalizeUsage(result.usage), expectedCacheUsage);
});

test('Claude SSE refusal is explicit and missing message_stop fails with the available usage', async () => {
  const opening = event('message_start', { message: { usage: { input_tokens: 8, cache_read_input_tokens: 10 } } });
  const delta = event('message_delta', { delta: { stop_reason: 'refusal' }, usage: { output_tokens: 7 } });
  const refused = dataFrames(await adaptAnthropicResponse(stream([opening, delta, event('message_stop')])).text());
  assert.equal(refused.at(-1).choices[0].finish_reason, 'content_filter');
  assert.equal(refused.at(-1).choices[0].delta.refusal, 'refusal');
  const json = await adaptAnthropicResponse(Response.json({ content: [], stop_reason: 'refusal' })).json();
  assert.equal(json.choices[0].finish_reason, 'content_filter');
  assert.equal(json.choices[0].message.refusal, 'refusal');
  assert.ok(!('usage' in json));
  const truncated = dataFrames(await adaptAnthropicResponse(stream([opening])).text());
  assert.equal(truncated[0].usage.prompt_tokens, 18);
  assert.equal(normalizeUsage(truncated[0].usage).completionTokens, null);
  assert.equal(truncated.at(-1).choices[0].finish_reason, 'error');
  assert.match(truncated.at(-1).error.message, /message_stop/);
  const incomplete = dataFrames(await adaptAnthropicResponse(stream([opening, event('message_stop')])).text());
  assert.match(incomplete.at(-1).error.message, /stop reason/);
  const overloaded = dataFrames(await adaptAnthropicResponse(stream([opening, event('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })])).text());
  assert.equal(overloaded.at(-1).error.type, 'overloaded_error');
  const rejection = Response.json({ error: { message: 'thinking.type: Input should be enabled or disabled' } }, { status: 400 });
  assert.equal(adaptAnthropicResponse(rejection), rejection);
});

test('Claude malformed success envelopes fail explicitly and keep known usage', async () => {
  const response = await adaptAnthropicResponse(Response.json({ content: [], usage: {
    output_tokens: 2, input_tokens: 'unknown', cache_read_input_tokens: 12, cache_creation_input_tokens: -1,
  } })).json();
  assert.equal(response.choices[0].finish_reason, 'error');
  assert.deepEqual(normalizeUsage(response.usage), {
    promptTokens: null, completionTokens: 2, reasoningTokens: null, totalTokens: 2,
    cacheReadTokens: 12, cacheWriteTokens: null, cost: null,
  });
  const badJson = await adaptAnthropicResponse(new Response('{', { headers: { 'content-type': 'application/json' } })).json();
  assert.match(badJson.error.message, /invalid JSON/);
  const badMedia = await adaptAnthropicResponse(new Response('<html>proxy</html>')).json();
  assert.match(badMedia.error.message, /content type/);
  const malformed = new Response([
    'data: {"type":"message_start","message":{"usage":{"input_tokens":25}}}\n\n', 'data: {broken event}\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  const frames = dataFrames(await adaptAnthropicResponse(malformed).text());
  assert.equal(frames[0].usage.prompt_tokens, 25);
  assert.match(frames.at(-1).error.message, /malformed event/);
});

test('Claude stream cancellation reaches the native body', async () => {
  const cancellation = Promise.withResolvers();
  const native = new Response(new ReadableStream({
    start(output) { output.enqueue(new TextEncoder().encode('data: {"type":"ping"}\n\n')); },
    cancel(reason) { cancellation.resolve(reason); },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const reader = adaptAnthropicResponse(native).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), ': ping\n\n');
  const reason = new Error('fixture cancellation');
  await reader.cancel(reason);
  assert.equal(await cancellation.promise, reason);
});


test('Claude splits stable Pinhao user prompt prefix into a cached block without altering combined text', () => {
  const stable = '【交稿方式】\n' + '规则说明。'.repeat(100);
  const dynamic = '\n【待处理文字】\n[u1]\n原文：\nHello';
  const full = stable + dynamic;
  const req = buildAnthropicRequest({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test',
    body: {
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'system', content: '你是资深游戏本地化译者。' },
        { role: 'user', content: full },
      ],
    },
  });
  assert.equal(req.body.messages.length, 1);
  assert.equal(req.body.messages[0].content.length, 2);
  assert.deepEqual(req.body.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(req.body.messages[0].content[1].cache_control, undefined);
  assert.equal(req.body.messages[0].content.map(b => b.text).join(''), full);
});
