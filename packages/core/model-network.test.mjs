import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { createNetworkFixture, fixtureUsage } from '../../apps/desktop/electron/tests/fixtures/network-fixture.mjs';
import { sha256 } from '../exchange/index.mjs';
import { fetchModel, isObservedModelPreWriteFailure, setModelSystemFetch, shouldBypassProxy, validateModelTarget } from './model-network.mjs';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';

test('model network validates the configured origin and matches bypass rules with host and port boundaries', () => {
  const base = 'https://model.example.test:2443/v1';
  const target = validateModelTarget(`${base}/chat/completions`, base);
  for (const invalid of ['file:///model', 'https://user@example.test', 'https://other.test:2443/v1', 'https://model.example.test/v1']) {
    assert.throws(() => validateModelTarget(invalid, base), /模型 API 地址无效/);
  }
  assert.equal(shouldBypassProxy(target, { NO_PROXY: '.example.test:2443' }), true);
  assert.equal(shouldBypassProxy(target, { NO_PROXY: 'example.test:2443' }), false);
  assert.equal(shouldBypassProxy(target, { NO_PROXY: '*.example.test:443' }), false);
  assert.equal(shouldBypassProxy(new URL('https://notexample.test'), { NO_PROXY: '.example.test' }), false);
  assert.equal(shouldBypassProxy(new URL('https://192.168.5.6'), { NO_PROXY: '192.168.5.3-192.168.5.8' }), true);
  assert.equal(shouldBypassProxy(new URL('https://example.test'), { NO_PROXY: '*' }), true);
  for (const loopback of ['127.42.0.5', '[::1]', '[::ffff:127.1.2.3]', 'model.localhost.']) {
    assert.equal(shouldBypassProxy(new URL(`http://${loopback}`), {}), true);
  }
});

function proxyEnvironment(t, values) {
  const prior = Object.keys(values).map(name => [name, process.env[name]]);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
}

test('a TLS handshake deadline cannot produce a pre-write proof', { timeout: 10_000 }, async t => {
  let socket;
  const server = createServer(connection => { socket = connection; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { socket?.destroy(); await new Promise(resolve => server.close(resolve)); });
  const controller = new AbortController(), proofs = [];
  const rejected = assert.rejects(fetchModel(`https://127.0.0.1:${server.address().port}`,
    { method: 'POST', body: '{}', signal: controller.signal },
    { requestId: 'held-handshake', sendIndex: 1, onPreWriteFailure: proof => proofs.push(proof) }),
  { name: 'TimeoutError' });
  await once(server, 'connection');
  controller.abort(new DOMException('The TLS handshake deadline expired', 'TimeoutError'));
  await rejected;
  assert.deepEqual(proofs, []);
});

test('a mixed connection failure does not inherit a provable refusal from its first address', async t => {
  const refused = Object.assign(new Error('First address refused'), { code: 'ECONNREFUSED' });
  const timeout = Object.assign(new Error('Second address timed out'), { code: 'ETIMEDOUT' });
  const aggregate = Object.assign(new AggregateError([refused, timeout]), { code: refused.code });
  t.mock.method(dns, 'lookup', (_name, _options, callback) => queueMicrotask(() => callback(aggregate)));
  const proofs = [];
  await assert.rejects(fetchModel('http://mixed-addresses.localhost/chat', { method: 'POST', body: '{}' },
    { requestId: 'mixed-addresses', sendIndex: 1, onPreWriteFailure: proof => proofs.push(proof) }),
  error => error.cause === aggregate);
  assert.deepEqual(proofs, []);
});

test('an isolated HTTP proxy connection refusal settles only the bound send', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const proxy = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  proxyEnvironment(t, { http_proxy: proxy, HTTP_PROXY: proxy, no_proxy: '', NO_PROXY: '' });
  const proofs = [];
  await assert.rejects(fetchModel('http://pinhao-proxy-fixture.test/chat', { method: 'POST', body: '{}' },
    { requestId: 'proxy-forward', sendIndex: 3, onPreWriteFailure: proof => proofs.push(proof) }),
  error => error.cause?.code === 'ECONNREFUSED');
  assert.deepEqual(proofs, [{ requestId: 'proxy-forward', sendIndex: 3, stage: 'tcp', code: 'ECONNREFUSED' }]);
  assert.equal(isObservedModelPreWriteFailure(proofs[0]), true);
  assert.equal(isObservedModelPreWriteFailure({ ...proofs[0] }), false);
});

test('an opaque system transport that declines leaves its subsequent direct connection failure unresolved', async t => {
  proxyEnvironment(t, { http_proxy: undefined, HTTP_PROXY: undefined, all_proxy: undefined, ALL_PROXY: undefined,
    no_proxy: '', NO_PROXY: '' });
  const hostname = 'pinhao-system-fixture.test';
  t.mock.method(dns, 'lookup', (name, _options, callback) => {
    assert.equal(name, hostname);
    queueMicrotask(() => callback(Object.assign(new Error('No fixture record'), { code: 'ENOTFOUND' })));
  });
  let uses = 0;
  setModelSystemFetch(() => { uses++; });
  t.after(() => setModelSystemFetch(undefined));
  const proofs = [];
  await assert.rejects(fetchModel(`http://${hostname}/chat`, { method: 'POST', body: '{}' },
    { requestId: 'system-fallback', sendIndex: 1, onPreWriteFailure: proof => proofs.push(proof) }),
  error => error.cause?.code === 'ENOTFOUND');
  assert.equal(uses, 1);
  assert.deepEqual(proofs, []);
});

test('a controlled HTTPS proxy sends one SSE translation and its receipts survive reopening', { timeout: 30_000 }, async t => {
  const fixture = await createNetworkFixture(t);
  const defaults = getCACertificates('default');
  setDefaultCACertificates([...defaults, await readFile(fixture.root, 'utf8')]);
  t.after(() => setDefaultCACertificates(defaults));
  proxyEnvironment(t, { https_proxy: fixture.proxyUrl, HTTPS_PROXY: fixture.proxyUrl, no_proxy: '', NO_PROXY: '' });

  const gameDir = path.join(fixture.directory, 'game');
  const dataDir = path.join(fixture.directory, 'data');
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), 'A lantern shines.');
  const units = [{ id: 'lantern', kind: 'dialogue', source: 'A lantern shines.', tokens: [], context: { file: 'dialogue.json', event: 1, page: 0 } }];
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: 'MZ' };
    if (command === 'extract') return { units, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(units) };
    if (command === 'validate' || command === 'roundtrip') return { ok: true };
    if (command === 'build' || command === 'assemble') {
      await mkdir(args.outputDir, { recursive: true });
      return { buildDir: args.outputDir, outputDir: args.outputDir };
    }
    throw new Error(`Unexpected fixture operation ${command}`);
  };
  const service = await createService({ dataDir, scriptTools: null, worker });
  try {
    const settings = defaultSettings();
    settings.connection = { ...settings.connection, baseUrl: `${fixture.proxyTargets.trusted}/sse`, model: 'network-fixture' };
    await service.saveSettings(settings);
    const { id: projectId } = await service.beginProject({ gameDir, sourceLanguage: 'en' });
    await waitForProject(service, projectId, 'ready');
    await service.startProject({ projectId, mode: 'translation' });
    const complete = await waitForProject(service, projectId, 'completed');
    assert.equal(complete.translated, 1);
    await service.close();

    const reopened = createStore(dataDir);
    try {
      assert.equal(reopened.units(projectId)[0].translation, '连接正常');
      assert.equal(reopened.textRequestUsage(projectId).total.httpAttempts, 1);
      const entry = reopened.one('projects', projectId);
      const database = new DatabaseSync(path.join(entry.workspaceDir, 'pinhao.sqlite'), { readOnly: true });
      try {
        const [row] = database.prepare('SELECT body FROM text_request_ledger WHERE project_id=?').all(projectId);
        const ledger = JSON.parse(row.body);
        assert.equal(ledger.sends[1].headers, true);
        assert.equal(ledger.sends[1].statusCode, 200);
        assert.equal(ledger.usage.totalTokens, fixtureUsage.total_tokens);
      } finally { database.close(); }
    } finally { reopened.close(); }
    assert.deepEqual(fixture.requests.map(({ method, url }) => [method, url]), [['POST', '/sse/chat/completions']]);
    assert.deepEqual(fixture.tunnels, [new URL(fixture.proxyTargets.trusted).host]);
    assert.equal(await readFile(path.join(gameDir, 'original.txt'), 'utf8'), 'A lantern shines.');
  } finally { await service.close(); }
});

async function waitForProject(service, projectId, status) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const project = await service.getProject({ projectId });
    if (project.status === status && !project.runtime.active) return project;
    assert.ok(!['failed', 'paused'].includes(project.status), project.lastError);
    await delay(20);
  }
  assert.fail(`Project did not reach ${status}`);
}
