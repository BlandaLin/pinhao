import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createService, defaultSettings, groupUnits } from './service.mjs';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256, validateTranslation } from '../exchange/index.mjs';

const testRoot = path.resolve(process.env.PINHAO_SERVICE_TEST_TEMP ?? 'local/source-engine-core-tests');
await mkdir(testRoot, { recursive: true });
const bundledPython = path.resolve('local/runtime/python/python.exe');
const pythonPath = await access(bundledPython).then(() => bundledPython, () => 'python');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);
async function pythonFixture(code, args) {
  await run(pythonPath, ['-B', '-c', `import sys;sys.path[:0]=['adapters/python','kits/workbench-tutorial/toolkit'];${code}`, ...args], { windowsHide: true });
}
async function hashes(directory, relative = '') {
  const entries = {};
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const file = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(entries, await hashes(directory, file));
    else entries[file] = sha256(await readFile(path.join(directory, file)));
  }
  return entries;
}
async function fixture(t, files, dependencyDir = path.resolve('local/dependencies')) {
  const root = await mkdtemp(path.join(testRoot, 'native-'));
  const gameDir = path.join(root, 'original');
  for (const [name, content] of Object.entries({ 'Game.exe': 'neutral executable fixture', 'save/file1.save': 'private fixture', ...files })) {
    const file = path.join(gameDir, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content);
  }
  const requests = [], nativeCalls = [], extractions = [];
  const native = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'), toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), dependencyDir, timeoutMs: 60000 });
  const worker = async (command, args, options) => {
    nativeCalls.push(command);
    if (command === 'extract') extractions.push(args);
    return native(command, args, options);
  };
  const open = () => createService({ dataDir: path.join(root, 'data'), worker, scriptTools: null, technicalProvider: async () => ({ decision: 'native', summary: 'Neutral native recipe fixture' }), provider: async ({ role, wire }) => {
    const payload = wire.payload; requests.push({ role, payload });
    const records = payload.units.map((unit) => {
      let translation;
      if (['display_name', 'speaker_name', 'database_name', 'database_nickname'].includes(unit.kind)) translation = payload.glossary.find((entry) => entry.source === unit.source)?.translation ?? '林';
      else translation = role === 'proofreading' ? unit.currentTranslation : `译文 ${unit.source}`;
      for (const entry of payload.glossary ?? []) translation = translation.replaceAll(entry.source, entry.translation);
      return { id: unit.id, translation, notes: '' };
    });
    return { records };
  } });
  let service = await open();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  await service.saveSettings({ ...defaultSettings(), connection: { baseUrl: 'http://localhost:1/v1', model: 'injected-neutral-provider' } });
  return { root, gameDir, requests, nativeCalls, extractions, get service() { return service; },
    async reopen(whileClosed) { await service.close(); await whileClosed?.(); service = await open(); return service; } };
}
async function pipeline(f) {
  const before = await hashes(f.gameDir);
  const project = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(project.status, 'ready', project.lastError);
  const baseline = (await f.service.listText({ projectId: project.id })).units;
  baseline.forEach((unit) => validateTranslation(unit, unit.translation));
  await f.service.startProject({ projectId: project.id });
  const deadline = Date.now() + 60000;
  let complete;
  while (Date.now() < deadline) {
    const detail = await f.service.getProject({ projectId: project.id });
    if (['paused', 'failed'].includes(detail.status)) throw new Error(`${detail.stage}: ${detail.lastError}`);
    if (detail.status === 'completed') { complete = detail; break; }
    await wait(15);
  }
  assert.ok(complete, 'Native source fixture did not complete');
  assert.equal(complete.skipped, 0, JSON.stringify(complete.issues));
  const units = (await f.service.listText({ projectId: project.id })).units;
  assert.ok(units.every((unit) => unit.status === 'proofread'));
  for (const unit of units) {
    validateTranslation(unit, unit.translation);
    assert.deepEqual(unit.translation.match(/\{\{[^{}]+\}\}/g) ?? [], unit.tokens);
    assert.equal(unit.sourceHash, baseline.find((old) => old.id === unit.id).sourceHash);
  }
  assert.equal(complete.builds.length, 1);
  assert.ok(f.nativeCalls.includes('roundtrip')); assert.ok(f.nativeCalls.includes('assemble'));
  assert.ok(f.nativeCalls.filter((command) => command === 'build').length >= 2, 'Includes first-scene native build and final build');
  assert.ok(f.requests.some((request) => request.role === 'translation')); assert.ok(f.requests.some((request) => request.role === 'proofreading'));
  const output = complete.builds[0].path;
  await assert.rejects(access(path.join(output, 'save/file1.save')), { code: 'ENOENT' });
  assert.deepEqual(await hashes(f.gameDir), before);
  const handoff = path.join(f.root, 'handoff.zip');
  await f.service.exportPackage({ projectId: project.id, filePath: handoff, profile: 'text' });
  assert.equal((await f.service.importPackage({ projectId: project.id, filePath: handoff })).accepted, 0);
  return { project, baseline, units, output, complete };
}

test('shared display groups stay atomic across files without losing neighboring scene units', () => {
  const make = (id, file, syncGroup) => ({ id, source: `neutral ${id}`, translation: '', context: { file, ...(syncGroup ? { syncGroup } : {}) } });
  const units = [make('title-info', 'info.json', 'title'), make('scene-a', 'project.json'), make('scene-b', 'other.json'), make('title-project', 'project.json', 'title'), make('scene-c', 'other.json')];
  const groups = groupUnits(units);
  const titles = groups.find((group) => group.some((unit) => unit.id === 'title-info'));
  assert.ok(titles.some((unit) => unit.id === 'title-project'));
  assert.equal(groups.filter((group) => group.some((unit) => unit.context.syncGroup === 'title')).length, 1);
  assert.deepEqual(groups.flat().map((unit) => unit.id).sort(), units.map((unit) => unit.id).sort());
  for (const group of groups.filter((group) => !group.some((unit) => unit.context.syncGroup))) assert.equal(new Set(group.map((unit) => unit.context.file)).size, 1);
});

test('shared display groups remain indivisible when they exceed the normal batch size', () => {
  const units = Array.from({ length: 19 }, (_, index) => ({ id: `linked-${index}`, source: 'neutral', translation: '', context: { file: `file-${index}`, syncGroup: 'linked-display' } }));
  assert.deepEqual(groupUnits(units).map((group) => group.length), [19]);
});

test('core + productWorker builds Tyrano jname, complete paragraphs and native controls', async (t) => {
  const source = '*start\n[chara_new name="lin" jname="Lin" storage="lin.png"]\n#lin:happy\nFirst line\nSecond line[r]Done[p]\n[glink text="Continue" target="*next"]\n[iscript]\nf.label="internal";\n[endscript]\n';
  const f = await fixture(t, { 'tyrano/tyrano.js': '// neutral marker', 'index.html': '<html><head></head><body></body></html>', 'data/scenario/first.ks': source, 'data/fgimage/lin.png': 'neutral asset bytes' });
  const result = await pipeline(f);
  assert.equal(result.project.engine, 'TyranoScript');
  assert.ok(result.baseline.some((unit) => unit.kind === 'display_name' && unit.source === 'Lin'));
  assert.ok(result.baseline.some((unit) => unit.source.startsWith('First line{{CTRL') && unit.source.includes('Second line')));
  const output = await readFile(path.join(result.output, 'data/scenario/first.ks'), 'utf8');
  assert.match(output, /name="lin" jname="林" storage="lin\.png"/);
  assert.ok(output.includes('#lin:happy')); assert.ok(output.includes('target="*next"')); assert.ok(output.includes('f.label="internal";'));
  assert.ok(output.includes('译文 First line\nSecond line[r]Done[p]'));
  assert.ok(output.includes('text="译文 Continue"'));
  assert.equal(await readFile(path.join(result.output, 'data/fgimage/lin.png'), 'utf8'), 'neutral asset bytes');
  assert.equal(f.requests.filter((request) => request.payload.task === 'glossary').length, 0);
  const nameTargets = f.requests.filter(request => request.role === 'translation').flatMap(request => request.payload.units)
    .filter(unit => unit.kind === 'display_name' && unit.source === 'Lin');
  assert.deepEqual(nameTargets.map(unit => unit.id), [result.baseline.find(unit => unit.kind === 'display_name' && unit.source === 'Lin').id]);
});

test('core + productWorker builds RenPy variables, markup and menu while preserving code and asset paths', async (t) => {
  const source = 'define lin = Character("Lin")\nimage bg = "images/back.png"\ninit python:\n    internal = "private-key-name"\nlabel start:\n    lin "Hello [player]. {b}Welcome{/b}"\n    menu:\n        "Enter" if ready:\n            jump house\nscreen controls():\n    textbutton _("Continue") action Return()\n    imagebutton:\n        idle "gui/start_idle.png"\n        hover "gui/start_hover.png"\n';
  const f = await fixture(t, { 'game/script.rpy': source, 'game/script.rpyc': 'obsolete compiled fixture', 'game/images/back.png': 'neutral background', 'game/gui/start_idle.png': 'neutral button', 'game/tl/other/script.rpy': 'translate other start:\n    "Other language"\n' });
  const result = await pipeline(f);
  assert.equal(result.project.engine, "Ren'Py");
  assert.ok(result.baseline.some((unit) => unit.kind === 'speaker_name' && unit.source === 'Lin'));
  assert.ok(result.baseline.some((unit) => unit.kind === 'dialogue' && unit.tokens.length === 3));
  assert.ok(!result.baseline.some((unit) => /private-key-name|images\/|gui\/|Other language/.test(unit.source)));
  const output = await readFile(path.join(result.output, 'game/script.rpy'), 'utf8');
  assert.ok(output.includes('Character("林")')); assert.ok(output.includes('译文 Hello [player]. {b}Welcome{/b}'));
  assert.ok(output.includes('"译文 Enter" if ready:')); assert.ok(output.includes('jump house')); assert.ok(output.includes('action Return()'));
  assert.ok(output.includes('internal = "private-key-name"')); assert.ok(output.includes('idle "gui/start_idle.png"'));
  assert.equal(await readFile(path.join(result.output, 'game/images/back.png'), 'utf8'), 'neutral background');
  await assert.rejects(access(path.join(result.output, 'game/script.rpyc')), { code: 'ENOENT' });
});

test('core + productWorker retains translated Godot source work when its matching runtime is absent', async (t) => {
  if (!(await access(path.resolve('local/dependencies/gdre/gdre_tools.exe')).then(() => true, () => false))) return t.skip('Prepare the fixed GDRETools dependency first');
  const source = '[gd_scene format=3]\n[ext_resource path="res://script.gd" id="1"]\n[node name="Menu" type="Control"]\ntext = "Continue"\nresource_name = "internal-id"\n[node name="Story" type="RichTextLabel"]\ntext = "Welcome [b]friend[/b]"\n';
  const f = await fixture(t, { 'project.godot': 'config_version=5\n', 'menu.tscn': source, 'script.gd': 'extends Control\n' });
  const before = await hashes(f.gameDir);
  const project = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(project.engine, 'Godot'); assert.equal(project.status, 'ready', project.lastError);
  await f.service.startProject({ projectId: project.id });
  let detail;
  const deadline = Date.now() + 60_000;
  do {
    detail = await f.service.getProject({ projectId: project.id });
    if (['paused', 'failed', 'completed'].includes(detail.status)) break;
    await wait(20);
  } while (Date.now() < deadline);
  assert.equal(detail.status, 'paused', JSON.stringify(detail));
  assert.match(detail.lastError, /matching Godot runtime/);
  assert.equal(detail.builds.length, 0);
  const units = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(units.length, 2);
  assert.ok(units.every(unit => unit.status === 'proofread'));
  for (const unit of units) validateTranslation(unit, unit.translation);
  assert.deepEqual(await hashes(f.gameDir), before);
});

test('core + productWorker rebuilds an XP3 into its original native carrier', async t => {
  const f = await fixture(t, { 'fixture.ks': '*start\nWelcome[r]friend[p]\n', 'asset.bin': 'neutral asset' });
  await pythonFixture('from pathlib import Path;import xp3_archive as x;p=Path(sys.argv[1]);x.pack(p/"data.xp3",[("scenario/first.ks",p/"fixture.ks"),("image/asset.bin",p/"asset.bin")]);(p/"fixture.ks").unlink();(p/"asset.bin").unlink()', [f.gameDir]);
  const result = await pipeline(f);
  assert.equal(result.project.engine, 'KiriKiri/KAG');
  const readback = path.join(f.root, 'readback');
  await pythonFixture('from pathlib import Path;import xp3_archive as x;import worker;x.unpack(Path(sys.argv[1]),Path(sys.argv[2]),worker)', [path.join(result.output, 'data.xp3'), readback]);
  assert.ok((await readFile(path.join(readback, 'scenario/first.ks'), 'utf16le')).includes('译文 Welcome[r]friend[p]'));
  assert.equal(await readFile(path.join(readback, 'image/asset.bin'), 'utf8'), 'neutral asset');
});

test('core + productWorker recovers RPYC-only scripts before translation and standalone assembly', async t => {
  const f = await fixture(t, { 'game/placeholder.txt': 'neutral' });
  await pythonFixture('from pathlib import Path;from test_renpy_native import compiled_fixture;Path(sys.argv[1],"game/script.rpyc").write_bytes(compiled_fixture())', [f.gameDir]);
  const result = await pipeline(f);
  assert.equal(result.project.engine, "Ren'Py");
  assert.equal(result.baseline.length, 1);
  assert.ok((await readFile(path.join(result.output, 'game/script.rpy'), 'utf8')).includes('译文 Welcome [player_name].'));
  await assert.rejects(access(path.join(result.output, 'game/script.rpyc')), { code: 'ENOENT' });
});

async function prepareFromDesktop(f, options = {}) {
  let project = await f.service.beginProject({ gameDir: f.gameDir, ...options });
  const projectId = project.id, deadline = Date.now() + 60000;
  while (project.status === 'preparing' && Date.now() < deadline) {
    await wait(20);
    project = await f.service.getProject({ projectId });
  }
  return project;
}

async function lcfFixture(t, engine, identified = true) {
  const codec = process.env.PINHAO_LCF2XML ?? path.resolve('local/dependencies/lcf/lcf2xml.exe');
  if (!await access(codec).then(() => true, () => false)) {
    t.skip('Prepare the pinned liblcf codec first');
    return;
  }
  const f = await fixture(t, {}, path.dirname(path.dirname(codec)));
  await pythonFixture(
    'from pathlib import Path;from test_lcf import make_game;make_game(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3],identified=sys.argv[4]=="yes")',
    [f.root, codec, engine, identified ? 'yes' : 'no']);
  f.gameDir = path.join(f.root, 'game');
  await writeFile(path.join(f.gameDir, 'RPG_RT.ini'), '[EasyRPG]\r\nEncoding=932\r\n');
  return { f, codec };
}

async function confirmLcfDialogue(service, projectId) {
  const { units } = await service.listText({ projectId });
  const unit = units.find(unit => unit.kind === 'dialogue');
  assert.equal(unit.source, 'こんにちは。{{LINE0001}}Neutral second line.');
  return service.saveText({ projectId, unitId: unit.id, expectedRevision: unit.revision,
    translation: '渡船到了。{{LINE0001}}请上船。', notes: '人工核对', action: 'confirm' });
}

async function checkLcfExport(f, codec, projectId, engine) {
  const build = await f.service.buildProject({ projectId, outputDir: path.join(f.root, 'localized') });
  await pythonFixture(
    'from pathlib import Path;import lcf_native as l;import xml.etree.ElementTree as E;p=Path(sys.argv[1]);xml=l.convert(Path(sys.argv[2]),p/"Map0001.lmu",Path(sys.argv[3]),"936",sys.argv[4]);assert [entry.text for entry in E.parse(xml).iter("string")][:2]==["渡船到了。","请上船。"]',
    [build.path, codec, path.join(f.root, 'readback'), engine]);
  assert.deepEqual(build.launchArgs, ['--encoding', '936']);
  assert.match(await readFile(path.join(build.path, 'RPG_RT.ini'), 'utf8'), /^Encoding=936$/m);
  assert.deepEqual(await readFile(path.join(build.path, 'RPG_RT.exe')), await readFile(path.join(f.gameDir, 'RPG_RT.exe')));
  await assert.rejects(access(path.join(build.path, 'Save01.lsd')), { code: 'ENOENT' });
}

function removeLcfProjectFields(project) {
  const db = new DatabaseSync(path.join(project.workspaceDir, 'pinhao.sqlite'));
  try {
    db.prepare("UPDATE projects SET body=json_remove(body,'$.lcfEngine','$.lcfEngineSource','$.lcfEngineEvidence') WHERE id=?").run(project.id);
  } finally { db.close(); }
}

for (const engine of ['2k', '2k3']) test('LCF ' + engine + ' exports a reopened human edit with the frozen generation and code pages', async t => {
  const setup = await lcfFixture(t, engine);
  if (!setup) return;
  const { f, codec } = setup, original = await hashes(f.gameDir);
  const project = await prepareFromDesktop(f), projectId = project.id;
  assert.equal(project.status, 'ready', project.lastError);
  assert.equal(project.engine, 'RPG Maker 2000/2003');
  assert.equal(project.lcfEngine, engine);
  assert.equal(project.lcfEngineSource, 'database');
  assert.ok(project.lcfEngineEvidence);
  const metadataFile = path.join(f.extractions[0].workspaceDir, 'technical/product-source.json');
  const metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
  assert.equal(metadata.lcfEngine, engine);
  assert.equal(metadata.lcfEngineSource, project.lcfEngineSource);
  assert.equal(metadata.sourceEncoding, '932');
  assert.equal(metadata.targetEncoding, '936');
  const final = await confirmLcfDialogue(f.service, projectId);
  const legacy = engine === '2k3';
  await f.reopen(async () => {
    removeLcfProjectFields(project);
    if (legacy) {
      delete metadata.lcfEngine;
      delete metadata.lcfEngineSource;
      delete metadata.lcfEngineEvidence;
      await writeFile(metadataFile, JSON.stringify(metadata));
    }
  });
  const reopened = await f.service.reconnectProject({ workspaceDir: project.workspaceDir });
  assert.equal(reopened.lcfEngine, engine);
  assert.equal(reopened.lcfEngineSource, legacy ? 'legacy-unconfirmed' : 'database');
  const restored = (await f.service.listText({ projectId })).units.find(unit => unit.id === final.id);
  assert.deepEqual(restored, final);
  await checkLcfExport(f, codec, projectId, engine);
  assert.deepEqual(await hashes(f.gameDir), original);
  if (legacy) {
    await f.service.saveText({ projectId, unitId: final.id, expectedRevision: final.revision,
      translation: final.translation + '😀', action: 'confirm' });
    const outputDir = path.join(f.root, 'unencodable');
    await assert.rejects(f.service.buildProject({ projectId, outputDir }), /encod/i);
    await assert.rejects(access(outputDir), { code: 'ENOENT' });
    assert.deepEqual(await hashes(f.gameDir), original);
  }
});

test('LCF explicit generation retry extracts a new workbench and preserves the accepted dialogue', async t => {
  const setup = await lcfFixture(t, '2k3', false);
  if (!setup) return;
  const { f } = setup;
  const pending = await prepareFromDesktop(f), projectId = pending.id;
  assert.equal(pending.lcfEngineSource, 'unconfirmed');
  assert.equal(pending.total, 0);
  const first = await f.service.retryAdaptation({ projectId, lcfEngine: '2k3' });
  assert.equal(first.status, 'ready', first.lastError);
  assert.equal(first.lcfEngineSource, 'explicit');
  const firstWorkbench = f.extractions.at(-1).workspaceDir;
  const final = await confirmLcfDialogue(f.service, projectId);
  const second = await f.service.retryAdaptation({ projectId, lcfEngine: '2k' });
  assert.equal(second.status, 'ready', second.lastError);
  assert.equal(second.lcfEngine, '2k');
  assert.equal(f.extractions.at(-1).lcfEngine, '2k');
  assert.notEqual(f.extractions.at(-1).workspaceDir, firstWorkbench);
  const frozenMode = async workbench => JSON.parse(await readFile(path.join(workbench, 'technical/product-source.json'), 'utf8')).lcfEngine;
  assert.equal(await frozenMode(firstWorkbench), '2k3');
  assert.equal(await frozenMode(f.extractions.at(-1).workspaceDir), '2k');
  assert.deepEqual((await f.service.listText({ projectId })).units.find(unit => unit.id === final.id), final);
});

test('LCF detection conflicts and an invalid historical record leave the original workbench and human revision intact', async t => {
  const setup = await lcfFixture(t, '2k');
  if (!setup) return;
  const { f } = setup;
  const conflict = await prepareFromDesktop(f, { lcfEngine: '2k3' }), projectId = conflict.id;
  assert.equal(conflict.status, 'paused');
  assert.equal(conflict.lcfEngine, '2k');
  assert.equal(conflict.lcfSelectionRequired, true);
  assert.match(conflict.lastError, /冲突/);
  assert.equal(conflict.total, 0);
  const accepted = await f.service.retryAdaptation({ projectId, lcfEngine: '2k' });
  assert.equal(accepted.status, 'ready', accepted.lastError);
  assert.equal(accepted.lcfEngineSource, 'explicit');
  const final = await confirmLcfDialogue(f.service, projectId);
  const workbench = f.extractions.at(-1).workspaceDir, frozenFile = path.join(workbench, 'technical/product-source.json');
  const frozen = await readFile(frozenFile, 'utf8');
  const rejected = await f.service.retryAdaptation({ projectId, lcfEngine: '2k3' });
  assert.match(rejected.lastError, /冲突/);
  assert.equal(rejected.lcfEngine, '2k');
  assert.equal(rejected.total, accepted.total);
  assert.equal(await readFile(frozenFile, 'utf8'), frozen);
  const damaged = JSON.stringify({ ...JSON.parse(frozen), lcfEngine: 'unknown' });
  await f.reopen(async () => {
    removeLcfProjectFields(conflict);
    await writeFile(frozenFile, damaged);
  });
  const reopened = await f.service.getProject({ projectId });
  assert.equal(reopened.lcfNeedsNewProject, true);
  assert.match(reopened.lastError, /另建工程/);
  await assert.rejects(f.service.buildProject({ projectId }), /另建工程/);
  assert.equal(await readFile(frozenFile, 'utf8'), damaged);
  assert.deepEqual((await f.service.listText({ projectId })).units.find(unit => unit.id === final.id), final);
});

test('mixed RenPy patch keeps the corrupt winner and exports the reopened human edit', async t => {
  const f = await fixture(t, {});
  await pythonFixture('from pathlib import Path;from test_renpy_native import mixed_archives_fixture;mixed_archives_fixture(Path(sys.argv[1]))', [f.gameDir]);
  const originals = await hashes(f.gameDir);
  const project = await prepareFromDesktop(f), projectId = project.id;
  assert.equal(project.status, 'ready', project.lastError);
  assert.equal(project.adaptationPending, true);
  assert.equal(project.coverage.needsAdaptation, true);
  assert.ok(project.coverage.triggers.includes('partial-extraction'));
  const failures = project.coverage.extractionIssues.filter(item => item.kind === 'compiled_script_decompile_failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].file, 'game/chapter.rpyc');
  assert.equal(failures[0].origin, 'game/zzpatch.rpa');
  assert.equal(failures[0].category, 'extraction-failure');
  const { units } = await f.service.listText({ projectId });
  assert.deepEqual(units.map(unit => unit.source).sort(), ['Keep this line.', 'The independent chapter opens.']);
  const chapter = units.find(unit => unit.context.file === 'game/independent.rpy');
  const translation = '独立章节开始。';
  const final = await f.service.saveText({ projectId, unitId: chapter.id, expectedRevision: chapter.revision, translation, action: 'confirm' });
  const reopened = await f.reopen();
  assert.equal((await reopened.reconnectProject({ workspaceDir: project.workspaceDir })).id, projectId);
  const restored = (await reopened.listText({ projectId })).units.find(unit => unit.id === chapter.id);
  assert.equal(restored.translation, translation);
  assert.equal(restored.confirmation.source, 'human');
  assert.equal(restored.revision, final.revision);
  const build = await reopened.buildProject({ projectId, outputDir: path.join(f.root, 'localized') });
  assert.equal(build.checks.find(check => check.name === '资源文字覆盖').status, 'pending');
  const game = path.join(build.path, 'game');
  assert.deepEqual((await readdir(game)).sort(), ['base.rpa', 'independent.rpy', 'independent.rpyc', 'zzpatch.rpa']);
  assert.ok((await readFile(path.join(game, 'independent.rpy'), 'utf8')).includes(translation));
  for (const name of ['base.rpa', 'zzpatch.rpa']) assert.equal(sha256(await readFile(path.join(game, name))), originals['game/' + name]);
  assert.deepEqual(await hashes(f.gameDir), originals);
});

test('RenPy refuses standalone delivery when every winning script is corrupt', async t => {
  const f = await fixture(t, { 'game/placeholder.txt': 'neutral' });
  await pythonFixture('from pathlib import Path;from test_source_worker import rpa;rpa(Path(sys.argv[1], "game", "scripts.rpa"), {"chapter.rpyc": b"corrupt"})', [f.gameDir]);
  const project = await prepareFromDesktop(f), projectId = project.id;
  assert.equal(project.status, 'failed');
  assert.equal(project.total, 0);
  const outputDir = path.join(f.root, 'localized');
  await assert.rejects(f.service.buildProject({ projectId, outputDir }), /提取与原样回写/);
  assert.deepEqual(project.builds, []);
  await assert.rejects(access(outputDir), { code: 'ENOENT' });
});

test('core + productWorker builds PGMM synchronized titles and text without changing scene or resource IDs', async (t) => {
  const source = { textList: [{ id: 8, name: 'InternalLabel', folder: false, text: { ja_JP: 'Welcome' } }], gameInformation: { title: 'Neutral' }, sceneList: [{ id: 1 }] };
  const f = await fixture(t, { 'project.json': JSON.stringify(source), 'info.json': '{"title":"Neutral"}' });
  const result = await pipeline(f);
  assert.equal(result.project.engine, 'Pixel Game Maker MV');
  const output = JSON.parse(await readFile(path.join(result.output, 'project.json'), 'utf8'));
  assert.equal(output.textList[0].text.ja_JP, '译文 Welcome'); assert.equal(output.gameInformation.title, '译文 Neutral');
  assert.equal(JSON.parse(await readFile(path.join(result.output, 'info.json'), 'utf8')).title, output.gameInformation.title);
  assert.equal(output.textList[0].id, 8); assert.equal(output.textList[0].name, 'InternalLabel'); assert.deepEqual(output.sceneList, source.sceneList);
});

test('core + productWorker exports a completed MV build as JoiPlay RGA', async t => {
  const f = await fixture(t, {});
  await pythonFixture('from pathlib import Path;from test_rpgmaker import json_game;p=json_game(Path(sys.argv[1]));(p/"index.html").write_text("<html>neutral entry</html>",encoding="utf-8")', [f.gameDir]);
  const result = await pipeline(f);
  const filePath = path.join(f.root, 'neutral-game-JoiPlay.rga');
  const exported = await f.service.exportRelease({ projectId: result.project.id, filePath, target: 'joiplay' });
  assert.equal(exported.path, filePath);
  assert.deepEqual(exported.warnings, ['插件 PinhaoAssist.js 引用了桌面接口，请在手机上检查对应功能']);
  assert.equal(result.complete.builds[0].nameIdentity.status, 'needs-review', 'The placeholder fixture has no real engine getter to certify');
  assert.equal(result.complete.builds[0].checks.find(check => check.name === '名称逻辑兼容检查').status, 'pending');
  assert.ok(f.nativeCalls.includes('mobileZip'));
  await pythonFixture('import zipfile,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;assert "execFile=index.html" in z.read("game.cfg").decode();assert "type=html" in z.read("game.cfg").decode();assert "Game.exe" not in z.namelist();assert "save/file1.save" not in z.namelist();assert json.loads(z.read("PinHao-mobile-report.json"))["phoneRuntimeVerified"] is False', [filePath]);
  await pythonFixture('import zipfile,json;from rpgmaker_plugins import inspect_plugins;z=zipfile.ZipFile(sys.argv[1]);report=json.loads(z.read("PinHao-mobile-report.json"));assert report["resourcePreflight"]["automaticRepairs"]==[];p=inspect_plugins(z.read("js/plugins.js").decode("utf-8-sig"));assert not p["unresolved"];assert p["plugins"][0]["name"]=="PinHaoNameIdentity";assert {"PinHaoLocalization","PinhaoAssist"}.issubset({row["name"] for row in p["plugins"]})', [filePath]);
});

for (const bundle of [false, true]) test(`core + productWorker rebuilds Unity ${bundle ? 'UnityFS' : 'SerializedFile'} text into its native carrier`, async t => {
  if (!(await access(path.resolve('local/dependencies/unitypy/UnityPy/__init__.py')).then(() => true, () => false))) return t.skip('Prepare the fixed UnityPy dependency first');
  const f = await fixture(t, {});
  await pythonFixture(`from pathlib import Path;from test_unity_native import unity_game;unity_game(Path(sys.argv[1]),bundle=${bundle ? 'True' : 'False'})`, [f.root]);
  f.gameDir = path.join(f.root, 'game');
  const result = await pipeline(f);
  assert.equal(result.project.engine, 'Unity');
  assert.equal(result.units.length, 9);
  assert.ok(result.baseline.some(unit => unit.source.includes('Welcome') && unit.tokens.length === 3));
  assert.ok(!result.baseline.some(unit => /INTERNAL|@goto/.test(unit.source)));
  const carrier = path.join(result.output, 'Fixture_Data', bundle ? 'text.bundle' : 'resources.assets');
  await pythonFixture('import unity_native as a,json;from pathlib import Path;_,top=a.load_carrier(Path(sys.argv[1]));trees={obj.path_id:obj.parse_as_dict() for obj in a.objects(top).values()};assert trees[7]["m_Text"]=="译文 Start adventure";assert trees[9]["m_Text"]=="INTERNAL_LOGIC_TEXT";assert json.loads(trees[1]["m_Script"])["id"]=="welcome_event";assert json.loads(trees[1]["m_Script"])["lines"][0]["message"]=="译文 Take your time.";assert "voice01.ogg" in trees[2]["m_Script"]', [carrier]);
  await assert.rejects(access(path.join(result.output, 'save01.sav')), { code: 'ENOENT' });
  await assert.rejects(f.service.exportRelease({ projectId: result.project.id, filePath: path.join(f.root, 'unsupported.rga'), target: 'joiplay' }), /MV.*MZ/);
});
