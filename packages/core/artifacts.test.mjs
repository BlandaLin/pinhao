import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, readdir, cp, rm, link, lstat, symlink, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { makeWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256 } from '../exchange/index.mjs';
import { createFontCoverageCache } from './font-coverage-cache.mjs';
import { createService } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { removeArtifact } from './artifacts.mjs';

const root = path.resolve(process.env.PINHAO_SERVICE_TEST_TEMP ?? 'local/artifact-tests');
await mkdir(root, { recursive: true });
async function fixture(t, {
  extractedUnits = [{ id: 'one', kind: 'message', source: 'neutral line', tokens: [] }],
  engine = 'MV', desktop = false, fontCoverage, beforeAssemble,
} = {}) {
  const directory = await mkdtemp(path.join(root, 'artifact-'));
  const gameDir = path.join(directory, 'original');
  const dataDir = path.join(directory, 'data');
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), 'untouched');
  const calls = [];
  let failAssembly = false, failZip = false;
  const worker = async (command, args, options) => {
    calls.push({ command, args });
    if (command === 'probe') return { engine };
    if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); return { units: extractedUnits, workspaceDir: args.workspaceDir }; }
    if (command === 'roundtrip' || command === 'validate') return {};
    if (command === 'fontCoverage' && fontCoverage) return fontCoverage(args, options);
    if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'overlay.txt'), 'native data'); return { buildDir: args.outputDir }; }
    if (command === 'assemble') {
      if (beforeAssemble) await beforeAssemble(args);
      await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'Game.exe'), 'neutral fixture');
      if (failAssembly) throw new Error('assembly fixture failed');
      return { outputDir: args.outputDir, launchPath: path.join(args.outputDir, 'Game.exe') };
    }
    if (command === 'zip') { if (failZip) throw new Error('zip fixture failed'); await cp(args.sourceDir, args.filePath, { recursive: true }); return {}; }
    if (command === 'unzip') { await cp(args.filePath, args.outputDir, { recursive: true }); return {}; }
    throw new Error(`Unexpected command: ${command}`);
  };
  const openService = () => createService({ dataDir, worker, scriptTools: null });
  let service = await openService();
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); });
  let project = desktop ? await service.beginProject({ gameDir }) : await service.createProject({ gameDir });
  if (desktop) {
    const deadline = Date.now() + 30000;
    while (project.status === 'preparing' && Date.now() < deadline) {
      await delay(15);
      project = await service.getProject({ projectId: project.id });
    }
    assert.equal(project.status, 'ready', project.lastError);
  }
  const unit = (await service.listText({ projectId: project.id })).units[0];
  return { directory, dataDir, gameDir, get service() { return service; }, project, unit, calls,
    async reopen() { await service.close(); service = await openService(); },
    failAssembly: () => { failAssembly = true; }, failZip: () => { failZip = true; } };
}
async function edit(f, translation, notes = '') {
  const unit = (await f.service.listText({ projectId: f.project.id })).units[0];
  return f.service.saveText({ projectId: f.project.id, unitId: unit.id, translation, notes, expectedRevision: unit.revision });
}

function enableIncrementalCoverage(t) {
  const toggle = 'PINHAO_DISABLE_INCREMENTAL_FONT_COVERAGE';
  const previous = process.env[toggle];
  delete process.env[toggle];
  t.after(() => { if (previous === undefined) delete process.env[toggle]; else process.env[toggle] = previous; });
  return toggle;
}

async function nativeFixtureWorker(t) {
  const bundledPython = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? process.env.PINHAO_TEST_PYTHON ?? await stat(bundledPython).then(() => bundledPython,
    () => process.platform === 'win32' ? 'python' : 'python3');
  const workerPath = path.resolve('adapters/python/worker.py');
  const codec = makeWorker({ pythonPath, workerPath, toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), timeoutMs: 30000 });
  t.after(() => codec.closeExecution());
  return { codec, pythonPath, workerPath };
}

async function fontWorker(t) {
  const { codec, pythonPath, workerPath } = await nativeFixtureWorker(t);
  const python = [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'from test_worker import font_fixture',
    'font_fixture(Path(sys.argv[2]))',
  ].join('\n');
  const createFont = fontPath => promisify(execFile)(pythonPath, ['-B', '-c', python, path.dirname(workerPath), fontPath], { windowsHide: true });
  return { codec, createFont };
}

async function digestBytesDuring(outputs, action) {
  const createReadStream = fs.createReadStream;
  let bytes = 0;
  fs.createReadStream = (file, ...args) => {
    const stream = createReadStream(file, ...args);
    if (typeof file === 'string' && outputs.some(output => file.startsWith(`${output}${path.sep}`))) {
      stream.on('data', chunk => { bytes += chunk.length; });
    }
    return stream;
  };
  syncBuiltinESMExports();
  try {
    const result = await action();
    return { result, bytes };
  } finally {
    fs.createReadStream = createReadStream;
    syncBuiltinESMExports();
  }
}

async function plainArtifact(t) {
  const directory = await mkdtemp(path.join(root, 'preflight-')), owner = path.join(directory, 'outputs');
  const output = path.join(owner, 'generated');
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'keep.txt'), 'ordinary generated data');
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));
  return { directory, owner, output };
}

test('artifact inspection tolerates a real file disappearing between listing and lstat', async t => {
  const f = await plainArtifact(t), victim = path.join(f.output, 'ephemeral.tmp');
  await writeFile(victim, 'temporary');
  const original = fs.promises.lstat; let removed = false;
  fs.promises.lstat = async (entry, ...args) => {
    if (entry === victim && !removed) { await unlink(victim); removed = true; }
    return original(entry, ...args);
  };
  syncBuiltinESMExports();
  try { assert.equal((await removeArtifact(f.output, f.owner)).removed, true); }
  finally { fs.promises.lstat = original; syncBuiltinESMExports(); }
  assert.equal(removed, true);
  await assert.rejects(stat(f.output), { code: 'ENOENT' });
});

test('artifact inspection tolerates a nested directory disappearing before readdir', async t => {
  const f = await plainArtifact(t), victim = path.join(f.output, 'temporary-directory');
  await mkdir(victim); await writeFile(path.join(victim, 'temporary.txt'), 'temporary');
  const original = fs.promises.readdir; let removed = false;
  fs.promises.readdir = async (entry, ...args) => {
    if (entry === victim && !removed) { await rm(victim, { recursive: true }); removed = true; }
    return original(entry, ...args);
  };
  syncBuiltinESMExports();
  try { assert.equal((await removeArtifact(f.output, f.owner)).removed, true); }
  finally { fs.promises.readdir = original; syncBuiltinESMExports(); }
  assert.equal(removed, true);
  await assert.rejects(stat(f.output), { code: 'ENOENT' });
});

test('a disappeared file does not bypass gameplay-save or child-link protection', async t => {
  for (const kind of ['save', 'link']) await t.test(kind, async t => {
    const f = await plainArtifact(t), victim = path.join(f.output, 'ephemeral.tmp');
    await writeFile(victim, 'temporary');
    let protectedFile;
    if (kind === 'save') {
      protectedFile = path.join(f.output, 'file1.rmmzsave'); await writeFile(protectedFile, 'private progress');
    } else {
      const outside = path.join(f.directory, 'outside'); await mkdir(outside);
      protectedFile = path.join(outside, 'keep.txt'); await writeFile(protectedFile, 'private progress');
      await symlink(outside, path.join(f.output, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const original = fs.promises.lstat; let removed = false;
    fs.promises.lstat = async (entry, ...args) => {
      if (entry === victim && !removed) { await unlink(victim); removed = true; }
      return original(entry, ...args);
    };
    syncBuiltinESMExports();
    try { assert.equal((await removeArtifact(f.output, f.owner, { protectSaves: true })).removed, false); }
    finally { fs.promises.lstat = original; syncBuiltinESMExports(); }
    assert.equal(removed, true);
    assert.equal(await readFile(protectedFile, 'utf8'), 'private progress');
    assert.equal(await readFile(path.join(f.output, 'keep.txt'), 'utf8'), 'ordinary generated data');
  });
});

test('artifact inspection still propagates permission errors from lstat and readdir', async t => {
  for (const operation of ['lstat', 'readdir']) await t.test(operation, async t => {
    const f = await plainArtifact(t), folder = path.join(f.output, 'nested'); await mkdir(folder);
    const victim = operation === 'lstat' ? path.join(f.output, 'keep.txt') : folder;
    const original = fs.promises[operation];
    fs.promises[operation] = async (entry, ...args) => {
      if (entry === victim) throw Object.assign(new Error('Permission denied'), { code: 'EACCES', path: entry });
      return original(entry, ...args);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(removeArtifact(f.output, f.owner), { code: 'EACCES', path: victim }); }
    finally { fs.promises[operation] = original; syncBuiltinESMExports(); }
    assert.equal(await readFile(path.join(f.output, 'keep.txt'), 'utf8'), 'ordinary generated data');
  });
});

test('build cache follows writable content, not notes, revisions or the font filename', async (t) => {
  const f = await fixture(t);
  const firstFont = path.join(f.directory, 'font-a.ttf'), secondFont = path.join(f.directory, 'font-b.ttf');
  await writeFile(firstFont, 'font fixture'); await writeFile(secondFont, 'font fixture');
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, fontPath: firstFont });
  await edit(f, '中性文字');
  const first = await f.service.buildProject({ projectId: f.project.id });
  await edit(f, '中性文字', 'New proofreading note');
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, fontPath: secondFont });
  const reused = await f.service.buildProject({ projectId: f.project.id });
  assert.equal(first.id, reused.id);
  assert.equal(f.calls.filter(({ command }) => command === 'assemble').length, 1);
  assert.equal(f.calls.find(({ command }) => command === 'roundtrip').args.outputDir, undefined);
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'builds')), []);
  await edit(f, '新文字');
  const changed = await f.service.buildProject({ projectId: f.project.id });
  assert.notEqual(changed.id, first.id);
  assert.equal((await f.service.getProject({ projectId: f.project.id })).builds.length, 1);
  await assert.rejects(stat(first.path), { code: 'ENOENT' });
});

test('MV carrier receipts survive reopening and recover from cache corruption in a new output', async t => {
  const { codec, pythonPath, workerPath } = await nativeFixtureWorker(t);
  const directory = await mkdtemp(path.join(root, 'carrier-'));
  const gameDir = path.join(directory, 'original'), dataDir = path.join(directory, 'state');
  const toggle = 'PINHAO_DISABLE_CARRIER_CACHE', previous = process.env[toggle];
  t.after(() => { if (previous === undefined) delete process.env[toggle]; else process.env[toggle] = previous; });
  const createGame = [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'from test_worker import json_game',
    'game = Path(sys.argv[2])',
    'json_game(game)',
    '(game / "Game.exe").write_bytes(b"neutral launcher")',
  ].join('\n');
  let service;
  t.after(async () => {
    await service?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  await promisify(execFile)(pythonPath, ['-B', '-c', createGame, path.dirname(workerPath), gameDir], { windowsHide: true });
  const open = worker => createService({ dataDir, worker, scriptTools: null });
  service = await open(codec);
  let project = await service.beginProject({ gameDir });
  const projectId = project.id;
  for (const deadline = Date.now() + 30000; project.status === 'preparing' && Date.now() < deadline;) {
    await delay(20);
    project = await service.getProject({ projectId });
  }
  assert.equal(project.status, 'ready', project.lastError);
  const units = (await service.listText({ projectId })).units;
  const change = async (source, translation) => {
    const unit = units.find(unit => unit.source === source);
    assert.ok(unit, source);
    const current = (await service.listText({ projectId })).units.find(row => row.id === unit.id);
    await service.saveText({ projectId, unitId: unit.id, translation, expectedRevision: current.revision });
  };
  await change('Lin', '林');
  await change('Demo', '故事');
  await change('Inn', '客栈');
  const build = label => service.buildProject({ projectId, outputDir: path.join(directory, label) });
  const original = path.join(gameDir, 'data', 'Actors.json');
  const originalBytes = await readFile(original);
  process.env[toggle] = '1';
  const cold = await build('cold');
  assert.equal(cold.carrierCache, undefined);
  delete process.env[toggle];
  const seed = await build('seed');
  assert.equal(seed.carrierCache.entries.length, 3);
  assert.equal(seed.carrierCache.hits, 0);
  assert.deepEqual(seed.outputManifest, cold.outputManifest);
  await service.close();
  service = await open((await nativeFixtureWorker(t)).codec);
  const warm = await build('warm');
  assert.equal(warm.carrierCache.hits, 3);
  assert.equal(warm.carrierCache.rootSha256, seed.carrierCache.rootSha256);
  assert.deepEqual(warm.outputManifest, seed.outputManifest);
  await change('Inn', '旅店');
  const edited = await build('edited');
  assert.equal(edited.carrierCache.hits, 2);
  const cacheRoot = path.join(project.workspaceDir, 'cache', 'carriers-v1');
  const actorKey = edited.carrierCache.entries.find(row => row.carrier.endsWith('Actors.json')).key;
  const entry = path.join(cacheRoot, `${actorKey}.carrier`);
  await writeFile(entry, 'incomplete cache entry');
  const recovered = await build('recovered');
  assert.equal(recovered.carrierCache.hits, 2);
  assert.equal(recovered.carrierCache.rootSha256, edited.carrierCache.rootSha256);
  assert.deepEqual(recovered.outputManifest, edited.outputManifest);
  const outputs = [cold, seed, warm, edited, recovered].map(row => path.join(row.path, 'data', 'Actors.json'));
  for (const file of [original, entry, ...outputs]) {
    const info = await lstat(file);
    assert.ok(info.isFile());
    assert.equal(info.nlink, 1);
  }
  await writeFile(outputs.at(-1), 'edited after publication');
  assert.deepEqual(await readFile(original), originalBytes);
  const untouched = await readFile(outputs[0]);
  for (const file of outputs.slice(1, -1)) assert.deepEqual(await readFile(file), untouched);
  const independent = await build('independent');
  assert.equal(independent.carrierCache.hits, 3);
  const db = createStore(dataDir);
  try {
    const saved = db.all('builds', projectId).at(-1);
    assert.equal(saved.id, independent.id);
    db.put('builds', { ...saved, carrierCache: { ...saved.carrierCache, rootSha256: '0'.repeat(64) } }, projectId);
  } finally { db.close(); }
  const reverified = await build('reverified');
  assert.equal(reverified.carrierCache.hits, 0);
  assert.equal(reverified.carrierCache.rootSha256, independent.carrierCache.rootSha256);
  assert.deepEqual(reverified.outputManifest, edited.outputManifest);
});

test('font coverage on 4,096 committed translations queries 257 → 1 glyphs and repeats 0 queries', async t => {
  const { codec, createFont } = await fontWorker(t);
  const toggle = enableIncrementalCoverage(t);
  const startingCodePoint = 0x4E00, lastCodePoint = 0x4EFF, rocket = 0x1F680;
  const translation = Array.from({ length: 256 }, (_, i) => String.fromCodePoint(startingCodePoint + i)).join('');
  const withRocket = translation + String.fromCodePoint(rocket);
  const extractedUnits = Array.from({ length: 4096 }, (_, i) => ({ id: `coverage-${i}`, kind: 'message', source: 'neutral line', translation, tokens: [] }));
  const queries = [];
  let failCheck = false, replaceDuringAssembly;
  const f = await fixture(t, { extractedUnits, desktop: true,
    beforeAssemble: args => replaceDuringAssembly?.(args),
    async fontCoverage(args, options) {
      if (failCheck) throw new Error('font verification fixture failed');
      const result = await codec('fontCoverage', args, options);
      queries.push({ args, result });
      return result;
    },
  });
  assert.equal(f.project.total, extractedUnits.length);
  const fontPath = path.join(f.directory, 'coverage.ttf');
  await createFont(fontPath);
  const originalFont = await readFile(fontPath);
  // Narrow the fixture's format-12 cmap group while keeping the path and family.
  const changedFont = Buffer.from(originalFont);
  const cmapRecord = changedFont.indexOf('cmap');
  assert.notEqual(cmapRecord, -1);
  changedFont.writeUInt32BE(lastCodePoint - 1, changedFont.readUInt32BE(cmapRecord + 8) + 32);
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, fontPath });
  const build = async name => {
    const result = await f.service.buildProject({ projectId: f.project.id, outputDir: path.join(f.directory, name) });
    const check = result.checks.find(({ name }) => name === '所选字体字形覆盖');
    assert.ok(check);
    return check;
  };
  replaceDuringAssembly = async args => {
    assert.equal(args.fontPath, fontPath);
    await writeFile(fontPath, changedFont);
    assert.deepEqual(await readFile(args.fontSnapshotPath), originalFont);
  };
  const initial = await build('coverage-initial');
  replaceDuringAssembly = undefined;
  assert.equal(initial.status, 'passed');
  assert.equal(queries.at(-1).result.required, 256);
  assert.equal(queries.at(-1).result.sha256, sha256(originalFont));
  await assert.rejects(stat(queries.at(-1).args.fontPath), { code: 'ENOENT' });
  await writeFile(fontPath, originalFont);

  await edit(f, withRocket);
  const incremental = await build('coverage-incremental');
  assert.equal(incremental.status, 'pending');
  assert.deepEqual(queries.at(-1).args.codePoints, [rocket]);
  assert.equal(queries.at(-1).result.required, 1);
  assert.deepEqual(queries.at(-1).result.missing, ['U+1F680']);
  assert.equal(queries.length, 2);
  assert.deepEqual(await build('coverage-repeat'), incremental);
  assert.equal(queries.length, 2);

  await edit(f, translation.slice(0, 2));
  assert.deepEqual(await build('coverage-delete'), initial);
  assert.equal(queries.length, 2);
  await edit(f, withRocket);
  assert.deepEqual(await build('coverage-return'), incremental);
  assert.equal(queries.length, 2);

  process.env[toggle] = '1';
  try { assert.deepEqual(await build('coverage-cold'), incremental); }
  finally { delete process.env[toggle]; }
  assert.equal(queries.length, 3);
  assert.equal(queries.at(-1).args.texts.length, 4096);
  assert.equal(queries.at(-1).result.required, 257);
  assert.deepEqual(queries.at(-1).result.missing, ['U+1F680']);

  await writeFile(fontPath, changedFont);
  failCheck = true;
  assert.deepEqual(await build('coverage-check-failed'), { name: '所选字体字形覆盖', status: 'pending', detail: '请试运行核对当前字体显示' });
  failCheck = false;
  const changed = await build('coverage-font-change');
  assert.equal(changed.status, 'pending');
  assert.notDeepEqual(changed, incremental);
  const full = queries.at(-1).result;
  assert.equal(full.required, 257);
  assert.equal(full.sha256, sha256(changedFont));
  assert.deepEqual(full.missing, ['U+4EFF', 'U+1F680']);
  assert.equal(queries.length, 4);
  assert.deepEqual(await codec('fontCoverage', { fontPath, texts: [withRocket] }), full);

  const external = createStore(f.dataDir);
  try {
    const unit = external.unit(f.project.id, f.unit.id);
    external.putUnit(f.project.id, { ...unit, translation: translation + String.fromCodePoint(lastCodePoint + 1), revision: unit.revision + 1 });
  } finally { external.close(); }
  assert.deepEqual(await build('coverage-external-write'), changed);
  const afterExternalWrite = queries.at(-1).result;
  assert.equal(afterExternalWrite.required, 257);
  assert.deepEqual(afterExternalWrite.missing, ['U+4EFF', 'U+4F00']);
  assert.equal(queries.length, 5);

  await f.reopen();
  assert.deepEqual(await build('coverage-after-restart'), changed);
  assert.equal(queries.length, 6);
  assert.deepEqual(queries.at(-1).result, afterExternalWrite);
});

test('font coverage preserves Python Unicode filtering and discards deleted references and project snapshots', async t => {
  const { codec, createFont } = await fontWorker(t);
  enableIncrementalCoverage(t);
  const { directory } = await plainArtifact(t);
  const fontPath = path.join(directory, 'coverage.ttf');
  await createFont(fontPath);
  const fontHash = sha256(await readFile(fontPath));
  const rocket = '\u{1F680}';
  const filtered = '\0\r\n\u001C\u007F\u0085\u00A0\u200B\u2028\u3000\uFEFF';
  const a = { id: 'a', translation: `AB${rocket}${filtered}` };
  const b = { id: 'b', translation: `BB${rocket}` };
  let version = 1, units = [a, b], changes;
  const queries = [];
  const cache = createFontCoverageCache({ store: {
    unitVersion: () => version,
    unitChangesSince: () => changes,
    unit: (_, id) => units.find(unit => unit.id === id),
  }, async workerCall(command, args) {
    queries.push(args.codePoints);
    assert.equal(args.faceIndex, 0);
    return codec(command, args);
  } });
  const inspect = () => cache.inspect({ projectId: 'unicode', units, version, fontPath, fontHash });
  const cold = () => codec('fontCoverage', { fontPath, texts: units.map(unit => unit.translation) });

  const original = await inspect();
  assert.deepEqual(original, await cold());
  assert.deepEqual(queries, [[0x41, 0x42, 0x7F, 0x200B, 0xFEFF, 0x1F680]]);
  assert.deepEqual(original.missing, ['U+1F680']);
  units = [b]; changes = [a.id]; version++;
  const oneReference = await inspect();
  assert.deepEqual(oneReference, await cold());
  assert.deepEqual(oneReference.missing, original.missing);
  assert.equal(oneReference.required, 2);
  units = [{ ...b, translation: '' }]; changes = [b.id]; version++;
  const noReferences = await inspect();
  assert.deepEqual(noReferences, await cold());
  assert.equal(noReferences.required, 0);
  assert.equal(queries.length, 1);

  units = [b]; version++;
  assert.deepEqual(await inspect(), oneReference);
  assert.equal(queries.length, 1);
  for (const release of [() => cache.delete('unicode'), () => cache.clear()]) {
    release();
    assert.deepEqual(await inspect(), oneReference);
  }
  assert.deepEqual(queries.slice(1), [[0x42, 0x1F680], [0x42, 0x1F680]]);
});

test('successful builds prune old managed outputs and manual cleanup releases remaining known overlays', async (t) => {
  const f = await fixture(t);
  await edit(f, '初版'); const first = await f.service.buildProject({ projectId: f.project.id });
  const expectedBytes = first.outputManifest.files.reduce((total, file) => total + file.size, 0);
  await edit(f, '新版');
  const { result: latest, bytes } = await digestBytesDuring([first.path], () => f.service.buildProject({ projectId: f.project.id }));
  assert.ok(bytes > 0);
  assert.equal(bytes, expectedBytes);
  await assert.rejects(stat(first.path), { code: 'ENOENT' });
  const oldOverlay = path.join(f.project.workspaceDir, 'builds', latest.id);
  await mkdir(oldOverlay, { recursive: true }); await writeFile(path.join(oldOverlay, 'cache.dat'), 'old overlay');
  const result = await f.service.cleanupProject({ projectId: f.project.id });
  assert.equal(result.removed, 0); assert.equal(result.retained, 0); assert.ok(result.freedBytes > 0);
  await assert.rejects(stat(first.path), { code: 'ENOENT' });
  await assert.rejects(stat(oldOverlay), { code: 'ENOENT' });
  assert.ok((await stat(latest.launchPath)).isFile());
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'untouched');
  assert.equal((await f.service.listText({ projectId: f.project.id })).units[0].translation, '新版');
  assert.deepEqual((await f.service.getProject({ projectId: f.project.id })).builds.map(({ id }) => id), [latest.id]);
});

test('history cleanup retains old games containing saves and custom output locations', async (t) => {
  const f = await fixture(t);
  // Translations must clear the truncation guard (>=15% of the 12-codepoint source), so the
  // fixture uses plausible short output instead of a single character.
  await edit(f, '版本一'); const saved = await f.service.buildProject({ projectId: f.project.id });
  await mkdir(path.join(saved.path, 'save')); await writeFile(path.join(saved.path, 'save', 'file1.rmmzsave'), 'private progress');
  await edit(f, '版本二'); const custom = await f.service.buildProject({ projectId: f.project.id, outputDir: path.join(f.directory, 'chosen-output') });
  const oldOutputs = [saved.path, custom.path];
  await edit(f, '版本三');
  const { result: latest, bytes: buildBytes } = await digestBytesDuring(oldOutputs, () => f.service.buildProject({ projectId: f.project.id }));
  const { result, bytes: cleanupBytes } = await digestBytesDuring(oldOutputs, () => f.service.cleanupProject({ projectId: f.project.id }));
  assert.equal(buildBytes, 0);
  assert.equal(cleanupBytes, 0);
  assert.equal(result.removed, 0); assert.equal(result.retained, 2);
  assert.equal(await readFile(path.join(saved.path, 'save', 'file1.rmmzsave'), 'utf8'), 'private progress');
  assert.equal(await readFile(saved.launchPath, 'utf8'), 'neutral fixture');
  assert.equal(await readFile(custom.launchPath, 'utf8'), 'neutral fixture');
  assert.ok((await stat(latest.launchPath)).isFile());
});

test('history cleanup preserves linked managed outputs without hashing their contents', async t => {
  for (const kind of ['directory link', 'hardlink']) await t.test(kind, async t => {
    const f = await fixture(t);
    await edit(f, '初版');
    const first = await f.service.buildProject({ projectId: f.project.id });
    const outside = path.join(f.directory, 'outside');
    await mkdir(outside);
    const original = await readFile(first.launchPath);
    const target = path.join(outside, 'keep.txt');
    await writeFile(target, original);
    let linkedFile = first.launchPath;
    if (kind === 'directory link') {
      // The mutable directory is excluded from the content manifest, but its link still protects the output.
      const mutableDirectory = path.join(first.path, '.pinhao-assist');
      const linkedDirectory = path.join(mutableDirectory, 'linked');
      await mkdir(mutableDirectory);
      await symlink(outside, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
      linkedFile = path.join(linkedDirectory, 'keep.txt');
    } else {
      await unlink(first.launchPath);
      await link(target, first.launchPath);
    }
    await edit(f, '新版');
    const { result: latest, bytes: buildBytes } = await digestBytesDuring([first.path], () => f.service.buildProject({ projectId: f.project.id }));
    const { result, bytes: cleanupBytes } = await digestBytesDuring([first.path], () => f.service.cleanupProject({ projectId: f.project.id }));
    assert.equal(buildBytes, 0);
    assert.equal(cleanupBytes, 0);
    assert.deepEqual(result, { removed: 0, retained: 1, freedBytes: 0 });
    assert.deepEqual(await readFile(first.launchPath), original);
    assert.deepEqual(await readFile(linkedFile), original);
    assert.deepEqual(await readFile(target), original);
    if (kind === 'hardlink') assert.equal((await stat(target)).nlink, 2);
    assert.deepEqual((await f.service.getProject({ projectId: f.project.id })).builds.map(({ id }) => id), [first.id, latest.id]);
  });
});

test('an output with a missing launcher is rebuilt instead of reused', async (t) => {
  const f = await fixture(t);
  const first = await f.service.buildProject({ projectId: f.project.id });
  await rm(first.launchPath);
  const rebuilt = await f.service.buildProject({ projectId: f.project.id });
  assert.notEqual(first.id, rebuilt.id); assert.ok((await stat(rebuilt.launchPath)).isFile());
});

test('history cleanup keeps all assets when any file is locked by a Windows game', { skip: process.platform !== 'win32' }, async (t) => {
  const f = await fixture(t);
  const owner = path.join(f.directory, 'outputs'), directory = path.join(owner, 'old');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'a-asset.txt'), 'asset');
  const executable = path.join(directory, 'z-game.exe'); await writeFile(executable, 'neutral');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$file=[System.IO.File]::Open($env:PINHAO_LOCK_FIXTURE, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null; $file.Dispose()"], { env: { ...process.env, PINHAO_LOCK_FIXTURE: executable }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Lock fixture timed out')), 10000);
      holder.stdout.on('data', (value) => { if (value.toString().includes('ready')) { clearTimeout(timeout); resolve(); } });
      holder.once('error', error => { clearTimeout(timeout); reject(error); });
      holder.once('exit', () => { clearTimeout(timeout); reject(new Error('Lock fixture exited early')); });
    });
    assert.equal((await removeArtifact(directory, owner, { protectSaves: true })).removed, false);
    assert.equal(await readFile(path.join(directory, 'a-asset.txt'), 'utf8'), 'asset');
    assert.equal(await readFile(executable, 'utf8'), 'neutral');
  } finally { holder.stdin.end('\n'); await exited; }
});

test('artifact cleanup rejects parent junctions and links to another directory', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.directory, 'outside'); await mkdir(outside); await mkdir(path.join(outside, 'child'));
  await writeFile(path.join(outside, 'child', 'keep.txt'), 'keep');
  const linked = path.join(f.directory, 'junction');
  await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await removeArtifact(path.join(linked, 'child'), linked)).removed, false);
  assert.equal(await readFile(path.join(outside, 'child', 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(removeArtifact(f.gameDir, path.join(f.directory, 'unrelated')), /所属输出/);
});

test('exports and ordinary imports remove their staging directories even after failure', async (t) => {
  const f = await fixture(t), filePath = path.join(f.directory, 'handoff.zip');
  await f.service.exportPackage({ projectId: f.project.id, filePath });
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'exchange')), []);
  await f.service.importPackage({ projectId: f.project.id, filePath });
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'exchange')), []);
  f.failZip();
  await assert.rejects(f.service.exportPackage({ projectId: f.project.id, filePath: path.join(f.directory, 'failed.zip') }), /zip fixture/);
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'exchange')), []);
});

test('failed automatic assembly discards its partial output and overlay but preserves the previous game', async (t) => {
  const f = await fixture(t);
  await edit(f, '旧成品'); const first = await f.service.buildProject({ projectId: f.project.id });
  await edit(f, '新内容'); f.failAssembly();
  await assert.rejects(f.service.buildProject({ projectId: f.project.id }), /assembly fixture/);
  assert.deepEqual((await readdir(f.directory)).filter(name => name.includes('-汉化版')), [path.basename(first.path)]);
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'builds')), []);
  assert.equal((await f.service.getProject({ projectId: f.project.id })).builds.length, 1);
});

test('interrupted Unity assembly discards only its staging even for an explicit output path', async t => {
  let interrupt, staging;
  const f = await fixture(t, { engine: 'Unity', desktop: true, async beforeAssemble(args) {
    if (!interrupt) return;
    staging = path.dirname(args.outputDir);
    const residue = path.join(staging, '.pinhao-unity-abandoned', 'game');
    await mkdir(residue, { recursive: true });
    await writeFile(path.join(residue, 'partial.bin'), 'interrupted worker data');
    interrupt();
  } });
  const previousOutput = path.join(f.directory, 'previous-output');
  const first = await f.service.buildProject({ projectId: f.project.id, outputDir: previousOutput });
  const unrelated = path.join(f.directory, '.pinhao-unity-unrelated');
  await mkdir(unrelated);
  await writeFile(path.join(unrelated, 'keep.txt'), 'separate attempt');
  for (const mode of ['failure', 'cancellation']) {
    const controller = new AbortController();
    const error = new Error(`Unity assembly ${mode} fixture`);
    interrupt = () => { if (mode === 'cancellation') controller.abort(error); else throw error; };
    const outputDir = path.join(f.directory, `explicit-${mode}`);
    await assert.rejects(f.service.buildProject({ projectId: f.project.id, outputDir, signal: controller.signal }), { message: error.message });
    assert.match(path.basename(staging), /^\.pinhao-unity-/);
    await assert.rejects(stat(staging), { code: 'ENOENT' });
    await assert.rejects(stat(outputDir), { code: 'ENOENT' });
    assert.equal(await readFile(first.launchPath, 'utf8'), 'neutral fixture');
    assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'untouched');
    assert.equal(await readFile(path.join(unrelated, 'keep.txt'), 'utf8'), 'separate attempt');
  }
  const parent = path.join(f.directory, 'outside');
  const junction = path.join(f.directory, 'linked-output');
  await mkdir(path.join(parent, 'nested'), { recursive: true });
  await symlink(parent, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.service.buildProject({ projectId: f.project.id, outputDir: path.join(junction, 'nested', 'game') }), { code: 'SYMLINK' });
  assert.deepEqual(await readdir(path.join(parent, 'nested')), []);
  assert.deepEqual(await readdir(path.join(f.project.workspaceDir, 'builds')), []);
  assert.deepEqual((await f.service.getProject({ projectId: f.project.id })).builds.map(({ id }) => id), [first.id]);
});

test('cleanup waits for preparation and running projects', async (t) => {
  const f = await fixture(t);
  const store = createStore(f.dataDir);
  store.put('projects', { ...store.one('projects', f.project.id), status: 'running' }); store.close();
  await assert.rejects(f.service.cleanupProject({ projectId: f.project.id }), /处理完成/);
});
