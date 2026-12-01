import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listProviderModels } from './model-discovery.mjs';
import { normalizeBaseUrl } from './model-presets.mjs';
import { createService, defaultSettings } from './service.mjs';

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('base URL normalization removes endpoint suffixes and keeps the provider path prefix', () => {
  const withCredentials = new URL('https://model.example.test/v1/models');
  withCredentials.username = 'fixture-user';
  withCredentials.password = 'fixture-password';
  for (const [input, expected] of [
    [' https://api.deepseek.com/// ', 'https://api.deepseek.com'],
    ['http://localhost:11434/v1/chat/completions/', 'http://localhost:11434/v1'],
    ['https://ark.cn-beijing.volces.com/api/v3/models/', 'https://ark.cn-beijing.volces.com/api/v3'],
    ['https://open.bigmodel.cn/api/paas/v4///', 'https://open.bigmodel.cn/api/paas/v4'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1/models', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ['https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['https://model.example.test/v1/models?api-version=stable', 'https://model.example.test/v1?api-version=stable'],
    ['file:///local/path/models', 'file:///local/path/models'],
    [withCredentials.href, withCredentials.href],
    [' missing scheme ', 'missing scheme'],
  ]) assert.equal(normalizeBaseUrl(input), expected);
});

test('models GET handles OpenAI, alternative, and bare arrays with sorting and a keyless localhost request', async t => {
  const requests = [];
  const base = await listen(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    const payload = req.url.includes('/v4/') ? { data: [{ id: ' zeta ' }, { id: 'alpha' }, { id: 'zeta' }, { id: ' ' }, { id: 5 }, null] }
      : req.url.includes('/v3/') ? { models: [{ name: ' gamma ' }, { id: 'beta', name: 'unused' }] }
      : [' omega ', { name: 'omega' }, { id: 'delta' }];
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  assert.deepEqual(await listProviderModels({ baseUrl: ` ${base}/api/paas/v4/chat/completions/ `, apiKey: ' synthetic-fixture-key ' }),
    { ok: true, models: ['alpha', 'zeta'], normalizedBaseUrl: `${base}/api/paas/v4` });
  assert.deepEqual(await listProviderModels({ baseUrl: `${base}/api/v3/models?api-version=stable` }),
    { ok: true, models: ['beta', 'gamma'], normalizedBaseUrl: `${base}/api/v3?api-version=stable` });
  assert.deepEqual(await listProviderModels({ baseUrl: base }), { ok: true, models: ['delta', 'omega'], normalizedBaseUrl: base });
  assert.deepEqual(requests, [
    ['GET', '/api/paas/v4/models', 'Bearer synthetic-fixture-key'], ['GET', '/api/v3/models?api-version=stable', undefined],
    ['GET', '/models', undefined],
  ]);
});

test('model discovery classifies failures and stops at redirects without exposing response credentials', async t => {
  let forwarded = 0;
  const redirectTarget = await listen(t, (_req, res) => { forwarded++; res.end(); });
  const apiKey = 'synthetic-secret-to-redact';
  const base = await listen(t, (req, res) => {
    if (req.url.startsWith('/slow/')) {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{');
      return;
    }
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(302, { location: `${redirectTarget}/models` }).end();
      return;
    }
    if (req.url.startsWith('/invalid/')) {
      res.writeHead(200).end(`Broken payload including ${apiKey}`);
      return;
    }
    const status = Number(req.url.split('/')[1]);
    res.writeHead(status).end(`Debug response includes ${apiKey}`);
  });
  for (const [status, code, category] of [
    [401, 'MODEL_LIST_AUTH', 'authentication'], [403, 'MODEL_LIST_AUTH', 'authentication'],
    [404, 'MODEL_LIST_UNAVAILABLE', 'transport'], [429, 'MODEL_LIST_RATE_LIMIT', 'rate_limit'],
    [302, 'MODEL_LIST_HTTP_ERROR', 'transport'],
  ]) {
    const result = await listProviderModels({ baseUrl: `${base}/${status === 302 ? 'redirect' : status}`, apiKey });
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, status);
    assert.equal(result.code, code);
    assert.equal(result.category, category);
    assert.ok(!JSON.stringify(result).includes(apiKey));
  }
  const timeout = await listProviderModels({ baseUrl: `${base}/slow`, apiKey, signal: AbortSignal.timeout(100) });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.code, 'MODEL_LIST_TIMEOUT');
  assert.equal(timeout.category, 'timeout');
  assert.match(timeout.message, /连接超时/);
  assert.ok(!JSON.stringify(timeout).includes(apiKey));
  const invalid = await listProviderModels({ baseUrl: `${base}/invalid`, apiKey });
  assert.equal(invalid.code, 'MODEL_LIST_INVALID_RESPONSE');
  assert.ok(!JSON.stringify(invalid).includes(apiKey));
  assert.equal((await listProviderModels({ baseUrl: 'file:///test', apiKey })).code, 'MODEL_LIST_INVALID_URL');
  assert.equal(forwarded, 0);
});

test('service model probes reuse saved keys only at the normalized role origin, including after saving and reopening', async t => {
  const requests = [], decryptions = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([url, init.method, init.headers.get('authorization')]);
    return Response.json({ data: [{ id: 'fixture-model' }] });
  });
  const dataDir = await mkdtemp(path.join(tmpdir(), 'pinhao-model-discovery-'));
  const options = { dataDir, worker: async () => ({ engines: [] }), secrets: {
    encrypt: key => `fixture:${key}`,
    decrypt: value => { decryptions.push(value); return value.slice('fixture:'.length); },
  } };
  let service = await createService(options);
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const settings = defaultSettings();
  settings.connection = { baseUrl: 'https://models.example.test/v1/', model: 'fixture', apiKey: 'shared-fixture-key' };
  settings.roles.translation = { useShared: false, connection: {
    baseUrl: 'https://translate.example.test/api', model: 'fixture', apiKey: 'translation-fixture-key',
  } };
  const saved = await service.saveSettings(settings);
  const probes = [
    [{}, 'https://models.example.test/v1/models', 'Bearer shared-fixture-key'],
    [{ baseUrl: ' HTTPS://MODELS.EXAMPLE.TEST:443/v2/chat/completions/ ' }, 'https://models.example.test/v2/models', 'Bearer shared-fixture-key'],
    [{ baseUrl: 'https://other.example.test/v1' }, 'https://other.example.test/v1/models', null],
    [{ baseUrl: 'https://models.example.test:444/v1' }, 'https://models.example.test:444/v1/models', null],
    [{ baseUrl: 'http://models.example.test/v1' }, 'http://models.example.test/v1/models', null],
    [{ baseUrl: settings.connection.baseUrl, apiKey: '' }, 'https://models.example.test/v1/models', null],
    [{ baseUrl: 'https://other.example.test/v1', apiKey: 'new-fixture-key' }, 'https://other.example.test/v1/models', 'Bearer new-fixture-key'],
    [{ role: 'translation' }, 'https://translate.example.test/api/models', 'Bearer translation-fixture-key'],
    [{ role: 'translation', baseUrl: settings.connection.baseUrl }, 'https://models.example.test/v1/models', null],
  ];
  for (const [input, url, expectedAuthorization] of probes) {
    assert.equal((await service.listModels(input)).ok, true);
    assert.deepEqual(requests.at(-1), [url, 'GET', expectedAuthorization]);
  }
  assert.equal((await service.listModels({ baseUrl: 'https://user@models.example.test/v1' })).ok, false);
  assert.equal(requests.length, probes.length);
  assert.deepEqual(decryptions, ['fixture:shared-fixture-key', 'fixture:shared-fixture-key', 'fixture:translation-fixture-key']);

  const changed = await service.saveSettings({ ...saved, connection: { ...saved.connection, baseUrl: 'https://other.example.test/v1/' } });
  assert.equal(changed.connection.hasKey, false);
  await service.close();
  service = await createService(options);
  assert.equal((await service.listModels()).ok, true);
  assert.deepEqual(requests.at(-1), ['https://other.example.test/v1/models', 'GET', null]);
  assert.equal(decryptions.length, 3);
});
