import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { productWorker, makeWorker } from '../host.mjs';

function options(result, extra = {}) {
  return { pythonPath: 'fixture', workerPath: 'fixture.py', toolkitPath: '.', ...extra,
    spawnProcess() {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      if (extra.onInput) child.stdin.on('data', chunk => extra.onInput(JSON.parse(chunk)));
      queueMicrotask(() => { child.stdout.write(JSON.stringify(result)); child.emit('close', 0); });
      return child;
    } };
}

test('disabled assist does not invoke the installer after successful assembly', async () => {
  let calls = 0;
  const worker = productWorker(options({ ok: true, result: { outputDir: 'neutral-output' } }, { assistInstaller: async () => { calls++; throw new Error('must not run'); } }));
  const result = await worker('assemble', { assistEnabled: false });
  assert.equal(calls, 0); assert.equal(result.assist.status, 'disabled');
});

const templateSha256 = '1'.repeat(64);
const configSha256 = '2'.repeat(64);
const godotReceipt = { engine: 'Godot', requested: true, enabled: true, supported: true, verified: true, status: 'installed',
  transport: 'file', templateSha256, memberReadback: { 'project.godot': configSha256, '.pinhao/assist.gd': templateSha256 } };

test('Godot assembly skips independent install for installed, disabled and recovered readback receipts', async () => {
  const requests = [];
  const base = { ...godotReceipt, enabled: false, supported: false, templateSha256: null, transport: undefined,
    memberReadback: { 'project.binary': configSha256 } };
  for (const [input, receipt] of [[{}, godotReceipt],
    [{ assistEnabled: false }, { ...base, requested: false, status: 'disabled' }],
    [{ assistEnabled: true }, { ...base, status: 'install_failed', restored: true }]]) {
    const worker = productWorker(options({ ok: true, result: { engine: 'Godot', outputDir: 'godot-output', godotAssistReceipt: receipt } }, {
      onInput: body => requests.push(body.assistEnabled),
      assistInstaller: async () => assert.fail('a verified Godot assembly receipt already handled the preference'),
    }));
    const result = await worker('assemble', input);
    assert.deepEqual(result.assist, result.godotAssistReceipt);
    assert.equal(result.assist.status, receipt.status);
  }
  assert.deepEqual(requests, [true, false, true]);
});

test('Godot builds without a same-stage receipt use independent install while malformed readback blocks publication', async () => {
  let installations = 0;
  const base = { engine: 'Godot', outputDir: 'godot-output' };
  const assistInstaller = async () => { installations++; return { supported: true, status: 'installed' }; };
  const legacy = productWorker(options({ ok: true, result: base }, { assistInstaller }));
  assert.equal((await legacy('assemble', {})).assist.status, 'installed');
  const invalid = productWorker(options({ ok: true, result: { ...base, godotAssistReceipt: {
    ...godotReceipt, memberReadback: { 'project.godot': configSha256, '.pinhao/assist.gd': configSha256 },
  } } }, { assistInstaller }));
  await assert.rejects(invalid('assemble', {}), { code: 'ASSIST_INSTALL_RECOVERY_REQUIRED', hostFailure: true });
  assert.equal(installations, 1);
});

test('only verified restored assist failures can continue as a normal assembled game', async () => {
  const worker = productWorker(options({ ok: true, result: { outputDir: 'neutral-output' } }, {
    assistInstaller: async () => ({ supported: false, status: 'install_failed', restored: true, detail: 'restored' }),
  }));
  const result = await worker('assemble', {});
  assert.equal(result.outputDir, 'neutral-output'); assert.equal(result.assist.restored, true);
  const unsafe = productWorker(options({ ok: true, result: { outputDir: 'neutral-output' } }, {
    assistInstaller: async () => ({ supported: false, status: 'install_failed' }),
  }));
  await assert.rejects(unsafe('assemble', {}), { code: 'ASSIST_INSTALL_RECOVERY_REQUIRED', hostFailure: true });
});

test('RGSS3A export blocks a loose-only assist receipt before touching the staged scripts', async () => {
  let calls = 0;
  const worker = productWorker(options({ ok: true, result: { outputDir: 'stage', rgssFinalizePending: true } },
    { assistInstaller: async () => { calls++; } }));
  await assert.rejects(worker('assemble', { assistEnabled: true }), { code: 'RGSS_ARCHIVE_ASSIST_CONFLICT', hostFailure: true });
  assert.equal((await worker('assemble', { assistEnabled: false })).assist.status, 'disabled');
  assert.equal(calls, 0);
});

test('an external font license cannot overwrite an RGSS3A member awaiting finalization', async t => {
  const stage = await mkdtemp(path.join(os.tmpdir(), 'ace-license-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const source = path.join(stage, 'license-source'), target = path.join(stage, 'LXGWWenKai-OFL.txt');
  await writeFile(source, 'bundled license');
  await writeFile(target, 'archive member');
  const worker = productWorker(options({ ok: true, result: { outputDir: stage, rgssFinalizePending: true } },
    { defaultFontPath: 'fixture.ttf', fontLicensePath: source }));
  await assert.rejects(worker('assemble', { assistEnabled: false, fontPath: 'fixture.ttf', deferRgssFinalize: true }),
    { code: 'RGSS_ARCHIVE_FONT_CONFLICT' });
  assert.equal(await readFile(target, 'utf8'), 'archive member');
});

test('unrecoverable installation errors are host failures, not native build repair work', async () => {
  const worker = productWorker(options({ ok: true, result: { outputDir: 'neutral-output' } }, {
    assistInstaller: async () => { throw Object.assign(new Error('restore conflict'), { code: 'ASSIST_INSTALL_RECOVERY_REQUIRED' }); },
  }));
  await assert.rejects(worker('assemble', {}), { code: 'ASSIST_INSTALL_RECOVERY_REQUIRED', hostFailure: true });
});

test('native worker finite dependency diagnostics survive host decoding without arbitrary fields', async () => {
  const diagnostic = { category: 'dependency', phase: 'extract', engine: 'Godot', dependencyId: 'gdre', state: 'missing' };
  const worker = makeWorker(options({ ok: false, error: { code: 'NATIVE_DEPENDENCY_MISSING', message: 'missing', diagnostic,
    arbitrarySecret: 'not forwarded' } }));
  await assert.rejects(worker('extract', {}), error => {
    assert.deepEqual(error.diagnostic, diagnostic); assert.equal(error.hostFailure, true);
    assert.equal(error.arbitrarySecret, undefined); return true;
  });
});

test('only Python spawn failures become component diagnostics, not worker internal ENOENT', async () => {
  const invalid = makeWorker({ pythonPath: 'fixture-python', workerPath: 'worker.py', spawnProcess() {
    throw Object.assign(new Error('invalid interpreter'), { code: 'ENOEXEC', syscall: 'spawn fixture-python', path: 'fixture-python' });
  } });
  await assert.rejects(invalid('probe', {}), { code: 'NATIVE_DEPENDENCY_INVALID', hostFailure: true });
  const internal = makeWorker(options({ ok: false, error: { code: 'ENOENT', message: 'resource inside game is missing' } }));
  await assert.rejects(internal('extract', {}), error => { assert.equal(error.code, 'ENOENT'); assert.equal(error.diagnostic, undefined); return true; });
});
