import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createNetworkFixture, fixtureHost, fixtureSse } from './fixtures/network-fixture.mjs';

const execute = promisify(execFile);
const networkModule = new URL('../network.mjs', import.meta.url).href;
const bridgeModule = new URL('../network-bridge.mjs', import.meta.url).href;
const modelNetwork = new URL('../../../../packages/core/model-network.mjs', import.meta.url).href;
const clientModule = new URL('../service-client.mjs', import.meta.url).href;

async function isolated(source) {
  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source], {
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout.trim());
}

function fixtureEnvironment() {
  const overrides = /^(?:https?_proxy|no_proxy|all_proxy|node_options|node_extra_ca_certs|node_tls_reject_unauthorized|electron_run_as_node)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !overrides.test(key)));
}

async function nodeFixture(fixture, source, env = {}) {
  const setup = path.join(fixture.directory, 'setup.mjs');
  const executable = path.join(fixture.directory, 'check.mjs');
  await Promise.all([
    writeFile(setup, `
      import tls from 'node:tls';
      import dns from 'node:dns';
      import { readFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const root = readFileSync(${JSON.stringify(fixture.root)}, 'utf8');
      const systemCertificates = tls.getCACertificates;
      tls.getCACertificates = type => type === 'system' ? [...systemCertificates(type), root] : systemCertificates(type);
      const lookup = dns.lookup;
      dns.lookup = (hostname, options, callback) => hostname === ${JSON.stringify(fixtureHost)}
        ? lookup('127.0.0.1', options, callback) : lookup(hostname, options, callback);
      syncBuiltinESMExports();
    `),
    writeFile(executable, source),
  ]);
  const { stdout } = await execute(process.execPath, ['--import', pathToFileURL(setup).href, executable], {
    env: { ...fixtureEnvironment(), ...env }, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  return JSON.parse(stdout.trim());
}

test('system trust retains existing roots, merges OS roots, and remains idempotent', async () => {
  const result = await isolated(`
    import assert from 'node:assert/strict';
    import * as tls from 'node:tls';
    import { X509Certificate } from 'node:crypto';
    import { configureSystemTrust } from ${JSON.stringify(networkModule)};
    const before = tls.getCACertificates('default');
    const system = tls.getCACertificates('system');
    const identities = certificates => [...new Set(certificates.map(
      certificate => new X509Certificate(certificate).fingerprint256,
    ))].sort();
    const expected = identities([...before, ...system]);
    const environmentBefore = JSON.stringify(process.env);
    await configureSystemTrust();
    const first = tls.getCACertificates('default');
    assert.deepEqual(identities(first), expected);
    assert.equal(first.length, expected.length);
    await configureSystemTrust();
    const second = tls.getCACertificates('default');
    assert.deepEqual(identities(second), identities(first));
    assert.equal(second.length, first.length);
    assert.equal(JSON.stringify(process.env), environmentBefore);
    console.log(JSON.stringify({ existing: identities(before).length, system: system.length, total: first.length }));
  `);
  assert.ok(result.existing > 0);
  assert.ok(result.total >= result.existing);
});

test('desktop main trust enables HTTPS JSON and SSE while rejecting unknown roots and wrong SANs', async t => {
  const fixture = await createNetworkFixture(t);
  const result = await nodeFixture(fixture, `
    import assert from 'node:assert/strict';
    import { configureSystemTrust } from ${JSON.stringify(networkModule)};
    import { fetchModel } from ${JSON.stringify(modelNetwork)};
    const urls = ${JSON.stringify(fixture.urls)};
    await assert.rejects(fetchModel(urls.trusted), error => error.cause.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    configureSystemTrust();
    const json = await fetchModel(urls.trusted);
    assert.equal(json.status, 200);
    assert.equal(json.headers.get('x-request-id'), 'fixture-json');
    assert.deepEqual(await json.json(), { ok: true });
    const sse = await fetchModel(urls.trusted + '/sse');
    assert.equal(sse.status, 200);
    assert.equal(sse.headers.get('content-type'), 'text/event-stream');
    assert.equal(sse.headers.get('x-request-id'), 'fixture-sse');
    assert.equal(await sse.text(), ${JSON.stringify(fixtureSse)});
    const failures = [];
    for (const name of ['unknown', 'wrong']) {
      await assert.rejects(fetchModel(urls[name]), error => { failures.push(error.cause.code); return true; });
    }
    console.log(JSON.stringify(failures));
  `);
  assert.deepEqual(result, ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);
  assert.deepEqual(fixture.requests.map(({ name, url }) => [name, url]), [['trusted', '/'], ['trusted', '/sse']]);
});

test('real service worker uses its own system trust for JSON and SSE and rejects both bad TLS endpoints', async t => {
  const fixture = await createNetworkFixture(t);
  const results = await nodeFixture(fixture, `
    import path from 'node:path';
    import { createServiceClient } from ${JSON.stringify(clientModule)};
    const directory = ${JSON.stringify(fixture.directory)};
    const service = await createServiceClient({ dataDir: path.join(directory, 'workbench'),
      workerOptions: { workerPath: path.join(directory, 'unused.py'), pythonPath: path.join(directory, 'unused.exe') },
      secrets: { encrypt: () => 'sealed-fixture', decrypt: () => 'fixture-key' } });
    try {
      const { settings } = await service.snapshot();
      const results = [];
      for (const [baseUrl, role] of ${JSON.stringify([
        [`${fixture.urls.trusted}/json`, 'technical'], [`${fixture.urls.trusted}/sse`, 'translation'],
        [fixture.urls.unknown, 'technical'], [fixture.urls.wrong, 'technical'],
      ])}) {
        await service.saveSettings({ ...settings, connection: { baseUrl, apiKey: 'fixture-key', model: 'fixture' } });
        results.push(await service.testConnection({ role }));
      }
      console.log(JSON.stringify(results));
    } finally { await service.close(); }
  `);
  assert.deepEqual(results.map(result => result.ok), [true, true, false, false], JSON.stringify(results));
  assert.deepEqual(fixture.requests.map(({ name, url }) => [name, url]), [
    ['trusted', '/json/chat/completions'], ['trusted', '/sse/chat/completions'],
  ]);
});

test('explicit proxy forwards HTTP and tunnels HTTPS with TLS validation, while NO_PROXY and loopback go direct', async t => {
  const fixture = await createNetworkFixture(t);
  const result = await nodeFixture(fixture, `
    import assert from 'node:assert/strict';
    import { configureSystemTrust } from ${JSON.stringify(networkModule)};
    import { fetchModel, setModelSystemFetch } from ${JSON.stringify(modelNetwork)};
    const targets = ${JSON.stringify(fixture.proxyTargets)};
    configureSystemTrust();
    setModelSystemFetch(() => assert.fail('No system/PAC transport should run for this test'));
    const proxied = await fetchModel(targets.trusted + '/sse');
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get('x-request-id'), 'fixture-sse');
    assert.equal(await proxied.text(), ${JSON.stringify(fixtureSse)});
    for (const [target, code] of [[targets.unknown, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'], [targets.wrong, 'ERR_TLS_CERT_ALTNAME_INVALID']]) {
      await assert.rejects(fetchModel(target), error => error.cause.code === code);
    }
    const loopback = await fetchModel(${JSON.stringify(fixture.urls.trusted + '/loopback')});
    assert.deepEqual(await loopback.json(), { ok: true });
    process.env.NO_PROXY = new URL(targets.trusted).host;
    const noProxy = await fetchModel(targets.trusted + '/no-proxy');
    assert.deepEqual(await noProxy.json(), { ok: true });
    const plain = await fetchModel(${JSON.stringify(fixture.plainTarget)});
    assert.deepEqual(await plain.json(), { ok: true });
    console.log(JSON.stringify({ ok: true }));
  `, { HTTP_PROXY: fixture.proxyUrl, HTTPS_PROXY: fixture.proxyUrl });
  assert.equal(result.ok, true);
  assert.deepEqual(fixture.tunnels, Object.values(fixture.proxyTargets).map(url => new URL(url).host));
  assert.deepEqual(fixture.proxyRequests, [fixture.plainTarget + '/']);
  assert.deepEqual(fixture.requests.map(({ name, url }) => [name, url]), [
    ['trusted', '/sse'], ['trusted', '/loopback'], ['trusted', '/no-proxy'], ['plain', '/'],
  ]);
});

test('real Electron PAC forwards only the chosen route, returns manual redirects and cancels the live body', {
  skip: process.platform !== 'win32', timeout: 45_000,
}, async t => {
  const fixture = await createNetworkFixture(t);
  const { default: electron } = await import('electron');
  const entry = path.join(fixture.directory, 'check.mjs');
  const redirect = `${fixture.plainTarget}/redirect?to=${encodeURIComponent(fixture.urls.trusted)}`;
  await Promise.all([
    writeFile(path.join(fixture.directory, 'package.json'), JSON.stringify({ name: 'pinhao-network-test', type: 'module', main: 'check.mjs' })),
    writeFile(entry, `
      import assert from 'node:assert/strict';
      import { MessageChannel } from 'node:worker_threads';
      import path from 'node:path';
      import { app, net, session } from 'electron';
      import { configureSystemTrust, createDesktopProviderFetch } from ${JSON.stringify(networkModule)};
      import { attachProviderFetch, createWorkerProviderFetch } from ${JSON.stringify(bridgeModule)};
      import { createServiceClient } from ${JSON.stringify(clientModule)};
      import { fetchModel } from ${JSON.stringify(modelNetwork)};
      const directory = ${JSON.stringify(fixture.directory)};
      const urls = ${JSON.stringify(fixture.urls)};
      app.setPath('userData', path.join(directory, 'profile'));
      app.commandLine.appendSwitch('disable-background-networking');
      void app.whenReady().then(async () => {
        configureSystemTrust();
        const jsonDirect = await fetchModel(urls.trusted + '/json');
        assert.equal(jsonDirect.headers.get('x-request-id'), 'fixture-json');
        assert.deepEqual(await jsonDirect.json(), { ok: true });
        const sseDirect = await fetchModel(urls.trusted + '/sse');
        assert.equal(sseDirect.headers.get('x-request-id'), 'fixture-sse');
        assert.equal(await sseDirect.text(), ${JSON.stringify(fixtureSse)});
        for (const [url, code] of [[urls.unknown, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'], [urls.wrong, 'ERR_TLS_CERT_ALTNAME_INVALID']]) {
          await assert.rejects(fetchModel(url), error => error.cause.code === code);
        }
        const network = session.fromPartition('network-fixture');
        await network.setProxy({ mode: 'pac_script', pacScript: ${JSON.stringify(fixture.pacUrl)} });
        const adapter = createDesktopProviderFetch(network, net.request);
        const { port1, port2 } = new MessageChannel();
        attachProviderFetch(port1, adapter);
        const send = createWorkerProviderFetch(port2);
        const target = ${JSON.stringify(fixture.plainTarget)};
        assert.equal(await network.resolveProxy(target + '/direct'), 'DIRECT');
        assert.equal(await send(target + '/direct'), undefined);
        const json = await send(target);
        assert.equal(json.status, 200);
        assert.equal(json.headers.get('x-request-id'), 'fixture-json');
        assert.deepEqual(await json.json(), { ok: true });
        const manual = await send(${JSON.stringify(redirect)}, { headers: { authorization: 'Bearer fixture-key' } });
        assert.equal(manual.status, 307);
        assert.equal(manual.headers.get('location'), ${JSON.stringify(fixture.urls.trusted)});
        await assert.rejects(send(${JSON.stringify(fixture.proxyTargets.unknown)}), /CERT_AUTHORITY_INVALID/);
        const controller = new AbortController();
        const streaming = await send(target + '/hold', { signal: controller.signal });
        const reader = streaming.body.getReader();
        assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"ok":true}\\n\\n');
        controller.abort(new Error('fixture cancelled stream'));
        await assert.rejects(reader.read(), /fixture cancelled stream/);
        port1.close();
        port2.close();
        const service = await createServiceClient({ dataDir: path.join(directory, 'workbench'), providerFetch: adapter,
          workerOptions: { workerPath: path.join(directory, 'unused.py'), pythonPath: path.join(directory, 'unused.exe') },
          secrets: { encrypt: () => 'sealed-fixture', decrypt: () => 'fixture-key' } });
        try {
          const { settings } = await service.snapshot();
          for (const [baseUrl, role, ok] of [[target + '/json', 'technical', true], [target + '/sse', 'translation', true],
            [urls.trusted + '/json', 'technical', true], [urls.trusted + '/sse', 'translation', true],
            [urls.unknown, 'technical', false], [urls.wrong, 'technical', false]]) {
            await service.saveSettings({ ...settings, connection: { baseUrl, apiKey: 'fixture-key', model: 'fixture' } });
            const probe = await service.testConnection({ role });
            assert.equal(probe.ok, ok, JSON.stringify(probe));
          }
        } finally { await service.close(); }
        process.stdout.write('ok\\n', () => app.exit(0));
      }).catch(error => {
        process.stderr.write(error.stack + '\\n', () => app.exit(1));
      });
    `),
  ]);
  const { stdout } = await execute(electron, [fixture.directory], {
    env: { ...fixtureEnvironment(), NODE_EXTRA_CA_CERTS: fixture.root }, timeout: 30_000, windowsHide: true,
  });
  assert.equal(stdout.trim(), 'ok');
  assert.deepEqual(fixture.proxyRequests, [fixture.plainTarget + '/', redirect, ...['/hold', '/json/chat/completions', '/sse/chat/completions']
    .map(suffix => fixture.plainTarget + suffix)]);
  assert.ok(fixture.tunnels.includes(new URL(fixture.proxyTargets.unknown).host));
  assert.deepEqual(fixture.requests.map(({ name, url, authorization }) => [name, new URL(url, fixture.plainTarget).pathname, authorization]), [
    ['trusted', '/json', undefined], ['trusted', '/sse', undefined],
    ['plain', '/', undefined], ['plain', '/redirect', 'Bearer fixture-key'], ['plain', '/hold', undefined],
    ['plain', '/json/chat/completions', 'Bearer fixture-key'], ['plain', '/sse/chat/completions', 'Bearer fixture-key'],
    ['trusted', '/json/chat/completions', 'Bearer fixture-key'], ['trusted', '/sse/chat/completions', 'Bearer fixture-key'],
  ]);
  for (let retry = 0; retry < 50 && !fixture.closed.length; retry++) await delay(20);
  assert.deepEqual(fixture.closed, ['/hold']);
});
