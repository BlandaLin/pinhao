import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { builtinFonts } from '../apps/desktop/electron/fonts.mjs';
import { createNetworkFixture } from '../apps/desktop/electron/tests/fixtures/network-fixture.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const { scripts } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

function nodeArgs(script, entry) {
  const [node, flag, file, ...other] = scripts[script].split(' ');
  assert.deepEqual([node, flag, file, other], ['node', '--use-system-ca', entry, []]);
  return [flag, file];
}

const checkStartupTrust = `
  import assert from 'node:assert/strict';
  import { getCACertificates } from 'node:tls';
  const defaults = new Set(getCACertificates('default'));
  assert.ok(getCACertificates('bundled').every(certificate => defaults.has(certificate)));
  assert.ok(getCACertificates('system').every(certificate => defaults.has(certificate)));
`;
const startupCheck = `data:text/javascript,${encodeURIComponent(checkStartupTrust)}`;

function nodeEnvironment(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|NODE_USE_ENV_PROXY|NODE_TLS_REJECT_UNAUTHORIZED|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(name)));
  return { ...env, ...overrides };
}

test('technical evaluator and resource CLI launch with Node system trust', async () => {
  const [flag, file] = nodeArgs('eval:technical', 'scripts/eval-technical.mjs');
  const { stdout } = await execute(process.execPath, [flag, '--import', startupCheck, file, 'help'],
    { cwd: root, env: nodeEnvironment(), windowsHide: true, timeout: 15_000 });
  assert.match(stdout, /Technical Agent evaluation/);
  nodeArgs('prepare:tools', 'scripts/prepare-tools.mjs');
  nodeArgs('prepare:runtime', 'scripts/prepare-runtime.mjs');
});

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startDevServer(t, fixture) {
  const [flag, file] = nodeArgs('dev', 'apps/desktop/electron/dev-server.mjs');
  const port = await availablePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pinhao-cli-test-'));
  const child = spawn(process.execPath, [flag, '--import', startupCheck, file], {
    cwd: root, env: nodeEnvironment({ PORT: String(port), PINHAO_DATA_DIR: dataDir, NODE_EXTRA_CA_CERTS: fixture.root,
      HTTPS_PROXY: fixture.proxyUrl, NO_PROXY: '127.0.0.1' }),
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  t.after(async () => { child.kill(); await exited; await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); });
  let output = '';
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error(`Development server did not start. ${output}`));
      timeout = setTimeout(fail, 15_000);
      child.once('error', reject);
      child.once('close', fail);
      child.stderr.on('data', chunk => { output += chunk; });
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes(`http://127.0.0.1:${port}/`)) resolve();
      });
    });
  } finally { clearTimeout(timeout); }
  return async (method, input) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(25_000),
    });
    const result = await response.json();
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.result;
  };
}

test('Node development CLI preserves trusted proxied SSE and direct JSON, rejecting unknown CA and wrong hostname', async t => {
  // The real dev entry requires the complete, checksum-verified product font set.
  const fonts = path.join(root, 'local/runtime/fonts');
  try {
    await Promise.all(builtinFonts.flatMap(({ file, licenseFile }) => [file, licenseFile].map(name => access(path.join(fonts, name)))));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return t.skip('The development CLI requires product fonts from npm run prepare:tools.');
  }
  const fixture = await createNetworkFixture(t);
  const api = await startDevServer(t, fixture);
  const { settings } = await api('snapshot', {});
  const probe = async (baseUrl, role) => {
    await api('saveSettings', { ...settings, connection: { baseUrl, model: 'local-cli-fixture', apiKey: 'local-cli-fixture' } });
    return api('testConnection', { role });
  };
  for (const [baseUrl, role] of [[`${fixture.proxyTargets.trusted}/sse`, 'translation'], [`${fixture.urls.trusted}/json`, 'technical']]) {
    const receipt = await probe(baseUrl, role);
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
  }
  for (const name of ['unknown', 'wrong']) {
    const receipt = await probe(`${fixture.urls[name]}/sse`, 'translation');
    assert.equal(receipt.ok, false, JSON.stringify(receipt));
    assert.equal(receipt.category, 'transport', JSON.stringify(receipt));
  }
  assert.deepEqual(fixture.requests.map(({ name, url }) => [name, url]), [
    ['trusted', '/sse/chat/completions'], ['trusted', '/json/chat/completions'],
  ]);
  assert.deepEqual(fixture.tunnels, [new URL(fixture.proxyTargets.trusted).host]);
});
