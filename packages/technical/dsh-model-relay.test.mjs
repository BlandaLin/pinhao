import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { jsonSchema, stepCountIs, tool, ToolLoopAgent } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createDshModelRelay } from './dsh-model-relay.mjs';
import { createAdaptationBudget } from '../core/adaptation-budget.mjs';

const model = 'pinhao-fixture', connection = { baseUrl: 'https://relay-fixture.invalid/v1', model, apiKey: 'neutral-test-credential' };
function owner(maxHttpAttempts = 2) {
  let project = { id: 'project' };
  const budget = createAdaptationBudget({ readProject: () => project, patchProject: (_id, patch) => { project = { ...project, ...patch }; }, transaction: (_id, action) => action() });
  const owner = budget.forRequest('project', 'request', { limits: { maxHttpAttempts, maxWindows: 1 }, historyCoverage: 'complete' });
  owner.openWindow({ windowId: 'window' });
  return { owner, windowId: 'window', jobId: 'job', purpose: 'adaptation' };
}
const response = () => new Response(JSON.stringify({ id: 'completion', model, choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.001 } }), { headers: { 'content-type': 'application/json' } });
const send = (relay, body = {}, token = relay.apiKey) => fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Investigate the source.' }], stream: false, ...body }) });

for (const format of ['event-stream', 'json']) {
  test(`native Anthropic ${format} tool turns survive the SDK relay with exact thinking and cache accounting`, async t => {
    const context = owner(3), upstream = [], clientHeaders = [], presented = [];
    const reasoning = { type: 'thinking', thinking: 'Inspect source. ', signature: 'fixture-signed-thinking' };
    const toolUse = { type: 'tool_use', id: 'toolu_fixture', name: 'inspect_source', input: { file: 'dialogue.txt' } };
    const firstUsage = { input_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13, output_tokens: 2 };
    const source = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      upstream.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(parts)) });
      const headers = { 'cache-control': 'no-cache', 'request-id': `req_fixture_${upstream.length}` };
      const json = (value, status = 200) => {
        res.writeHead(status, { ...headers, 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (upstream.length === 1) return json({ error: { type: 'invalid_request_error', message: 'Cannot disable thinking.' } }, 400);
      if (upstream.length === 3) return json({ id: 'msg_fixture_finish', model, content: [{ type: 'text', text: 'Found the dialogue.' }],
        stop_reason: 'end_turn', usage: { input_tokens: 17, cache_read_input_tokens: 19, cache_creation_input_tokens: 23, output_tokens: 5 } });
      const message = { id: 'msg_fixture_tool', model, role: 'assistant', type: 'message' };
      if (format === 'json') return json({ ...message, content: [reasoning, toolUse], stop_reason: 'tool_use', usage: { ...firstUsage, output_tokens: 3 } });
      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
      const emit = (type, value = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
      emit('message_start', { message: { ...message, content: [], usage: firstUsage } });
      emit('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } });
      emit('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: reasoning.thinking } });
      emit('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: reasoning.signature } });
      emit('content_block_stop', { index: 0 });
      emit('content_block_start', { index: 1, content_block: { ...toolUse, input: {} } });
      emit('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"file":"dialogue.txt"}' } });
      emit('content_block_stop', { index: 1 });
      emit('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } });
      emit('message_stop');
      res.end();
    });
    await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { source.close(resolve); source.closeAllConnections(); }));
    const relay = await createDshModelRelay({ connection: { ...connection, baseUrl: `http://127.0.0.1:${source.address().port}/v1/messages`, protocol: 'anthropic', reasoning: 'disabled' },
      requestContext: context, onModelPresented: value => presented.push(value) });
    t.after(() => relay.close());
    const sdk = createOpenAICompatible({ name: 'fixture', baseURL: relay.baseUrl, apiKey: relay.apiKey,
      fetch: async (...args) => {
        const response = await fetch(...args);
        clientHeaders.push([response.headers.get('cache-control'), response.headers.get('request-id')]);
        return response;
      } });
    const inspect = tool({ inputSchema: jsonSchema({ type: 'object', properties: { file: { type: 'string' } }, required: ['file'] }),
      execute: ({ file }) => `Read ${file}.` });
    const agent = new ToolLoopAgent({ model: sdk.chatModel(model), instructions: 'Find display text in the fixture.', tools: { inspect_source: inspect },
      stopWhen: stepCountIs(2), maxRetries: 0 });
    const result = await agent.stream({ prompt: 'Investigate the source.' });
    assert.equal(await result.text, 'Found the dialogue.');
    await relay.flush();
    assert.deepEqual(clientHeaders, [['no-cache', 'req_fixture_2'], ['no-cache', 'req_fixture_3']]);
    assert.equal(upstream.length, 3);
    for (const { url, body, headers } of upstream) {
      assert.equal(url, '/v1/messages');
      assert.equal(headers.authorization, undefined);
      assert.equal(headers['x-api-key'], connection.apiKey);
      assert.equal(headers['anthropic-version'], '2023-06-01');
      assert.equal(body.stream, true);
      assert.equal(body.stream_options, undefined);
      assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
      assert.deepEqual(body.tools.at(-1).cache_control, { type: 'ephemeral' });
    }
    assert.deepEqual(upstream[0].body.thinking, { type: 'disabled' });
    for (const { body } of upstream.slice(1)) {
      assert.deepEqual(body.thinking, { type: 'adaptive' });
      assert.deepEqual(body.output_config, { effort: 'low' });
    }
    const [, assistant, toolResult] = upstream[2].body.messages;
    assert.deepEqual(assistant, { role: 'assistant', content: [reasoning, toolUse] });
    assert.equal(toolResult.role, 'user');
    assert.equal(toolResult.content[0].type, 'tool_result');
    assert.equal(toolResult.content[0].tool_use_id, toolUse.id);
    assert.match(JSON.stringify(toolResult.content[0]), /Read dialogue\.txt/);
    assert.equal(presented.length, 2);
    assert.ok(presented[1].messages.some(message => message.role === 'tool'));
    const snapshot = context.owner.snapshot();
    assert.equal(snapshot.httpUsed, 3);
    assert.equal(snapshot.knownUsage.promptTokens, 90);
    assert.equal(snapshot.knownUsage.completionTokens, 8);
    assert.equal(snapshot.knownUsage.cacheReadTokens, 30);
    assert.equal(snapshot.knownUsage.cacheWriteTokens, 36);
  });
}

test('SDK context-clamped output is rejected locally for compaction, never charged', async t => {
  const sent = [];
  const relay = await createDshModelRelay({ connection, capacity: { maxTokens: 4096 },
    fetchImpl: async (_url, input) => { sent.push(JSON.parse(input.body)); return response(); } });
  t.after(() => relay.close());
  const rejected = await send(relay, { max_tokens: 1 });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error.code, 'context_length_exceeded');
  assert.equal(sent.length, 0);
  assert.equal(relay.failure(), undefined);
  assert.equal((await send(relay, { max_tokens: 4096 })).status, 200);
  assert.equal((await send(relay, { max_completion_tokens: 8192 })).status, 200);
  assert.deepEqual(sent.map(body => body.max_tokens ?? body.max_completion_tokens), [4096, 4096]);
});

for (const field of ['max_tokens', 'max_completion_tokens']) {
  test(`DSH negotiates and remembers the ${field} limit across relay jobs`, async t => {
    const config = { ...connection, baseUrl: `https://output-limit.invalid/${field}` };
    const context = owner(6), attempts = [], presented = [];
    const options = { connection: config, capacity: { maxTokens: 16384 }, requestContext: context,
      onModelPresented: event => presented.push(event.modelRequestId),
      fetchImpl: async (_url, input) => {
        const body = JSON.parse(input.body);
        attempts.push(body);
        if (body[field] > 4096) {
          const error = field === 'max_tokens' ? { message: 'Provider returned error', metadata: {
            raw: JSON.stringify({ error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 4,096]' } }) } }
            : { param: field, message: 'Integer above maximum value.' };
          return Response.json({ error }, { status: 400 });
        }
        return response();
      } };
    const first = await createDshModelRelay(options);
    try {
      // Exercise the relay default as well as a limit explicitly supplied by the SDK.
      const limit = field === 'max_tokens' ? {} : { [field]: 16384 };
      const result = await send(first, { ...limit, stream: true });
      assert.equal(result.status, 200); assert.match(await result.text(), /\[DONE\]/);
      assert.equal(first.failure(), undefined);
    } finally { await first.close(); }
    const next = await createDshModelRelay(options);
    t.after(() => next.close());
    for (const limit of [16384, 2048, 8192]) {
      const result = await send(next, { [field]: limit });
      assert.equal(result.status, 200); await result.text();
    }
    await next.flush();
    const negotiation = field === 'max_tokens' ? [16384, 4096] : [16384, 8192, 4096];
    assert.deepEqual(attempts.map(body => body[field]), [...negotiation, 4096, 2048, 4096]);
    const otherField = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
    assert.ok(attempts.every(body => !(otherField in body)));
    assert.equal(context.owner.snapshot().httpUsed, attempts.length);
    assert.equal(presented.length, 4);
  });
}

test('an output downgrade respects the remaining HTTP allowance and caches only an accepted limit', async t => {
  const config = { ...connection, baseUrl: 'https://unconfirmed-output-limit.invalid/v1' };
  const context = owner(1), attempts = [];
  const fetchImpl = async (_url, input) => {
    attempts.push(JSON.parse(input.body).max_tokens);
    return attempts.length === 1 ? new Response('max_tokens must be <= 4096', { status: 400 }) : response();
  };
  const limited = await createDshModelRelay({ connection: config, requestContext: context, fetchImpl });
  try {
    const result = await send(limited, { max_tokens: 16384 });
    assert.equal(result.status, 429); assert.equal((await result.json()).error.code, 'ADAPTATION_BUDGET_EXHAUSTED');
    assert.equal(context.owner.snapshot().httpUsed, 1);
  } finally { await limited.close(); }
  const next = await createDshModelRelay({ connection: config, requestContext: owner(1), fetchImpl });
  t.after(() => next.close());
  const result = await send(next, { max_tokens: 16384 });
  assert.equal(result.status, 200); await result.text();
  assert.deepEqual(attempts, [16384, 16384]);
});

test('actual loopback route preserves completion and host budget without exposing provider credentials', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-dsh-relay-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 }));
  const context = owner(); let actual = 0, presented = 0;
  const relay = await createDshModelRelay({ connection, directory, requestContext: context,
    onModelPresented: ({ messages }) => { presented++; assert.equal(messages[0].content, 'Investigate the source.'); },
    fetchImpl: async (url, input) => { actual++; assert.equal(String(url), `${connection.baseUrl}/chat/completions`);
      assert.equal(input.headers.authorization, `Bearer ${connection.apiKey}`); assert.notEqual(input.headers.authorization, `Bearer ${relay.apiKey}`); return response(); } });
  t.after(() => relay.close());
  assert.equal((await (await send(relay)).json()).choices[0].message.content, 'done');
  const records = await relay.flush();
  assert.equal(actual, 1); assert.equal(presented, 1); assert.equal(context.owner.snapshot().knownCost, 0.001);
  assert.equal(context.owner.snapshot().httpSentKnown, 1);
  const stored = await readFile(path.join(records[0].directory, 'request.json'), 'utf8');
  assert.equal(stored.includes(connection.apiKey), false); assert.equal(stored.includes(relay.apiKey), false);
});

test('summary and SDK retries share the same cumulative owner and cannot send beyond cap', async t => {
  const context = owner(2); let actual = 0;
  const relay = await createDshModelRelay({ connection, requestContext: context, fetchImpl: async () => { actual++; return response(); } });
  t.after(() => relay.close());
  await (await send(relay)).text();
  await (await send(relay, { messages: [{ role: 'user', content: 'Summarize this session.' }] })).text();
  const denied = await send(relay); await denied.text();
  assert.equal(denied.status, 429); assert.equal(relay.failure().code, 'ADAPTATION_BUDGET_EXHAUSTED');
  await relay.flush(); assert.equal(actual, 2); assert.equal(context.owner.snapshot().httpUsed, 2);
});

test('wrong job token, alternate endpoint and different model never reach upstream', async t => {
  let actual = 0;
  const relay = await createDshModelRelay({ connection, requestContext: owner(), fetchImpl: async () => { actual++; return response(); } });
  t.after(() => relay.close());
  assert.equal((await send(relay, {}, 'wrong')).status, 401);
  assert.equal((await send(relay, { model: 'different' })).status, 400);
  assert.equal((await fetch(`${relay.baseUrl}/responses`, { headers: { authorization: `Bearer ${relay.apiKey}` } })).status, 404);
  assert.equal(actual, 0);
});

test('keyless upstream is limited to loopback and still requires the internal job token', async t => {
  for (const baseUrl of [connection.baseUrl, 'https://localhost.example/v1']) {
    await assert.rejects(createDshModelRelay({ connection: { baseUrl, model } }), { code: 'TECHNICAL_CONNECTION_REQUIRED' });
  }
  const authorization = [];
  const relay = await createDshModelRelay({ connection: { baseUrl: 'http://127.0.0.1:1234/v1', model, apiKey: '' },
    fetchImpl: async (_url, input) => { authorization.push(input.headers.authorization); return response(); } });
  t.after(() => relay.close());
  const rejected = await send(relay, {}, 'wrong');
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).error.message, 'Invalid job model token');
  const accepted = await send(relay);
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.deepEqual(authorization, [undefined]);
});

test('JSON completion for stream request uses actual paid response instead of another fetch', async t => {
  const context = owner(1); let actual = 0;
  const relay = await createDshModelRelay({ connection, requestContext: context, fetchImpl: async (_url, input) => {
    actual++; assert.equal(JSON.parse(input.body).stream_options.include_usage, true); return response(); } });
  t.after(() => relay.close());
  const result = await send(relay, { stream: true });
  assert.match(result.headers.get('content-type'), /text\/event-stream/);
  assert.match(await result.text(), /\[DONE\]/);
  await relay.flush(); assert.equal(actual, 1); assert.equal(context.owner.snapshot().knownCost, 0.001);
});

test('permanent connection rejection stops the owner runtime instead of buying empty continuations', async t => {
  const context = owner(4); let actual = 0, failure;
  const relay = await createDshModelRelay({ connection, requestContext: context, onFailure: error => { failure = error; },
    fetchImpl: async () => { actual++; return new Response('{"error":{"message":"Unauthorized"}}', { status: 401 }); } });
  t.after(() => relay.close());
  const result = await send(relay); assert.equal(result.status, 401); await result.text();
  await relay.flush();
  assert.equal(actual, 1); assert.equal(failure.code, 'TECHNICAL_CONFIGURATION_ERROR');
  assert.equal(relay.failure().statusCode, 401); assert.equal(context.owner.snapshot().httpUsed, 1);
});

test('a semantic context overflow stays available to SDK compaction while a real configuration error still stops', async t => {
  for (const status of [400, 413, 422]) {
    let failure;
    const relay = await createDshModelRelay({ connection, requestContext: owner(2), onFailure: error => { failure = error; },
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' } }), { status }) });
    try {
      assert.equal((await send(relay)).status, status);
      await relay.flush();
      assert.equal(failure, undefined); assert.equal(relay.failure(), undefined);
      assert.equal(relay.requests()[0].recovery, 'sdk-context-compaction');
    } finally { await relay.close(); }
  }
  let failure;
  const relay = await createDshModelRelay({ connection, requestContext: owner(), onFailure: error => { failure = error; },
    fetchImpl: async () => new Response('{"error":{"message":"Unsupported model name"}}', { status: 400 }) });
  t.after(() => relay.close());
  await (await send(relay)).text(); await relay.flush();
  assert.equal(failure.code, 'TECHNICAL_CONFIGURATION_ERROR');
});

test('a pre-dispatch external cost gate does not credit queued tool results as model-visible', async t => {
  let presented = 0;
  const relay = await createDshModelRelay({ connection, requestContext: owner(), onModelPresented: () => { presented++; },
    fetchImpl: async () => { throw Object.assign(new Error('External dollar exposure reached'), { code: 'ADAPTATION_BUDGET_EXHAUSTED' }); } });
  t.after(() => relay.close());
  const denied = await send(relay); await denied.text();
  assert.equal(denied.status, 429); assert.equal(presented, 0);
});

test('concurrent identical prompts keep their own admitted request identity', async t => {
  const seen = [], context = owner(2);
  const relay = await createDshModelRelay({ connection, requestContext: context,
    onModelPresented: event => { seen.push(event.modelRequestId); }, fetchImpl: async () => response() });
  t.after(() => relay.close());
  await Promise.all([send(relay).then(result => result.text()), send(relay).then(result => result.text())]);
  await relay.flush(); assert.equal(seen.length, 2); assert.equal(new Set(seen).size, 2);
});
