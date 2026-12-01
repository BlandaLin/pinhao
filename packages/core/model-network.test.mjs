import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { createNetworkFixture, fixtureUsage } from '../../apps/desktop/electron/tests/fixtures/network-fixture.mjs';
import { sha256 } from '../exchange/index.mjs';
import { shouldBypassProxy, validateModelTarget } from './model-network.mjs';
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

test('a controlled HTTPS proxy sends one SSE translation and its receipts survive reopening', { timeout: 30_000 }, async t => {
  const fixture = await createNetworkFixture(t);
  const defaults = getCACertificates('default');
  setDefaultCACertificates([...defaults, await readFile(fixture.root, 'utf8')]);
  t.after(() => setDefaultCACertificates(defaults));
  const proxyVars = ['https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY'];
  const previous = proxyVars.map(name => [name, process.env[name]]);
  process.env.https_proxy = process.env.HTTPS_PROXY = fixture.proxyUrl;
  process.env.no_proxy = process.env.NO_PROXY = '';
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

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
