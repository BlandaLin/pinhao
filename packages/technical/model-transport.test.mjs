import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createTechnicalTransport } from './model-transport.mjs';
import { runAdaptation } from './adaptation.mjs';
import { createRequestArtifact, readRequestArtifact } from '../core/request-artifacts.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { configureRequestSlots, acquireRequestSlot, liveRequestSlots, modelConnectionKey, sharedCooldown } from '../core/provider.mjs';

test('technical transport sends reasoning fields even with a caller-provided output ceiling', async () => {
  const baseUrl = 'https://dialects.invalid/v1';
  for (const [connection, fields] of [
    [{ baseUrl, reasoning: 'minimal', reasoningProtocol: 'enable-thinking' }, { enable_thinking: true, thinking_budget: 1024 }],
    [{ baseUrl, reasoning: 'enabled', reasoningProtocol: 'reasoning-effort' }, { reasoning_effort: 'medium' }],
    [{ baseUrl, reasoning: 'disabled', reasoningProtocol: 'chat-template-kwargs' }, { chat_template_kwargs: { enable_thinking: false } }],
    [{ baseUrl: 'https://api.minimax.io/v1' }, { reasoning_split: true }],
  ]) {
    const body = { model: 'dialect-fixture', messages: [], max_tokens: 1024 };
    const transport = createTechnicalTransport({ connection, fetchImpl: async (_url, input) => {
      assert.deepEqual(JSON.parse(input.body), { ...body, ...fields });
      return Response.json({ choices: [] });
    } });
    const response = await transport.fetch(`${connection.baseUrl}/chat/completions`, { body: JSON.stringify(body) });
    await response.json();
    await transport.flush();
  }
});

test('native technical reasoning fallback preserves the requested ceiling and isolates short-output discoveries', async () => {
  const connection = { baseUrl: 'https://legacy-thinking.invalid/v1', model: 'claude-fixture', protocol: 'anthropic', reasoning: 'enabled' };
  const attempts = [];
  const transport = createTechnicalTransport({ connection, fetchImpl: async (_url, input) => {
    const { max_tokens, thinking, output_config } = JSON.parse(input.body);
    attempts.push([max_tokens, thinking, output_config]);
    if (thinking?.type === 'adaptive') return Response.json({ error: { message: "thinking.type: 'adaptive' is not supported" } }, { status: 400 });
    return Response.json({ content: [{ type: 'text', text: 'accepted' }], stop_reason: 'end_turn' });
  } });
  for (const max_tokens of [1024, 2048, 1024, 2048]) {
    const response = await transport.fetch(`${connection.baseUrl}/chat/completions`, { body: JSON.stringify({
      model: connection.model, messages: [{ role: 'user', content: 'Neutral prompt.' }], max_tokens,
    }) });
    assert.equal((await response.json()).choices[0].message.content, 'accepted');
  }
  await transport.flush();
  assert.deepEqual(attempts, [
    [1024, { type: 'adaptive' }, { effort: 'high' }], [1024, undefined, undefined],
    [2048, { type: 'adaptive' }, { effort: 'high' }], [2048, { type: 'enabled', budget_tokens: 1024 }, undefined],
    [1024, undefined, undefined], [2048, { type: 'enabled', budget_tokens: 1024 }, undefined],
  ]);
});

test('native technical overloads activate the same cooldown as the text channel', async () => {
  for (const streaming of [false, true]) {
    const connection = { baseUrl: `https://overload-${streaming}.invalid/v1`, model: 'claude-fixture', protocol: 'anthropic' };
    const error = { type: 'overloaded_error', message: 'Fixture overloaded' };
    const transport = createTechnicalTransport({ connection, fetchImpl: async () => streaming
      ? new Response(`event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json({ error }, { status: 529 }) });
    const response = await transport.fetch(connection.baseUrl, { body: JSON.stringify({ model: connection.model,
      messages: [{ role: 'user', content: 'Neutral prompt.' }], stream: streaming }) });
    if (streaming) await assert.rejects(response.text(), { statusCode: 529 });
    else { assert.equal(response.status, 529); await response.text(); }
    assert.ok(sharedCooldown.remaining(modelConnectionKey(connection)) > 0);
    await transport.flush();
  }
});

test('output limit negotiation isolates endpoints and models and preserves unrelated provider errors', async () => {
  const attempts = [];
  let reject;
  const transport = createTechnicalTransport({ fetchImpl: async (_url, input) => {
    const { max_tokens } = JSON.parse(input.body);
    attempts.push(max_tokens);
    if (reject) return Response.json({ error: reject }, { status: 400 });
    if (max_tokens > 8192) return Response.json({ error: { message: 'max_tokens is too large for this model' } }, { status: 400 });
    return Response.json({ choices: [] });
  } });
  const send = async (route, model) => {
    const result = await transport.fetch(`https://limits.invalid/${route}/chat/completions`, {
      body: JSON.stringify({ model, messages: [], max_tokens: 16384 }) });
    return { status: result.status, body: await result.json() };
  };
  for (reject of [
    { message: "This model's maximum context length is 8192 tokens, including the requested max_tokens" },
    { message: 'max_tokens 与输入合计超过模型上下文上限 8192' },
    { message: 'max_tokens cannot be less than 32768' },
    { message: 'max_tokens must be an integer' },
    { message: 'Unsupported parameter: max_tokens' },
  ]) {
    assert.deepEqual(await send('one', 'a'), { status: 400, body: { error: reject } });
  }
  assert.deepEqual(attempts.splice(0), Array(5).fill(16384));
  reject = undefined;
  for (const [route, model] of [['one', 'a'], ['one', 'a'], ['two', 'a'], ['one', 'b']]) {
    assert.equal((await send(route, model)).status, 200);
  }
  assert.deepEqual(attempts, [16384, 8192, 8192, 16384, 8192, 16384, 8192]);
  await transport.flush();
});

test('output limit negotiation accepts explicit provider bounds in English and Chinese', async () => {
  for (const [index, message] of [
    'max_tokens must be <= 6144',
    'max_tokens cannot be greater than 6144',
    'Invalid max_tokens: the maximum output tokens is 6144',
    'max_tokens 超出模型允许的最大值 6144',
    'max_tokens: 16384 > 6144, which is the maximum allowed number of output tokens for claude-fixture',
  ].entries()) {
    const attempts = [];
    const transport = createTechnicalTransport({ fetchImpl: async (_url, input) => {
      const limit = JSON.parse(input.body).max_tokens; attempts.push(limit);
      return limit > 6144 ? Response.json({ error: { message } }, { status: 400 }) : Response.json({ choices: [] });
    } });
    const result = await transport.fetch('https://output-bound.invalid', {
      body: JSON.stringify({ model: `bound-${index}`, messages: [], max_tokens: 16384 }) });
    assert.equal(result.status, 200); await result.text(); await transport.flush();
    assert.deepEqual(attempts, [16384, 6144], message);
  }
});

test('technical capacity cooldown waits outside response timers, exposes waiting and cancels without holding a slot', async () => {
  let calls = 0;
  const notices = [], controller = new AbortController();
  const transport = createTechnicalTransport({ requestTimeoutMs: 80, requestTotalTimeoutMs: 200, onWait: notice => notices.push(notice),
    fetchImpl: async () => {
      calls++;
      return calls === 1 ? new Response(JSON.stringify({ error: { code: 402, metadata: { reason: 'in_flight_budget_exhausted', headers: { 'Retry-After': '0.01' } } } }), { status: 402 })
        : new Response('{"choices":[{"message":{"content":"ready"},"finish_reason":"stop"}]}', { headers: { 'content-type': 'application/json' } });
    } });
  const url = 'https://capacity-neutral.invalid', input = { body: '{"model":"capacity"}' };
  const first = await transport.fetch(url, input); await first.text(); await transport.flush();
  assert.equal(transport.failure().code, 'PROVIDER_CAPACITY');
  assert.equal(transport.failure().retryAfterMs, 10);
  assert.equal(calls, 1, 'the transport does not secretly retry a capacity response');
  const cancelled = transport.fetch(url, { ...input, signal: controller.signal });
  await delay(30);
  assert.equal(liveRequestSlots(), 0);
  controller.abort(new Error('neutral capacity wait cancelled'));
  await assert.rejects(cancelled, error => error.message === 'neutral capacity wait cancelled' || error.cause?.message === 'neutral capacity wait cancelled');
  await transport.flush();
  assert.equal(calls, 1);
  const started = Date.now(), second = await transport.fetch(url, input);
  assert.match(await second.text(), /ready/); await transport.flush();
  assert.ok(Date.now() - started >= 300, 'cooldown exceeds both response timers without timing out an unsent request');
  assert.equal(calls, 2);
  assert.ok(notices.some(notice => notice.phase === 'waiting-provider' && notice.retryAfterMs > 0 && notice.until > Date.now() - 1000));
  assert.equal(notices.at(-1).phase, 'requesting');
  assert.equal(liveRequestSlots(), 0);
});

test('a recollection lane does not consume a second global HTTP slot at concurrency one', async t => {
  configureRequestSlots(1);
  t.after(() => configureRequestSlots(Infinity));
  const releaseLane = await acquireRequestSlot({ key: 'gallery-connection', limit: 1, laneOnly: true });
  t.after(releaseLane);
  const transport = createTechnicalTransport({ signal: AbortSignal.timeout(2000), fetchImpl: async () => {
    assert.equal(liveRequestSlots(), 1);
    return new Response('{"choices":[{"message":{"content":"done"},"finish_reason":"stop"}]}',
      { headers: { 'content-type': 'application/json' } });
  } });
  const response = await transport.fetch('https://neutral.invalid', { body: '{}' });
  await response.text();
  await transport.flush();
  assert.equal(liveRequestSlots(), 0);
});

test('technical model transport captures compact multi-step evidence and exact final text without credentials', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-technical-request-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  let calls = 0;
  const transport = createTechnicalTransport({ directory, secrets: ['private-fixture-secret'], fetchImpl: async () => {
    calls++;
    return new Response(calls === 1 ? 'data: {"choices":[{"delta":{"reasoning_content":"inspect ","content":"done"},"finish_reason":"length"}]}\n\ndata: [DONE]\n' : JSON.stringify({ choices: [{ message: { content: 'accepted' }, finish_reason: 'stop' }] }), { headers: { 'content-type': calls === 1 ? 'text/event-stream' : 'application/json' } });
  } });
  const body = { model: 'neutral', messages: [{ role: 'user', content: 'private-fixture-secret neutral material' }] };
  const first = await transport.fetch('https://neutral.invalid/api?api_key=private-fixture-secret', { body: JSON.stringify(body) });
  await first.text();
  const second = await transport.fetch('https://neutral.invalid/api', { body: JSON.stringify({ ...body, messages: [...body.messages, { role: 'tool', content: 'real tool result' }] }) });
  await second.text();
  const records = await transport.flush();
  assert.equal(records.length, 2);
  assert.equal(records[0].reasoningCharacters, 8); assert.equal(records[0].textCharacters, 4);
  assert.equal(records[1].textCharacters, 8);
  const input = JSON.stringify(await readRequestArtifact(records[0]));
  assert.match(input, /REDACTED/); assert.equal(input.includes('private-fixture-secret'), false);
  assert.equal(records[0].files.includes('transport-1.txt'), false);
  assert.equal(records[0].files.includes('reasoning.txt'), false);
  assert.equal(await readFile(path.join(records[0].directory, 'final.txt'), 'utf8'), 'done');
  const result = JSON.parse(await readFile(path.join(records[0].directory, 'result.json'), 'utf8'));
  assert.equal(result.summary.finishReason, 'length');
});

test('compact technical evidence keeps split streamed tool calls once, including original arguments and IDs', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-technical-tool-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const calls = [
    [{ index: 0, id: 'call_original_1', type: 'function', function: { name: 'write_', arguments: '{"code":"' } }],
    [{ index: 1, id: 'call_original_2', type: 'function', function: { name: 'list_files', arguments: '{"path":"data"}' } },
      { index: 0, function: { name: 'adapter', arguments: 'return 你好;","secret":"private-tool-key"}' } }],
  ];
  const stream = calls.map(tool_calls => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`).join('')
    + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":9,"total_tokens":21}}\n\ndata: [DONE]\n\n';
  const transport = createTechnicalTransport({ directory, secrets: ['private-tool-key'], fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) });
  await (await transport.fetch('https://neutral.invalid', { body: '{"stream":true}' })).text();
  const [reference] = await transport.flush();
  assert.equal(reference.toolCalls, 2);
  assert.equal(reference.finalBodyCaptured, false);
  const stored = JSON.parse(await readFile(path.join(reference.directory, 'tool-calls.json'), 'utf8'));
  assert.equal(stored[0].id, 'call_original_1');
  assert.equal(stored[0].function.name, 'write_adapter');
  assert.equal(stored[0].function.arguments, '{"code":"return 你好;","secret":"[REDACTED]"}');
  assert.equal(stored[1].id, 'call_original_2');
  assert.equal(stored[1].function.arguments, '{"path":"data"}');
  const result = JSON.parse(await readFile(path.join(reference.directory, 'result.json'), 'utf8'));
  assert.equal(result.summary.usage.totalTokens, 21);
  assert.equal(result.summary.finishReason, 'tool_calls');
  assert.equal(result.toolCalls, 2);
  assert.equal(JSON.stringify(result).includes('return 你好'), false);
  assert.equal(reference.files.includes('transport-1.txt'), false);
});

test('different technical jobs share project evidence without changing any actual outgoing request bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-project-request-content-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const contentDirectory = path.join(root, 'request-content'), actual = [];
  const body = JSON.stringify({ model: 'neutral', max_tokens: 1024, tools: [{ type: 'function', function: { name: 'read_resource', parameters: { type: 'object' } } }],
    messages: [{ role: 'system', content: 'Shared exact instructions.' }, { role: 'user', content: 'Shared exact source.' }], stream: false });
  const refs = [];
  for (let index = 0; index < 2; index++) {
    const transport = createTechnicalTransport({ directory: path.join(root, `job-${index}`, 'requests'), contentDirectory,
      fetchImpl: async (_url, input) => { actual.push(input.body); return new Response('{"choices":[{"message":{"content":"ready"},"finish_reason":"stop"}]}', { headers: { 'content-type': 'application/json' } }); } });
    await (await transport.fetch('https://exact-content-neutral.invalid', { body })).text();
    refs.push(...await transport.flush());
  }
  assert.deepEqual(actual, [body, body]);
  assert.equal((await readdir(contentDirectory)).length, 3);
  for (const ref of refs) { assert.equal(ref.contentDirectory, contentDirectory); assert.equal(JSON.stringify((await readRequestArtifact(ref)).body), body); }
});

test('technical JSON tool-call response and explicit diagnostics retain their distinct evidence', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-technical-json-tools-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const response = { choices: [{ message: { content: 'Inspect first.', reasoning_content: 'Detailed thought.', tool_calls: [
    { id: 'call_json', type: 'function', function: { name: 'read_file', arguments: '{"path":"data/dialogue.json"}' } },
  ] }, finish_reason: 'tool_calls' }] };
  const transport = createTechnicalTransport({ directory, diagnostics: true, fetchImpl: async () => new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } }) });
  await (await transport.fetch('https://neutral.invalid', { body: '{}' })).text();
  const [reference] = await transport.flush();
  assert.equal(reference.diagnostics, true);
  assert.equal(reference.toolCalls, 1);
  assert.equal(await readFile(path.join(reference.directory, 'final.txt'), 'utf8'), 'Inspect first.');
  assert.equal(await readFile(path.join(reference.directory, 'reasoning.txt'), 'utf8'), 'Detailed thought.');
  assert.match(await readFile(path.join(reference.directory, 'transport-1.txt'), 'utf8'), /call_json/);
  const stored = JSON.parse(await readFile(path.join(reference.directory, 'tool-calls.json'), 'utf8'));
  assert.equal(stored[0].function.arguments, response.choices[0].message.tool_calls[0].function.arguments);
});

test('local artifact preparation and persistence do not spend the technical network idle budget', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-technical-timing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let fetchedAt;
  const startedAt = Date.now();
  const transport = createTechnicalTransport({ directory, requestTimeoutMs: 60, artifactFactory: async options => {
    await delay(100);
    const artifact = await createRequestArtifact(options);
    return { ...artifact, observe: async event => { await delay(100); return artifact.observe(event); } };
  }, fetchImpl: async () => {
    fetchedAt = Date.now(); await delay(10);
    return new Response('{"choices":[{"message":{"content":"ready"},"finish_reason":"stop"}]}', { headers: { 'content-type': 'application/json' } });
  } });
  const response = await transport.fetch('https://neutral.invalid', { body: '{}' });
  assert.match(await response.text(), /ready/);
  assert.ok(fetchedAt - startedAt >= 90, 'local preparation actually exceeded the idle budget');
  const [record] = await transport.flush();
  assert.ok(Math.abs(Date.parse(record.sentAt) - fetchedAt) < 30, 'send timestamp denotes fetch invocation, not queued evidence persistence');
  assert.ok(Date.parse(record.finishedAt) - Date.parse(record.bodyEndedAt) >= 70, 'evidence is fully flushed after body consumption');
  assert.ok(record.preparedAt <= record.sentAt && record.sentAt <= record.responseAt && record.responseAt <= record.firstBodyAt);
  assert.equal(record.textCharacters, 5);
});

function chunkedResponse(chunks, wait = 25, headers = { 'content-type': 'text/event-stream' }) {
  let index = 0;
  return new Response(new ReadableStream({
    async pull(controller) { await delay(wait); if (index < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[index++])); else controller.close(); },
  }), { headers });
}

const upstreamErrorStream = () => [
  { choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'Neutral inspection reasoning.' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning: '' }, finish_reason: 'error' }] },
  { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: 'error' }],
    usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112, cost: 0, completion_tokens_details: { reasoning_tokens: 12 } } },
].map(part => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n';

test('an upstream error finish retains final usage and is not reported as successful transport or reasoning-only output', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-upstream-finish-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const transport = createTechnicalTransport({ directory, fetchImpl: async () => new Response(upstreamErrorStream(), { headers: { 'content-type': 'text/event-stream' } }) });
  const response = await transport.fetch('https://neutral.invalid', { body: '{"stream":true}' });
  await assert.rejects(response.text(), error => error.code === 'MODEL_UPSTREAM_ERROR' && error.finishReason === 'error');
  const [record] = await transport.flush();
  assert.equal(transport.failure().code, 'MODEL_UPSTREAM_ERROR');
  const result = JSON.parse(await readFile(path.join(record.directory, 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'MODEL_UPSTREAM_ERROR');
  assert.equal(result.summary.usage.totalTokens, 112);
  assert.equal(result.summary.finishReason, 'error');
  assert.equal(record.files.includes('transport-1.txt'), false);
});

test('the actual technical SDK preserves an error finish diagnosis even when its only generated tokens were reasoning', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-upstream-sdk-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  let requests = 0;
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the neutral local request without storing it. */ }
    requests++;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(upstreamErrorStream());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await runAdaptation({ project: { id: 'neutral-upstream-error', engine: 'Unity' }, inventory: {}, gameDir: directory,
      workspaceDir: path.join(directory, 'work'), statePath: path.join(directory, 'progress.jsonl'),
      lab: { tryRecipes: async () => null, listTools: async () => [] },
      connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'neutral' } });
    assert.equal(requests, 1, 'diagnosis does not introduce another model request');
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'MODEL_UPSTREAM_ERROR');
    assert.doesNotMatch(result.error.message, /仅返回推理/);
    assert.equal(result.state.requestArtifacts.length, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('slow technical response progress refreshes idle timeout while the total request deadline stays finite', async () => {
  const chunks = Array.from({ length: 8 }, () => 'data: {"choices":[{"delta":{"reasoning_content":"inspect "}}]}\n\n');
  chunks.push('data: {"choices":[{"delta":{"content":"ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const transport = createTechnicalTransport({ requestTimeoutMs: 100, requestTotalTimeoutMs: 1000, fetchImpl: async () => chunkedResponse(chunks) });
  const response = await transport.fetch('https://neutral.invalid', { body: '{"stream":true}' });
  assert.match(await response.text(), /ready/);
  assert.equal(transport.failure(), undefined);
  await transport.flush();
  const bounded = createTechnicalTransport({ requestTimeoutMs: 100, requestTotalTimeoutMs: 140, fetchImpl: async () => chunkedResponse(chunks) });
  const unfinished = await bounded.fetch('https://neutral.invalid', { body: '{"stream":true}' });
  await assert.rejects(unfinished.text(), error => error.code === 'TECHNICAL_REQUEST_TIMEOUT' && error.phase === 'total');
  await bounded.flush();
});

test('header wait, stalled body and explicit cancellation terminate even when a fetch implementation ignores abort', async () => {
  const beforeHeaders = createTechnicalTransport({ requestTimeoutMs: 35, fetchImpl: async () => { await delay(100); return new Response('late'); } });
  await assert.rejects(beforeHeaders.fetch('https://neutral.invalid'), error => error.code === 'TECHNICAL_REQUEST_TIMEOUT' && error.phase === 'headers');
  await beforeHeaders.flush();
  const bodyIdle = createTechnicalTransport({ requestTimeoutMs: 35, fetchImpl: async () => chunkedResponse(['late'], 100) });
  const stalled = await bodyIdle.fetch('https://neutral.invalid');
  await assert.rejects(stalled.text(), error => error.code === 'TECHNICAL_REQUEST_TIMEOUT' && error.phase === 'body-idle');
  await bodyIdle.flush();
  const controller = new AbortController();
  const cancelled = createTechnicalTransport({ signal: controller.signal, fetchImpl: async () => chunkedResponse(['late'], 100) });
  const pending = await cancelled.fetch('https://neutral.invalid');
  const reason = new Error('neutral pause'); controller.abort(reason);
  await assert.rejects(pending.text(), error => error === reason);
  await cancelled.flush();
});

test('technical streaming compatibility reuses successful JSON and retries only an explicit unsupported-stream rejection', async () => {
  const completion = { choices: [{ index: 0, message: { content: 'ready' }, finish_reason: 'stop' }] };
  const requests = [];
  const json = createTechnicalTransport({ fetchImpl: async (_url, input) => { requests.push(JSON.parse(input.body)); return new Response(JSON.stringify(completion), { headers: { 'content-type': 'application/json', 'content-length': '1' } }); } });
  const response = await json.fetch('https://neutral.invalid', { body: '{"stream":true}' });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('content-length'), null);
  assert.match(await response.text(), /"delta":\{"content":"ready"\}/);
  await (await json.fetch('https://neutral.invalid', { body: '{"stream":true}' })).text();
  assert.deepEqual(requests.map(body => body.stream), [true, true], 'successful JSON alone does not disable streaming');
  const fallbacks = [];
  const unsupported = createTechnicalTransport({ fetchImpl: async (_url, input) => {
    const body = JSON.parse(input.body); fallbacks.push(body);
    return body.stream ? new Response('{"error":{"message":"Streaming is not supported"}}', { status: 422 }) : new Response(JSON.stringify(completion), { headers: { 'content-type': 'application/json' } });
  } });
  assert.match(await (await unsupported.fetch('https://neutral.invalid', { body: '{"stream":true,"stream_options":{"include_usage":true}}' })).text(), /ready/);
  // Exactly one compatibility downgrade, never a retry loop. The repeated material is not a
  // specification: the streaming attempt was rejected before it produced any output, so nothing
  // already billed may be re-requested as an independent generation.
  assert.equal(fallbacks.length, 2, 'one downgrade, not an unbounded retry loop');
  assert.equal(fallbacks[0].stream, true);
  assert.equal(fallbacks[1].stream, false); assert.equal(fallbacks[1].stream_options, undefined);
  let failedCalls = 0;
  const disconnected = createTechnicalTransport({ fetchImpl: async () => { failedCalls++; throw new Error('other side closed'); } });
  await assert.rejects(disconnected.fetch('https://neutral.invalid', { body: '{"stream":true}' }), /other side closed/);
  assert.equal(failedCalls, 1);
  let badCalls = 0;
  const invalid = createTechnicalTransport({ fetchImpl: async () => { badCalls++; return new Response('{"error":{"message":"Invalid tool schema"}}', { status: 400 }); } });
  assert.equal((await invalid.fetch('https://neutral.invalid', { body: '{"stream":true}' })).status, 400);
  assert.equal(badCalls, 1);
});

test('confirmed non-streaming capability is scoped to the endpoint, model and transport instance', async () => {
  const attempts = [];
  const options = { fetchImpl: async (url, input) => {
    const body = JSON.parse(input.body);
    attempts.push(body.stream);
    if (body.stream) return new Response('streaming is unsupported', { status: 400 });
    assert.equal(body.stream_options, undefined);
    if (new URL(url).pathname.endsWith('/messages')) {
      return Response.json({ content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn' });
    }
    return Response.json({ choices: [{ message: { content: 'ready' }, finish_reason: 'stop' }] });
  } };
  const transport = createTechnicalTransport(options);
  const send = async (client, endpoint, model) => {
    const body = { model, stream: true, stream_options: { include_usage: true }, messages: [] };
    const response = await client.fetch(`https://cache-fixture.invalid/${endpoint}/chat/completions`, { body: JSON.stringify(body) });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.match(await response.text(), /ready/);
  };
  for (let turn = 0; turn < 3; turn++) await send(transport, 'a', 'first');
  assert.deepEqual(attempts.splice(0), [true, false, false, false]);
  await send(transport, 'b', 'first');
  await send(transport, 'a', 'second');
  await send(transport, 'a', 'first');
  assert.deepEqual(attempts.splice(0), [true, false, true, false, false]);
  await send(createTechnicalTransport(options), 'a', 'first');
  assert.deepEqual(attempts.splice(0), [true, false]);
  const native = createTechnicalTransport({ ...options, connection: { baseUrl: 'https://cache-fixture.invalid/a', protocol: 'anthropic' } });
  await send(native, 'a', 'first');
  await send(native, 'a', 'first');
  assert.deepEqual(attempts, [true, false, false]);
});

test('a failed non-streaming fallback leaves the next turn free to probe', async () => {
  const attempts = [];
  const transport = createTechnicalTransport({ fetchImpl: async (_url, input) => {
    attempts.push(JSON.parse(input.body).stream);
    if (attempts.at(-1)) return new Response('streaming is unsupported', { status: 422 });
    if (attempts.length === 2) return new Response('invalid model', { status: 400 });
    return new Response('incomplete JSON', { headers: { 'content-type': 'application/json' } });
  } });
  const send = () => transport.fetch('https://fallback-failure.invalid', { body: '{"stream":true}' });
  assert.equal(await (await send()).text(), 'invalid model');
  await assert.rejects(send(), SyntaxError);
  await assert.rejects(send(), SyntaxError);
  assert.deepEqual(attempts, [true, false, true, false, true, false]);
});
