import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { decodeTextResponse } from './text-wire.mjs';
import { parseTextBlocks } from './text-blocks.mjs';

function successfulProbe({ wire }) {
  if (!wire) return { records: [] };
  const ref = wire.state.entries.find(([, id]) => id === wire.targetIds[0])[0];
  const raw = wire.review ? '[完成]\n' : `[${ref}]\n连接正常\n[完成]\n`;
  return decodeTextResponse(parseTextBlocks(raw, { finishReason: 'stop', review: wire.review }), wire);
}

test('connection tests retain safe HTTP classification and retry guidance without leaking credentials', async t => {
  const parent = path.resolve('local', 'connection-test-fixtures');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'structured-'));
  let failure;
  const service = await createService({ dataDir: directory,
    worker: async () => ({ engines: [] }),
    secrets: { encrypt: key => `fixture:${key}`, decrypt: value => value.slice(8) },
    provider: async () => { throw failure; },
  });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  const settings = defaultSettings(), key = 'neutral-private-connection-fixture';
  settings.connection = { baseUrl: 'http://127.0.0.1:1', model: 'fixture', apiKey: key };
  await service.saveSettings(settings);
  failure = Object.assign(new Error('User not found. ' + key), { statusCode: 401, category: 'authentication' });
  const auth = await service.testConnection();
  assert.equal(auth.statusCode, 401); assert.equal(auth.category, 'authentication');
  assert.ok(!JSON.stringify(auth).includes(key));
  failure = Object.assign(new Error('Please wait.'), { statusCode: 429, category: 'rate_limit', retryAfterMs: 2100 });
  const limited = await service.testConnection();
  assert.equal(limited.retryAfterMs, 2100); assert.equal(limited.category, 'rate_limit');
  failure = new DOMException('The operation timed out.', 'TimeoutError');
  assert.equal((await service.testConnection()).category, 'timeout');
});

test('testing the shared connection uses its own settings when translation has a separate provider', async t => {
  const parent = path.resolve('local', 'connection-test-fixtures');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'case-'));
  const requests = [];
  const service = await createService({ dataDir: directory,
    worker: async command => { assert.equal(command, 'catalog'); return { engines: [] }; },
    secrets: { encrypt: key => `fixture:${key}`, decrypt: value => value.slice(8) },
    provider: async input => { requests.push(input); return successfulProbe(input); },
  });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(directory), parent);
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const settings = defaultSettings();
  settings.connection = { baseUrl: 'http://127.0.0.1:1/shared', model: 'shared-fixture', apiKey: 'shared-fixture-key' };
  settings.roles.translation = { useShared: false, connection: { baseUrl: 'http://127.0.0.1:1/translation', model: 'translation-fixture', apiKey: 'translation-fixture-key' } };
  await service.saveSettings(settings);
  assert.equal((await service.testConnection({ role: 'shared' })).ok, true);
  assert.equal((await service.testConnection({ role: 'translation' })).ok, true);
  assert.deepEqual(requests.map(request => [request.connection.baseUrl, request.connection.model, request.connection.apiKey]), [
    ['http://127.0.0.1:1/shared', 'shared-fixture', 'shared-fixture-key'],
    ['http://127.0.0.1:1/translation', 'translation-fixture', 'translation-fixture-key'],
  ]);
  assert.ok(requests.every(request => request.role === 'translation'), 'Transport receives a valid task role for either connection');
});

test('reasoning choices persist across restart, follow shared roles and remain independent of saved keys', async t => {
  const parent = path.resolve('local', 'connection-test-fixtures');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'reasoning-')), requests = [];
  const options = { dataDir: directory, worker: async () => ({ engines: [] }),
    secrets: { encrypt: key => `fixture:${key}`, decrypt: value => value.slice(8) },
    provider: async input => { requests.push(input); return successfulProbe(input); } };
  let service = await createService(options);
  t.after(async () => { await service.close(); assert.equal(path.dirname(directory), parent); await rm(directory, { recursive: true, force: true }); });
  const settings = defaultSettings();
  settings.connection = { baseUrl: 'https://openrouter.ai/api/v1', model: 'neutral-shared', reasoning: 'disabled', apiKey: 'neutral-private-key' };
  settings.roles.technical = { useShared: false, connection: { baseUrl: 'https://api.deepseek.com/v1', model: 'neutral-technical', reasoning: 'enabled' } };
  const saved = await service.saveSettings(settings);
  assert.equal(saved.connection.reasoning, 'disabled'); assert.equal(saved.connection.apiKey, undefined); assert.equal(saved.connection.hasKey, true);
  await service.close(); service = await createService(options);
  const restored = (await service.snapshot()).settings;
  assert.equal(restored.connection.reasoning, 'disabled'); assert.equal(restored.roles.technical.connection.reasoning, 'enabled');
  for (const role of ['shared', 'translation', 'proofreading', 'technical']) assert.equal((await service.testConnection({ role })).ok, true);
  assert.deepEqual(requests.map(input => input.connection.reasoning), ['disabled', 'disabled', 'disabled', 'enabled']);
  assert.deepEqual(requests.map(input => input.connection.model), ['neutral-shared', 'neutral-shared', 'neutral-shared', 'neutral-technical']);
  assert.equal(requests[0].connection.apiKey, 'neutral-private-key');
  await assert.rejects(service.saveSettings({ ...restored, connection: { ...restored.connection, baseUrl: 'http://127.0.0.1/v1' } }), { code: 'MODEL_REASONING_UNSUPPORTED' });
  assert.equal((await service.snapshot()).settings.connection.baseUrl, restored.connection.baseUrl, 'Invalid overrides must not partly replace saved settings');
  const automatic = await service.saveSettings({ ...restored, connection: { ...restored.connection, reasoning: 'auto' } });
  assert.equal(automatic.connection.reasoning, undefined); assert.equal(automatic.connection.hasKey, true);
});

test('model capacity persists through settings and reaches the selected technical connection', async t => {
  const parent = path.resolve('local', 'connection-test-fixtures');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'capacity-')), requests = [];
  const options = { dataDir: directory, worker: async () => ({ engines: [] }),
    provider: async input => { requests.push(input.connection); return successfulProbe(input); } };
  let service = await createService(options);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  const settings = defaultSettings();
  settings.connection = { baseUrl: 'http://127.0.0.1:1/v1', model: 'shared', contextWindow: 65536, maxOutputTokens: 8192 };
  settings.roles.technical = { useShared: false, connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'technical', contextWindow: 32768, maxOutputTokens: 2048 } };
  await service.saveSettings(settings); await service.close(); service = await createService(options);
  const restored = (await service.snapshot()).settings;
  assert.equal(restored.connection.contextWindow, 65536);
  assert.equal((await service.testConnection({ role: 'shared' })).ok, true);
  assert.equal((await service.testConnection({ role: 'technical' })).ok, true);
  assert.deepEqual(requests.map(c => [c.contextWindow, c.maxOutputTokens]), [[65536, 8192], [32768, 2048]]);
  await assert.rejects(service.saveSettings({ ...restored, connection: { ...restored.connection, contextWindow: -1 } }), /正整数/);
  const cleared = await service.saveSettings({ ...restored, connection: { ...restored.connection, contextWindow: undefined, maxOutputTokens: undefined } });
  assert.equal(cleared.connection.contextWindow, undefined); assert.equal(cleared.connection.maxOutputTokens, undefined);
});

test('connection probe remembers a model-specific low fallback and restores its protocol settings after restart', async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push([body.model, body.reasoning_effort, request.headers.authorization]);
    response.setHeader('content-type', 'application/json');
    if (body.model === 'mandatory-reasoning' && body.reasoning_effort === 'none') {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { param: 'reasoning_effort', message: "Invalid value 'none' for reasoning_effort. Supported values: 'low', 'medium', 'high'." } }));
      return;
    }
    if (body.model === 'no-reasoning-control' && body.reasoning_effort !== undefined) {
      response.statusCode = 422;
      response.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }));
      return;
    }
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"records":[]}' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const parent = path.resolve('local', 'connection-test-fixtures'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'reasoning-fallback-'));
  const options = { dataDir: directory, worker: async () => ({ engines: [] }) };
  let service = await createService(options);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const settings = await service.saveSettings({ ...defaultSettings(), connection: {
    baseUrl: `${baseUrl}/chat/completions/`, model: 'mandatory-reasoning', reasoning: 'disabled',
    presetId: 'vllm', protocol: 'openai-compatible', reasoningProtocol: 'reasoning-effort',
  } });
  assert.equal(settings.connection.baseUrl, baseUrl);
  assert.match((await service.testConnection({ role: 'technical' })).note, /最低推理/);
  await service.close(); service = await createService(options);
  const restored = (await service.snapshot()).settings;
  assert.deepEqual(restored.connection, settings.connection);
  assert.equal(restored.connection.reasoningProtocol, 'reasoning-effort');
  assert.equal(restored.connection.protocol, 'openai-compatible');
  assert.equal(restored.connection.presetId, 'vllm');
  const probe = await service.testConnection({ role: 'technical' });
  assert.equal(probe.ok, true);
  assert.match(probe.note, /最低推理/);
  await service.saveSettings({ ...restored, connection: { ...restored.connection, model: 'other-model' } });
  const other = await service.testConnection({ role: 'technical' });
  assert.equal(other.ok, true);
  assert.equal(other.note, undefined);
  await service.saveSettings({ ...restored, connection: { ...restored.connection, model: 'no-reasoning-control', reasoning: 'enabled' } });
  const defaultMode = await service.testConnection({ role: 'technical' });
  assert.equal(defaultMode.ok, true);
  assert.match(defaultMode.note, /模型默认/);
  assert.deepEqual(requests, [
    ['mandatory-reasoning', 'none', undefined], ['mandatory-reasoning', 'low', undefined],
    ['mandatory-reasoning', 'low', undefined], ['other-model', 'none', undefined],
    ['no-reasoning-control', 'medium', undefined], ['no-reasoning-control', undefined, undefined],
  ]);
});

test('Anthropic native connection tests exercise the short text wire before and after reopening settings', async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: request.url, headers: request.headers, body });
    const system = body.system[0].text;
    const text = system.includes('逐条校对现译') ? '[完成]\n'
      : system.includes('短文字连接测试') ? '[u1]\n连接正常\n[完成]\n' : '{"records":[]}';
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      type: 'message', id: 'msg_probe', role: 'assistant', model: body.model,
      content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const parent = path.resolve('local', 'connection-test-fixtures'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'anthropic-'));
  const options = { dataDir: directory, worker: async () => ({ engines: [] }), secrets: {
    encrypt: () => 'encrypted-anthropic-fixture', decrypt: value => {
      assert.equal(value, 'encrypted-anthropic-fixture'); return 'anthropic-fixture-key';
    },
  } };
  let service = await createService(options);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/relay/v1`;
  const settings = await service.saveSettings({ ...defaultSettings(), connection: {
    baseUrl: `${baseUrl}/messages/`, model: 'claude-sonnet-4-6', protocol: 'anthropic', reasoning: 'minimal', apiKey: 'anthropic-fixture-key',
  } });
  assert.deepEqual(settings.connection, { baseUrl, model: 'claude-sonnet-4-6', protocol: 'anthropic', reasoning: 'minimal', hasKey: true });
  assert.equal((await service.testConnection({ role: 'shared' })).ok, true);
  await service.close(); service = await createService(options);
  assert.deepEqual((await service.snapshot()).settings.connection, settings.connection);
  for (const role of ['translation', 'proofreading', 'technical']) assert.equal((await service.testConnection({ role })).ok, true, role);
  assert.equal(requests.length, 4);
  for (const { url, headers, body } of requests) {
    assert.equal(url, '/relay/v1/messages');
    assert.equal(headers['x-api-key'], 'anthropic-fixture-key');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.equal(headers.authorization, undefined);
    assert.equal(body.model, 'claude-sonnet-4-6');
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.deepEqual(body.output_config, { effort: 'low' });
    assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  }
  const inferred = await service.saveSettings({ ...settings, connection: { model: 'claude-sonnet-4-6', baseUrl: 'https://api.anthropic.com/v1/messages' } });
  assert.equal(inferred.connection.protocol, 'anthropic');
  assert.equal(inferred.connection.hasKey, false);
  await assert.rejects(service.saveSettings({ ...inferred, connection: { ...inferred.connection, protocol: 'invalid' } }), /协议不受支持/);
  assert.deepEqual((await service.snapshot()).settings.connection, inferred.connection);
});

test('text connection probes exercise one real short-tag target and explicit review coverage without changing technical JSON', async t => {
  const parent = path.resolve('local', 'connection-test-fixtures'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'protocol-')), requests = [];
  let invalid, failure;
  const service = await createService({ dataDir: directory, worker: async () => ({ engines: [] }),
    provider: async input => { requests.push(input); if (failure) throw failure; return invalid ?? successfulProbe(input); } });
  t.after(async () => { await service.close(); assert.equal(path.dirname(directory), parent);
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  await service.saveSettings({ ...defaultSettings(), connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'neutral-probe' } });
  for (const role of ['shared', 'translation', 'proofreading', 'technical']) {
    assert.equal((await service.testConnection({ role })).ok, true, role);
  }
  for (const input of requests.slice(0, 3)) {
    assert.deepEqual(input.wire.targetIds, ['connection-probe']);
    assert.equal(input.wire.payload.units.length, 1); assert.ok(input.wire.payload.units[0].source.length < 100);
    assert.ok(input.prompt.includes('[u1]')); assert.ok(!input.prompt.includes('"records":[]'));
    assert.ok(!input.prompt.includes('只交正文'), 'The probe and production share the same mandatory marker contract');
    assert.ok(input.prompt.includes(input.wire.review ? '没有修改时只返回完成标记' : '不能只返回译文而省略标记'));
  }
  assert.equal(requests[2].wire.review, true); assert.ok(`${requests[2].system}\n${requests[2].prompt}`.includes('[完成]'));
  assert.equal(requests[3].wire, undefined); assert.ok(requests[3].system.includes('"records":[]'));
  invalid = { records: [{ id: 'wrong-target', translation: '连接正常' }] };
  const wrongTarget = await service.testConnection({ role: 'translation' });
  assert.equal(wrongTarget.ok, false, 'A translated unrelated ID does not validate this wire');
  assert.equal(wrongTarget.code, 'INVALID_RESPONSE'); assert.equal(wrongTarget.category, 'response_structure');
  invalid = { records: [{ id: 'connection-probe', translation: '' }] };
  assert.equal((await service.testConnection({ role: 'translation' })).ok, false, 'An empty probe is not a valid text reply');
  invalid = { records: [], review: { protocol: 'pinhao-review-1', reviewedIds: [], edits: [], issues: [] } };
  assert.equal((await service.testConnection({ role: 'proofreading' })).ok, false, 'Review must explicitly cover the probe target');
  invalid = undefined;
  failure = Object.assign(new Error('没有找到合法文字协议区。'), { code: 'INVALID_RESPONSE' });
  const missingFrame = await service.testConnection({ role: 'translation' });
  assert.equal(missingFrame.category, 'response_structure'); assert.equal(missingFrame.code, 'INVALID_RESPONSE');
});
