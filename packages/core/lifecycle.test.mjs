import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { createStore as createDatabaseStore } from './store.mjs';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256 } from '../exchange/index.mjs';
import { createRecordSourceReader } from '../technical/adaptation/record-context.mjs';
import { readTable } from '../technical/adaptation/table-format.mjs';

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
async function eventually(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await tick(); }
  throw new Error('Lifecycle fixture timed out');
}
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-life-'));
  const dataDir = path.join(root, 'data'), gameDir = path.join(root, 'original');
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), 'original');
  const units = options.units ?? Array.from({ length: 3 }, (_, i) => ({ id: `line-${i}`, kind: 'message', source: `neutral line ${i}`, context: { file: `scene-${i}` }, tokens: [] }));
  const requests = [], commands = [];
  const worker = async (command, args, control) => {
    commands.push(command);
    const override = await options.worker?.(command, args, control);
    if (override !== undefined) return override;
    if (command === 'catalog') return {};
    if (command === 'probe') return { engine: 'MV' };
    if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); await writeFile(path.join(args.workspaceDir, 'baseline.txt'), 'frozen'); return { units, workspaceDir: args.workspaceDir }; }
    if (command === 'roundtrip' || command === 'validate') return {};
    if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); return { buildDir: args.outputDir }; }
    if (command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'Game.exe'), 'neutral executable'); return { outputDir: args.outputDir, launchPath: path.join(args.outputDir, 'Game.exe') }; }
    throw new Error(`Unexpected fixture worker ${command}`);
  };
  const open = () => createService({ dataDir, worker, scriptTools: null, onChanged: options.onChanged,
    technicalProvider: async () => ({ decision: 'native', summary: 'neutral technical fixture' }), provider: async (args) => {
    const payload = args.wire.payload; requests.push({ role: args.role, ...payload });
    if (options.provider) return options.provider(args, payload);
    if (args.role === 'proofreading') {
      const edits = payload.reviewScope?.stage === 'consistency' ? [] : payload.units.map(unit => ({ id: unit.id,
        expectedRevision: unit.revision, translation: `${unit.currentTranslation}。` }));
      return { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id), edits,
        issues: edits.map(edit => ({ unitId: edit.id, kind: 'correction', resolution: 'fixed', message: '补齐中性句子的标点' })) } };
    }
    return { records: payload.units.map((unit) => ({ id: unit.id, translation: `译文 ${unit.source}` })) };
  } });
  let service = await open();
  const reopen = async () => { await service.close(); service = await open(); return service; };
  await service.saveSettings({ ...defaultSettings(), connection: { baseUrl: 'http://localhost:1/v1', model: 'neutral-fixture', ...options.capacity }, concurrency: 1 });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { service, reopen, root, dataDir, gameDir, requests, commands, worker };
}
async function complete(service, id) { return eventually(async () => { const project = await service.getProject({ projectId: id }); return project.status === 'completed' && project; }); }
async function accept(service, id, index, translation = '已有译文', action = 'confirm') { const unit = (await service.listText({ projectId: id })).units[index]; return service.saveText({ projectId: id, unitId: unit.id, translation, expectedRevision: unit.revision, action }); }

test('beginProject publishes a cancellable preparation and createProject retains its await-ready contract', async (t) => {
  let block = true, aborted = false;
  const entered = deferred();
  const f = await fixture(t, { worker: async (command, args, { signal }) => {
    if (command === 'extract' && block) {
      entered.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; setTimeout(resolve, 30); }, { once: true }));
      return { workspaceDir: args.workspaceDir, units: [] };
    }
  } });
  const project = await f.service.beginProject({ gameDir: f.gameDir });
  assert.equal(project.status, 'preparing'); await entered.promise;
  const paused = await f.service.cancelProject({ projectId: project.id });
  assert.equal(aborted, true); assert.equal(paused.status, 'paused'); assert.equal(paused.stage, '准备已取消');
  assert.equal(paused.total, 0); assert.equal(f.commands.includes('roundtrip'), false);
  assert.equal(paused.issues.filter((issue) => issue.category === 'adapter').length, 0);
  block = false;
  assert.equal((await f.service.startProject({ projectId: project.id })).status, 'ready');
  assert.equal((await f.service.getProject({ projectId: project.id })).total, 3);
  const second = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(second.status, 'ready');
});

test('deleting during preparation waits for cancellation and removes all project records', async (t) => {
  const entered = deferred(); let workerSettled = false;
  const f = await fixture(t, { worker: async (command, args, { signal }) => {
    if (command === 'extract') {
      entered.resolve(); await new Promise((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 35), { once: true }));
      workerSettled = true; return { workspaceDir: args.workspaceDir, units: [] };
    }
  } });
  const project = await f.service.beginProject({ gameDir: f.gameDir }); await entered.promise;
  const deleted = await f.service.deleteProject({ projectId: project.id, removeWorkspace: true });
  assert.equal(workerSettled, true); assert.equal(deleted.deleted, true);
  assert.equal((await f.service.snapshot()).projects.length, 0);
  await assert.rejects(f.service.getProject({ projectId: project.id }), /项目列表重新选择/);
  await assert.rejects(stat(project.workspaceDir), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'original');
});

test('prepareProject retry preserves human confirmation, notes origin and committed review records', async t => {
  const f = await fixture(t);
  const { id: projectId } = await f.service.beginProject({ gameDir: f.gameDir });
  await eventually(async () => (await f.service.getProject({ projectId })).status === 'ready');
  const [first, second] = (await f.service.listText({ projectId })).units;
  await f.service.saveText({ projectId, unitId: second.id, expectedRevision: second.revision, translation: '待校对译文' });
  await f.service.startProject({ projectId, mode: 'proofreading' });
  await complete(f.service, projectId);
  await f.service.saveText({ projectId, unitId: first.id, expectedRevision: first.revision,
    translation: '人工定稿。', notes: '保留这条人工备注', action: 'confirm' });
  const before = (await f.service.listText({ projectId })).units;
  assert.equal(before[0].confirmation.source, 'human');
  assert.equal(before[0].notesOrigin, 'human');
  assert.equal(before[0].status, 'proofread');
  assert.ok(before[1].review.reviewId);
  for (const field of ['confirmation', 'notesOrigin', 'review']) assert.equal(Object.hasOwn(before[2], field), false);

  const store = createStore(f.dataDir);
  try { store.patchProject(projectId, { prepared: false }); } finally { store.close(); }
  assert.equal((await f.service.startProject({ projectId })).status, 'ready');
  assert.equal(f.commands.filter(command => command === 'extract').length, 2);
  const after = (await f.service.listText({ projectId })).units;
  assert.deepEqual(after.map(unit => unit.id), before.map(unit => unit.id));
  for (const [index, unit] of before.entries()) {
    for (const field of ['translation', 'notes', 'revision', 'status', 'confirmation', 'notesOrigin', 'review']) {
      assert.equal(Object.hasOwn(after[index], field), Object.hasOwn(unit, field), field);
      assert.deepEqual(after[index][field], unit[field], field);
    }
  }
});

test('cancel waits for model cancellation and retains accepted revisions', async (t) => {
  const entered = deferred(); let settled = false;
  const f = await fixture(t, { provider: async ({ signal }) => {
    entered.resolve(); await new Promise((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 30), { once: true }));
    settled = true; throw new Error('aborted fixture');
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const accepted = await accept(f.service, project.id, 0);
  await f.service.startProject({ projectId: project.id, mode: 'translation' }); await entered.promise;
  assert.equal((await f.service.cancelProject({ projectId: project.id })).status, 'paused');
  assert.equal(settled, true);
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units[0], accepted);
});

test('delete defaults to records only; workspace cleanup retains every game and save', async (t) => {
  const f = await fixture(t);
  const first = await f.service.createProject({ gameDir: f.gameDir });
  await accept(f.service, first.id, 0);
  const firstBuild = await f.service.buildProject({ projectId: first.id });
  const defaultDeletion = await f.service.deleteProject({ projectId: first.id });
  assert.ok(defaultDeletion.retainedPaths.includes(first.workspaceDir));
  assert.ok((await stat(firstBuild.launchPath)).isFile());
  assert.equal(await readFile(path.join(first.workspaceDir, 'workbench', 'baseline.txt'), 'utf8'), 'frozen');
  const second = await f.service.createProject({ gameDir: f.gameDir });
  const internal = await f.service.buildProject({ projectId: second.id });
  await mkdir(path.join(internal.path, 'save')); await writeFile(path.join(internal.path, 'save/file1.rmmzsave'), 'private progress');
  const external = await f.service.buildProject({ projectId: second.id, outputDir: path.join(f.root, 'external-game') });
  const saveCache = path.join(second.workspaceDir, 'samples', 'save');
  await mkdir(saveCache, { recursive: true }); await writeFile(path.join(saveCache, 'file1.rpgsave'), 'also progress');
  const deletion = await f.service.deleteProject({ projectId: second.id, removeWorkspace: true });
  assert.equal(deletion.deleted, true); assert.ok(deletion.retainedPaths.includes(internal.path)); assert.ok(deletion.retainedPaths.includes(external.path));
  assert.ok((await stat(internal.launchPath)).isFile()); assert.ok((await stat(external.launchPath)).isFile());
  assert.equal(await readFile(path.join(internal.path, 'save/file1.rmmzsave'), 'utf8'), 'private progress');
  assert.equal(await readFile(path.join(saveCache, 'file1.rpgsave'), 'utf8'), 'also progress');
  assert.ok(deletion.retainedPaths.includes(second.workspaceDir));
  assert.equal(await readFile(path.join(second.workspaceDir, 'workbench', 'baseline.txt'), 'utf8'), 'frozen');
  const store = createStore(f.dataDir);
  assert.equal(store.one('projects', second.id), undefined);
  for (const table of ['units', 'revisions', 'tasks', 'issues', 'builds', 'imports']) assert.equal(store.all(table, second.id).length, 0);
  assert.ok(store.one('settings', 'global')); store.close();
});

test('delete waits for a direct build to abort before deleting its library entry', async (t) => {
  const entered = deferred();
  const f = await fixture(t, { worker: async (command, args, { signal }) => {
    if (command === 'assemble') { entered.resolve(); await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })); return { outputDir: args.outputDir }; }
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const build = f.service.buildProject({ projectId: project.id });
  const rejection = assert.rejects(build, /abort/i); await entered.promise;
  assert.equal((await f.service.deleteProject({ projectId: project.id })).deleted, true); await rejection;
  assert.equal((await f.service.snapshot()).projects.length, 0);
});

test('translation-only preserves accepted text and emits no proofreading requests', async (t) => {
  const f = await fixture(t), project = await f.service.createProject({ gameDir: f.gameDir });
  const accepted = await accept(f.service, project.id, 0);
  await f.service.startProject({ projectId: project.id, mode: 'translation' }); const result = await complete(f.service, project.id);
  assert.equal(result.runMode, 'translation'); assert.equal(result.done, 3); assert.equal(result.translated, 2); assert.equal(result.proofread, 1);
  assert.deepEqual(f.requests.map((request) => request.role), ['translation', 'translation']);
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units[0], accepted);
  const count = f.requests.length; await f.service.startProject({ projectId: project.id, mode: 'translation' }); const repeated = await complete(f.service, project.id);
  assert.equal(f.requests.length, count); assert.equal(result.builds.at(-1).id, repeated.builds.at(-1).id);
});

test('proofreading-only works from current accepted translations and preserves pending originals', async (t) => {
  const f = await fixture(t), project = await f.service.createProject({ gameDir: f.gameDir });
  await accept(f.service, project.id, 0, '首份译文', 'save'); await accept(f.service, project.id, 1, '次份译文', 'save');
  const before = (await f.service.listText({ projectId: project.id })).units;
  await f.service.startProject({ projectId: project.id, mode: 'proofreading' }); const result = await complete(f.service, project.id);
  assert.equal(result.pending, 1); assert.equal(result.runMode, 'proofreading');
  assert.ok(f.requests.every((request) => request.role === 'proofreading'));
  const scenes = f.requests.filter(request => request.reviewScope?.stage === 'scene');
  const consistency = f.requests.filter(request => request.reviewScope?.stage === 'consistency');
  assert.deepEqual(scenes.flatMap((request) => request.units.map((unit) => unit.id)).sort(),
    before.slice(0, 2).map((unit) => unit.id).sort());
  assert.deepEqual(scenes.flatMap((request) => request.units.map((unit) => unit.currentTranslation)), ['首份译文', '次份译文']);
  assert.deepEqual(consistency, [], 'Healthy reviewed scenes do not buy a second whole-round review');
  assert.equal(result.proofread, 2);
  assert.equal(result.reviewRound.stage, 'committed');
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units[2], before[2]);
  assert.equal((await f.service.listText({ projectId: project.id })).units[0].translation, '首份译文。');
});

test('paused proofreading resumes its persisted scope without proofreading accepted results twice', async (t) => {
  let calls = 0, fail = true;
  const f = await fixture(t, { capacity: { contextWindow: 32768, maxOutputTokens: 8192 }, units: Array.from({ length: 3 }, (_, i) => ({
    id: `line-${i}`, kind: 'message', source: `neutral line ${i}. ${'A complete neutral scene needs an uninterrupted review. '.repeat(150)}`, tokens: [],
    context: { file: `scene-${i}` },
  })), provider: async (args, payload) => {
    if (++calls === 2 && fail) { const error = new Error('fixture unauthorized'); error.status = 401; throw error; }
    const edits = payload.reviewScope?.stage === 'consistency' ? [] : payload.units.map(unit => ({ id: unit.id, translation: `${unit.currentTranslation}。` }));
    return { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id), edits,
      issues: edits.map(edit => ({ unitId: edit.id, kind: 'correction', resolution: 'fixed', message: '补齐中性标点' })) } };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await accept(f.service, project.id, 0, '已有译文', 'save'); await accept(f.service, project.id, 1, '已有译文', 'save');
  await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
  await eventually(async () => (await f.service.getProject({ projectId: project.id })).status === 'paused');
  await f.service.cancelProject({ projectId: project.id });
  const before = (await f.service.listText({ projectId: project.id })).units;
  const requestsBeforeResume = f.requests.length;
  fail = false; await f.service.startProject({ projectId: project.id }); await complete(f.service, project.id);
  assert.equal(calls, 3);
  const resumed = f.requests.slice(requestsBeforeResume);
  assert.deepEqual(resumed.filter(request => request.reviewScope?.stage === 'scene').flatMap(request => request.units.map(unit => unit.id)), [before[1].id]);
  assert.deepEqual(resumed.filter(request => request.reviewScope?.stage === 'consistency'), [], 'Saved healthy candidates need no extra consistency request');
  const after = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(before[0].translation, '已有译文', 'The first scene candidate remains provisional before the whole review commits');
  assert.equal(after[0].translation, `${before[0].translation}。`); assert.equal(after[0].revision, before[0].revision + 1);
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units[2], before[2]);
});

test('repeating an unchanged proofreading pass completes without stranding translated units', async (t) => {
  const f = await fixture(t, { provider: async (args, payload) => ({ records: payload.units.map(unit => ({ id: unit.id, translation: unit.currentTranslation })) }) });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const accepted = await accept(f.service, project.id, 0, '准确的既有译文', 'save');
  for (let pass = 0; pass < 3; pass++) {
    await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
    const result = await complete(f.service, project.id);
    assert.equal(result.proofread, 1);
    assert.equal(f.requests.length, pass + 1);
    assert.deepEqual(f.requests.slice(pass).map(request => request.reviewScope.stage), ['scene']);
    assert.equal(result.reviewRound.stage, 'committed');
    const current = (await f.service.listText({ projectId: project.id })).units[0];
    assert.equal(current.translation, accepted.translation);
    assert.equal(current.revision, accepted.revision);
  }
});

test('repair targets skipped records and leaves healthy accepted and never-attempted text intact', async (t) => {
  const f = await fixture(t), project = await f.service.createProject({ gameDir: f.gameDir });
  const accepted = await accept(f.service, project.id, 0);
  const store = createStore(f.dataDir), skipped = store.units(project.id)[1];
  store.putUnit(project.id, { ...skipped, status: 'skipped', skipRole: 'translation' }); store.close();
  const before = (await f.service.listText({ projectId: project.id })).units;
  await f.service.startProject({ projectId: project.id, mode: 'repair' }); const result = await complete(f.service, project.id);
  assert.equal(result.pending, 1); assert.equal(result.skipped, 0); assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests.map(request => request.reviewScope?.stage ?? request.role), ['translation', 'scene']);
  assert.ok(f.requests.every((request) => request.units.length === 1 && request.units[0].id === skipped.id));
  const after = (await f.service.listText({ projectId: project.id })).units;
  assert.deepEqual(after[0], accepted); assert.deepEqual(after[2], before[2]);
});

test('invalid modes and proofreading an empty baseline fail before dispatch', async (t) => {
  const f = await fixture(t), project = await f.service.createProject({ gameDir: f.gameDir });
  await assert.rejects(f.service.startProject({ projectId: project.id, mode: 'other' }), /阶段无效/);
  await assert.rejects(f.service.startProject({ projectId: project.id, mode: 'proofreading' }), /尚无可校对/);
  assert.equal(f.requests.length, 0); assert.equal((await f.service.getProject({ projectId: project.id })).status, 'ready');
});

test('proofreading reviews accepted scenes without a paid glossary prerequisite', async (t) => {
  const f = await fixture(t, { units: [
    { id: 'accepted', kind: 'message', source: 'アルファ ready', tokens: [], context: { file: 'accepted' } },
    { id: 'pending', kind: 'message', source: 'ベータ ready', tokens: [], context: { file: 'pending' } },
  ], provider: async (args, payload) => ({ records: payload.units.map((unit) => ({ id: unit.id, translation: payload.reviewScope?.stage === 'consistency' ? unit.currentTranslation : `${unit.currentTranslation}。` })) }) });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await accept(f.service, project.id, 0, '已有译文', 'save');
  await f.service.startProject({ projectId: project.id, mode: 'proofreading' }); await complete(f.service, project.id);
  assert.equal(f.requests.length, 1); assert.ok(f.requests.every((request) => request.role === 'proofreading'));
  assert.deepEqual(f.requests.map(request => request.reviewScope?.stage), ['scene']);
  assert.deepEqual(f.requests[0].units.map((unit) => unit.source), ['アルファ ready']);
  assert.equal((await f.service.listText({ projectId: project.id })).units[1].revision, 0);
});

test('repair does not invent a paid name-rewrite job for healthy accepted scenes', async (t) => {
  const f = await fixture(t, { units: [
    { id: 'name', kind: 'database_name', source: 'アルファ', tokens: [] },
    { id: 'known-conflict', kind: 'message', source: 'アルファ ready', tokens: [], context: { file: 'conflict' } },
    { id: 'pending', kind: 'message', source: 'ベータ ready', tokens: [], context: { file: 'pending' } },
  ], provider: async (args, payload) => ({ records: payload.units.map((unit) => ({ id: unit.id, translation: unit.currentTranslation.replaceAll('アルファ', '甲名') })) }) });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const name = await accept(f.service, project.id, 0, '甲名'); await accept(f.service, project.id, 1, 'アルファ standby');
  const pending = (await f.service.listText({ projectId: project.id })).units[2];
  await f.service.startProject({ projectId: project.id, mode: 'repair' }); await complete(f.service, project.id);
  assert.equal(f.requests.length, 0);
  const after = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(after[1].translation, 'アルファ standby'); assert.deepEqual(after[0], name); assert.deepEqual(after[2], pending);
});

test('workspace cleanup rejects a changed ownership path and leaves its files and library entry intact', async (t) => {
  const f = await fixture(t), project = await f.service.createProject({ gameDir: f.gameDir });
  const store = createDatabaseStore(project.workspaceDir); store.put('projects', { ...store.one('projects', project.id), workspaceDir: f.gameDir }); store.close();
  await assert.rejects(f.service.deleteProject({ projectId: project.id, removeWorkspace: true }), /定位无效/);
  assert.equal((await f.service.snapshot()).projects.length, 1);
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'original');
});

const synchronizedUnits = () => [
  { id: 'title-a', kind: 'game_title', source: 'Neutral', tokens: [], context: { file: 'a.json', syncGroup: 'game-title' } },
  { id: 'title-b', kind: 'game_title', source: 'Neutral', tokens: [], context: { file: 'b.json', syncGroup: 'game-title' } },
  { id: 'healthy', kind: 'message', source: 'neutral line', tokens: [], context: { file: 'c.json' } },
];

test('a Godot build recovered without assist can retry installation without changing text', async t => {
  let attempts = 0;
  const f = await fixture(t, { worker: async (command, args) => {
    if (command === 'probe') return { engine: 'Godot' };
    if (command !== 'assemble') return;
    const supported = ++attempts > 1;
    const assist = { supported, status: supported ? 'installed' : 'install_failed' };
    const launchPath = path.join(args.outputDir, 'Game.exe');
    await mkdir(args.outputDir, { recursive: true });
    await writeFile(launchPath, 'neutral executable');
    return { outputDir: args.outputDir, launchPath, assist, godotAssistReceipt: { ...assist, verified: true } };
  } });
  const { id: projectId } = await f.service.createProject({ gameDir: f.gameDir });
  const recovered = await f.service.buildProject({ projectId });
  assert.equal(recovered.assistance.status, 'install_failed');
  const retried = await f.service.buildProject({ projectId });
  assert.equal(retried.assistance.status, 'installed');
  assert.equal(retried.inputHash, recovered.inputHash);
  assert.equal((await f.service.buildProject({ projectId })).id, retried.id);
  assert.equal(attempts, 2);
});

test('proven Godot cancel buttons share one initial send and export three independent revisions after reopen', { timeout: 90000 }, async t => {
  const dependencyDir = path.resolve('local/dependencies');
  const gdre = process.env.PINHAO_GDRE ?? path.join(dependencyDir, 'gdre', 'gdre_tools.exe');
  if (!(await access(gdre).then(() => true, () => false))) return t.skip('GDRETools is required for the real Godot PCK fixture');
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-cancel-buttons-'));
  const gameDir = path.join(root, 'original'), sourceDir = path.join(root, 'source'), dataDir = path.join(root, 'data');
  let service, worker;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
  await mkdir(gameDir); await mkdir(sourceDir);
  const files = ['first.tscn', 'second.tscn', 'third.tscn'];
  const originalScene = '[gd_scene format=3]\n\n[node name="Confirm" type="ConfirmationDialog"]\nsize = Vector2i(400, 220)\ncancel_button_text = "Cancel"\n';
  await Promise.all(files.map(file => writeFile(path.join(sourceDir, file), originalScene)));
  await writeFile(path.join(sourceDir, 'project.godot'), 'config_version=5\n[application]\nconfig/features=PackedStringArray("4.4")\nrun/main_scene="res://first.tscn"\n');
  const pack = path.join(gameDir, 'Game.pck'), launcher = path.join(gameDir, 'Game.exe');
  await writeFile(launcher, 'Synthetic launcher marker');
  await promisify(execFile)(gdre, ['--headless', `--pck-create=${sourceDir}`, `--output=${pack}`,
    '--pck-version=2', '--pck-engine-version=4.4.1'], { windowsHide: true });
  const originalHashes = await Promise.all([pack, launcher].map(async file => sha256(await readFile(file))));
  const bundledPython = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundledPython).then(() => bundledPython, () => process.platform === 'win32' ? 'python' : 'python3');
  const translationSends = [], reviewSends = [];
  const provider = async ({ role, wire }) => {
    const { units } = wire.payload;
    const ids = units.map(unit => unit.id);
    if (role === 'translation') {
      translationSends.push(ids);
      return { records: units.map(unit => ({ id: unit.id, translation: '取消', notes: '原始机器备注' })) };
    }
    reviewSends.push(ids);
    return { review: { protocol: 'pinhao-review-1', reviewedIds: ids, edits: [], issues: [] } };
  };
  const open = () => {
    worker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'),
      toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), dependencyDir, timeoutMs: 60000 });
    return createService({ dataDir, worker, scriptTools: null, deferCatalog: true, provider });
  };
  service = await open();
  await service.saveSettings({ ...defaultSettings(), concurrency: 1, assistEnabled: false,
    connection: { baseUrl: 'http://localhost:1/v1', model: 'synthetic-test' } });
  const { id: projectId } = await service.beginProject({ gameDir, sourceLanguage: 'en' });
  const waitFor = status => eventually(async () => {
    const current = await service.getProject({ projectId });
    assert.ok(!['failed', 'paused'].includes(current.status), `${current.stage}: ${current.lastError}`);
    return current.status === status && current;
  }, 60000);
  await waitFor('ready');
  const readUnits = async () => (await service.listText({ projectId })).units;
  const initial = await readUnits();
  assert.deepEqual(initial.map(unit => unit.context.file).sort(), files);
  assert.ok(initial.every(unit => unit.nativeButtonProof?.action === 'cancel'));
  assert.deepEqual(initial.map(unit => [unit.status, unit.revision]), Array(3).fill(['pending', 0]));
  assert.equal(new Set(initial.map(unit => unit.id)).size, 3);
  assert.equal(new Set(initial.map(unit => unit.legacyId)).size, 3);

  await service.startProject({ projectId, mode: 'translation' });
  await waitFor('completed');
  const translated = await readUnits();
  assert.equal(translationSends.length, 1);
  const representativeId = translationSends[0][0];
  assert.deepEqual(translationSends, [[representativeId]], 'Three pending positions buy one representative target');
  assert.deepEqual(translated.map(unit => [unit.status, unit.revision, unit.translation]), Array(3).fill(['translated', 1, '取消']));
  const groupKeys = new Set(translated.map(unit => unit.buttonEquivalence?.groupKey));
  assert.equal(groupKeys.size, 1); assert.match([...groupKeys][0], /^[a-f0-9]{64}$/);
  const receipt = translated.find(unit => unit.id === representativeId).buttonEquivalence.sourceResult;
  assert.equal(receipt.unitId, representativeId); assert.equal(receipt.revision, 1); assert.ok(receipt.requestId);
  for (const unit of translated) {
    assert.equal(unit.context.syncGroup, undefined);
    assert.equal(unit.buttonEquivalence.sourceHash, unit.sourceHash);
    assert.equal(unit.buttonEquivalence.representativeId, representativeId);
    assert.deepEqual(unit.buttonEquivalence.sourceResult, receipt);
  }
  assert.equal(new Set(translated.map(unit => unit.buttonEquivalence.locator.file)).size, 3);
  const firstUsage = (await service.completionReport({ projectId })).textUsage.total;
  assert.deepEqual([firstUsage.requests, firstUsage.httpAttempts], [1, 1]);
  assert.equal(firstUsage.receivedRequests, 1);

  await service.startProject({ projectId, mode: 'proofreading' });
  await waitFor('completed');
  assert.deepEqual(reviewSends.flat().sort(), initial.map(unit => unit.id).sort(), 'Default review actually sends every physical position once');
  const reviewed = await readUnits();
  assert.ok(reviewed.every(unit => unit.status === 'proofread' && unit.review?.reviewId));
  assert.deepEqual(reviewed.map(unit => unit.buttonEquivalence), translated.map(unit => unit.buttonEquivalence));
  const reviewedUsage = (await service.completionReport({ projectId })).textUsage.total;
  assert.deepEqual([reviewedUsage.requests, reviewedUsage.httpAttempts], [1 + reviewSends.length, 1 + reviewSends.length]);

  const representative = reviewed.find(unit => unit.id === representativeId);
  const member = reviewed.find(unit => unit.id !== representativeId);
  for (const [id, translation, notes] of [[member.id, '暂不继续', '成员人工备注'], [representative.id, '返回上一步', '代表人工备注']]) {
    const before = await readUnits();
    const current = before.find(unit => unit.id === id);
    const edited = await service.saveText({ projectId, unitId: id, expectedRevision: current.revision, translation, notes, action: 'confirm' });
    assert.deepEqual([edited.status, edited.revision, edited.translation, edited.notes, edited.confirmation.source],
      ['proofread', current.revision + 1, translation, notes, 'human']);
    assert.equal(edited.buttonEquivalence.detached, true);
    assert.deepEqual(edited.buttonEquivalence.sourceResult, receipt);
    assert.deepEqual((await readUnits()).filter(unit => unit.id !== id), before.filter(unit => unit.id !== id));
  }
  const beforeReopen = await readUnits();
  await service.close();
  const inspection = createStore(dataDir);
  try {
    const frozen = inspection.revision(projectId, receipt.unitId, receipt.revision);
    assert.equal(frozen.translation, '取消');
    assert.equal(sha256(frozen.translation), receipt.translationHash);
    assert.equal(sha256(frozen.notes), receipt.notesHash);
    inspection.patchProject(projectId, { prepared: false });
  } finally { inspection.close(); }
  service = await open();
  assert.deepEqual(await readUnits(), beforeReopen);
  assert.equal((await service.startProject({ projectId })).status, 'ready');
  assert.deepEqual(await readUnits(), beforeReopen, 'Verified native reprepare preserves each physical unit and provenance');
  await service.startProject({ projectId, mode: 'translation' });
  await waitFor('completed');
  assert.deepEqual(translationSends, [[representativeId]], 'Reopen and incremental rerun buy no initial targets');
  const exported = await service.buildProject({ projectId, outputDir: path.join(root, 'export') });
  assert.equal(exported.assistance.status, 'installed');
  assert.equal(exported.godotAssistReceipt.verified, true);
  assert.equal(exported.godotAssemblyTiming.gdre.calls, 1);
  const report = JSON.parse(await readFile(path.join(exported.path, 'PinHao-build-report.json'), 'utf8'));
  assert.deepEqual(exported.godotAssistReceipt, report.godotAssistReceipt);
  assert.deepEqual(exported.godotAssemblyTiming, report.godotAssemblyTiming);
  const readback = path.join(root, 'readback');
  const unpacked = await worker('native_unpack', { archive: path.join(exported.path, 'Game.pck'), outputDir: readback, format: 'pck', files });
  assert.equal(Boolean(unpacked.error), false, JSON.stringify(unpacked.error));
  for (const { context, translation } of beforeReopen) {
    assert.equal(await readFile(path.join(readback, context.file), 'utf8'), originalScene.replace('"Cancel"', `"${translation}"`));
  }
  assert.deepEqual(await Promise.all([pack, launcher].map(async file => sha256(await readFile(file)))), originalHashes);
});

function cancelButton(id, { source = 'Cancel', controls = {}, parameter, kind = 'ui_text', proven = true, context = {}, constraints = {} } = {}) {
  const file = `${id}.tscn`, target = { start: 100, end: 102 + source.length, render: 'quoted' };
  const row = { id, kind, source, tokens: source.match(/\{\{[^{}]+\}\}/g) ?? [], context: { file, ...context,
    ...(parameter ? { siteKind: 'format-template' } : {}) } };
  const proof = { version: 'godot-confirmation-cancel-1', controlClass: 'ConfirmationDialog', action: 'cancel',
    semanticScope: 'confirmation-dialog', constraints, locator: { file, target },
    ...(parameter ? { template: { type: 'format-template', parameterIdentities: { 0: parameter } } } : {}) };
  const native = { file, targets: [target], kind, source, controls, ...(proven ? { button_equivalence_proof: proof } : {}) };
  return { row, native };
}

function buttonFixture(t, buttons, provider) {
  return fixture(t, { provider, worker: async (command, args) => {
    if (command === 'probe') return { engine: 'Godot' };
    if (command !== 'extract') return;
    await mkdir(args.workspaceDir, { recursive: true });
    await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: Object.fromEntries(buttons.map(({ row, native }) => [row.id, native])) }));
    return { units: buttons.map(({ row }) => row), workspaceDir: args.workspaceDir, sourceFingerprint: sha256('unchanged synthetic fixture assets') };
  } });
}

test('a frozen 10% sample of 20 menu pairs plus two high-risk lines reviews four targets and builds no voice cards', async t => {
  const buttons = Array.from({ length: 20 }, (_, group) => ['a', 'b'].map(member =>
    cancelButton(`menu-${group}-${member}`, { constraints: { confirmationScope: `action-${group}`, register: 'neutral' } }))).flat();
  buttons.push(cancelButton('branch-menu', { context: { condition: 'conditional' } }),
    cancelButton('formatted-menu', { source: 'Cancel {0}', parameter: 'selection-id' }));
  const reviewTargets = requests => requests.filter(request => request.role === 'proofreading').flatMap(request => request.units.map(unit => unit.id));
  const f = await buttonFixture(t, buttons, async ({ role, prompt }, payload) => {
    assert.equal(prompt.includes('【本批人物用语依据，只读】'), false);
    return role === 'proofreading'
      ? { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id), edits: [], issues: [] } }
      : { records: payload.units.map(unit => ({ id: unit.id, translation: unit.source.includes('{0}') ? '取消 {0}' : '取消' })) };
  });
  let service = f.service;
  const settings = { ...defaultSettings(), concurrency: 1, connection: { baseUrl: 'http://localhost:1/v1', model: 'neutral-fixture' } };
  assert.equal(settings.lowRiskMenuReviewPercent, 0);
  await assert.rejects(service.saveSettings({ ...settings, lowRiskMenuReviewPercent: 101 }), /抽审比例/);
  await service.saveSettings({ ...settings, lowRiskMenuReviewPercent: 10 });
  const { id: projectId } = await service.beginProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
  await eventually(async () => (await service.getProject({ projectId })).status === 'ready');
  const readUnits = async () => (await service.listText({ projectId })).units;
  const before = await readUnits();
  const menuIds = new Set(before.filter(unit => unit.legacyId.startsWith('menu-')).map(unit => unit.id));
  const highRisk = before.filter(unit => !menuIds.has(unit.id)).map(unit => unit.id);
  await service.startProject({ projectId });
  const completed = await complete(service, projectId);
  const sampled = (await readUnits()).filter(unit => menuIds.has(unit.id));
  const count = kind => sampled.filter(unit => unit.reviewCoverage?.kind === kind).length;
  assert.deepEqual(['reviewed', 'representative', 'exempt'].map(count), [2, 2, 36]);
  assert.deepEqual(reviewTargets(f.requests).filter(id => highRisk.includes(id)).sort(), highRisk.sort());
  assert.equal(reviewTargets(f.requests).filter(id => menuIds.has(id)).length, 2);
  assert.equal(new Set(reviewTargets(f.requests)).size, 4);
  assert.equal(reviewTargets(f.requests).length, 4);
  assert.deepEqual((await service.readVoiceMemory({ projectId })).cards, []);
  for (const unit of sampled) {
    const stamp = unit.reviewCoverage;
    assert.equal(stamp.revision, unit.revision);
    assert.equal(stamp.sourceHash, unit.sourceHash);
    assert.equal(unit.status, stamp.kind === 'reviewed' ? 'proofread' : 'translated');
    assert.ok(stamp.groupKey && stamp.representativeId && stamp.reason && stamp.policyVersion);
  }
  assert.deepEqual(completed.reviewCoverage, { reviewed: 4, representative: 2, exempt: 36, needs_evidence: 0, human: 0 });
  const usage = (await service.completionReport({ projectId })).textUsage.total.httpAttempts;
  const sent = f.requests.length;
  service = await f.reopen();
  await service.startProject({ projectId });
  await complete(service, projectId);
  assert.equal(f.requests.length - sent, 0);
  assert.equal((await service.completionReport({ projectId })).textUsage.total.httpAttempts, usage);

  await service.startProject({ projectId, mode: 'proofreading' });
  await complete(service, projectId);
  const full = reviewTargets(f.requests.slice(sent));
  assert.deepEqual(full.filter(id => menuIds.has(id)).sort(), [...menuIds].sort());
  assert.deepEqual(full.sort(), before.map(unit => unit.id).sort());
  assert.ok((await readUnits()).every(unit => unit.status === 'proofread' && unit.reviewCoverage?.kind === 'reviewed'));
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'original');
  assert.deepEqual((await service.readVoiceMemory({ projectId })).cards, []);
  t.diagnostic('20 safe menu pairs sampled at 10% plus two high-risk positions: 4 actual review targets, 0 voice cards.');
});

test('English, Japanese and Chinese locked names keep one original sentence judgment with an active voice card', async t => {
  const variants = [
    ['actor', 'Rin', '凛', { kind: 'character_name', context: { actorId: 4 } }],
    ['dialogue', 'Rin arrived.', '铃到了。', { kind: 'dialogue' }],
    ['locked', 'Rin spoke.', '铃开口了。', { locked: true, context: { syncGroup: 'shared' } }],
    ['manual-lock', 'Rin came back.', '铃回来了。', { manualLock: true }],
    ['human', 'Rin sat down.', '铃坐下了。', { confirmation: { source: 'human' } }],
    ['external', 'Rin gave a nod.', '铃点头了。', { confirmation: { source: 'external', stage: 'proofreading', packageId: 'synthetic' } }],
    ['linked', 'We heard someone speak.', '铃开口了。', { context: { syncGroup: 'shared' } }],
    ['linked-peer', 'Someone spoke.', '铃开口了。', { context: { syncGroup: 'shared', file: 'other-scene' } }],
    ['ja-actor', 'リン', '凛', { kind: 'character_name', manualLock: true, context: { actorId: 5, sourceLanguage: 'ja' } }],
    ['ja-name', 'リンさん、お願い。', '「凛」，拜托了。', { context: { sourceLanguage: 'ja' } }],
    ['ja-word', 'プリンを注文した。', '点了布丁。', { context: { sourceLanguage: 'ja' } }],
    ['zh-actor', '霖', '林', { kind: 'character_name', manualLock: true, context: { actorId: 6, sourceLanguage: 'zh-Hans' } }],
    ['zh-name', '快去找「霖」。', '快去找「林」。', { context: { sourceLanguage: 'zh-Hans', nameMentions: [{ start: 4, end: 5, text: '霖', identity: 'actor:6' }] } }],
    ['zh-word', '甘霖降下。', '久旱逢雨。', { context: { sourceLanguage: 'zh-Hans' } }],
    ['voice-evidence', 'Listen carefully.', '请仔细听。', { kind: 'dialogue', manualLock: true, context: { file: 'prior-scene' } }],
  ];
  const rows = variants.map(([id, source, , unit]) => ({ id, source, kind: unit.kind ?? 'message', tokens: [],
    context: { file: 'fixture-scene', ...unit.context } }));
  const actorFile = 'Actors.json', actorData = JSON.stringify([null, null, null, null, { id: 4, name: 'Rin' }]);
  const voiceRows = rows.filter(row => row.kind === 'dialogue');
  const assets = Object.fromEntries([[actorFile, actorData], ...voiceRows.map(row => [row.context.file, row.source])]);
  let disposition = 'correction';
  let service, projectId, dataDir, waitingForReceipt = false, interrupted;
  const directed = [];
  const f = await fixture(t, { units: rows, worker: async (command, args) => {
    if (command !== 'extract') return;
    const baseline = path.join(args.workspaceDir, 'baseline');
    await mkdir(baseline, { recursive: true });
    await writeFile(path.join(baseline, actorFile), actorData);
    await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ engine: 'MV', backend: 'json',
      files: Object.fromEntries(Object.entries(assets).map(([file, bytes]) => [file, { sha256: sha256(bytes) }])),
      units: Object.fromEntries(voiceRows.map(({ id, kind, source, context: { file } }) => [id, { id, kind, source, file,
        targets: [], contexts: [{ speaker: '\\N[4]', speaker_basis: 'explicit-name-field', storyBlockRef: file, command: 1, branch_path: [] }] }])),
    }));
    return { units: rows, workspaceDir: args.workspaceDir };
  }, onChanged: () => {
    if (!waitingForReceipt) return;
    const inspector = createStore(dataDir);
    let saved;
    try {
      saved = inspector.tasks(projectId, { statuses: ['running'] }).some(task => task.reviewStage === 'consistency'
        && task.candidateRecords?.some(record => record.terminalValidated && record.lockedNameReviews?.length)
        && !task.reviewChangedIds?.length);
    } finally { inspector.close(); }
    if (saved) {
      waitingForReceipt = false;
      interrupted = service.pauseProject({ projectId });
    }
  }, provider: async ({ prompt }, payload) => {
    const checks = payload.lockedNameChecks ?? [];
    directed.push(...checks);
    if (checks.length) assert.match(prompt, /【本批人物用语依据，只读】[\s\S]*礼貌/);
    if (disposition === 'correction' && checks.length) waitingForReceipt = true;
    return { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id),
      issues: disposition === 'correction' ? checks.map(check => ({ unitId: check.unitId, kind: 'correction', resolution: 'fixed', message: '该句明示姓名。' })) : [],
      edits: disposition === 'correction' ? checks.map(check => ({ id: check.unitId, translation: '凛，到了。' })) : [],
      nameReviews: checks.map(({ unitId, termId }) => ({ unitId, termId, outcome: disposition,
        reason: disposition === 'correction' ? '该句明示姓名。' : '上一句已经给出主语，保留代词。' })) } };
  } });
  service = f.service; dataDir = f.dataDir;
  await Promise.all(Object.entries(assets).map(([file, content]) => writeFile(path.join(f.gameDir, file), content)));
  ({ id: projectId } = await service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' }));
  const readUnits = async () => (await service.listText({ projectId })).units;
  const finished = () => eventually(async () => {
    const project = await service.getProject({ projectId });
    assert.ok(!['paused', 'failed'].includes(project.status), [project.lastError ?? project.stage, ...project.tasks.map(task => task.error)].filter(Boolean).join(' | '));
    return project.status === 'completed' && project;
  });
  const initial = await readUnits();
  const seed = createStore(f.dataDir);
  try {
    for (const [index, [, , translation, { kind, context, ...protection }]] of variants.entries()) {
      const row = initial[index];
      const unit = { ...row, ...protection, status: 'translated', translation, revision: 1,
        ...(row.legacyId === 'actor' ? { manualLock: true } : {}) };
      seed.transaction(projectId, () => { seed.putUnit(projectId, unit); seed.addRevision(projectId, unit); });
    }
  } finally { seed.close(); }
  const beforeCard = await readUnits();
  const { id: unitId, source: attested } = initial.find(unit => unit.legacyId === 'voice-evidence');
  const created = await service.changeVoiceMemory({ projectId, expectedRevision: 0, action: 'create',
    claim: { kind: 'voice', facet: 'register', value: '礼貌', scope: { type: 'project' }, evidence: [{ unitId, start: 0, end: attested.length }] } });
  const { id: cardId } = created.cards[0];
  const lockedCard = (await service.changeVoiceMemory({ projectId, expectedRevision: created.revision, action: 'lock', cardId })).cards[0];
  assert.deepEqual(await readUnits(), beforeCard);
  const protectedIds = new Set(initial.slice(0, 6).filter(unit => unit.legacyId !== 'dialogue').map(unit => unit.id));
  const baseline = (await readUnits()).filter(unit => protectedIds.has(unit.id));
  const targetId = initial.find(unit => unit.legacyId === 'dialogue').id;
  await service.startProject({ projectId });
  await eventually(() => interrupted);
  const paidBeforeReopen = f.requests.length;
  service = await f.reopen();
  await service.startProject({ projectId });
  const first = await finished();
  assert.equal(f.requests.length - paidBeforeReopen, 0, 'A paid correction survives interruption before review task finalization');
  assert.deepEqual(directed.map(check => [check.unitId, check.identity, check.sourceSegment, check.canonical]), [[targetId, 'actor:4', 'Rin', '凛']]);
  assert.deepEqual(directed[0].approvedAliases, []);
  assert.equal(first.issues.filter(issue => issue.category === 'locked-name-protected' && !issue.resolvedAt).length, 4);
  const corrected = (await readUnits()).find(unit => unit.id === targetId);
  assert.deepEqual([corrected.translation, corrected.revision, corrected.termChoices], ['凛，到了。', 2, undefined]);
  assert.ok(corrected.lockedNameReviews.some(receipt => receipt.outcome === 'correction'));
  assert.deepEqual((await service.readVoiceMemory({ projectId })).cards.find(card => card.id === cardId), lockedCard);
  const afterFirst = await readUnits();
  for (const unit of afterFirst.filter(unit => /^(ja|zh)-/.test(unit.legacyId))) {
    assert.equal(unit.lockedNameReviews, undefined);
    assert.deepEqual(unit.context.nameMentions, initial.find(item => item.id === unit.id).context.nameMentions);
  }
  assert.deepEqual((await readUnits()).filter(unit => protectedIds.has(unit.id)), baseline);
  t.diagnostic('English, Japanese and Chinese cases with the voice card active: 1 actual original locked-name judgment.');

  disposition = 'retain_pronoun';
  await service.saveText({ projectId, unitId: targetId, expectedRevision: corrected.revision, translation: '她到了。' });
  await service.startProject({ projectId, mode: 'proofreading' });
  await finished();
  const pronounced = (await readUnits()).find(unit => unit.id === targetId);
  assert.equal(pronounced.translation, '她到了。');
  assert.equal(pronounced.lockedNameReviews.filter(receipt => receipt.outcome === 'retain_pronoun').length, 1);
  assert.equal(directed.length, 2);
  assert.ok(f.requests.every(request => request.units.every(unit => !protectedIds.has(unit.id))));
  assert.deepEqual((await readUnits()).filter(unit => protectedIds.has(unit.id)), baseline);
  service = await f.reopen();
  const sent = f.requests.length;
  await service.startProject({ projectId });
  await finished();
  assert.equal(f.requests.length - sent, 0);
  assert.equal(directed.length, 2);
  assert.deepEqual((await readUnits()).filter(unit => protectedIds.has(unit.id)), baseline);

  const linked = initial.find(unit => unit.legacyId === 'linked').id;
  const saved = await readUnits();
  const issueStore = createStore(f.dataDir);
  try {
    issueStore.put('issues', { id: 'one-open-question', unitId: linked, category: 'text-question', message: '确认关联字幕的语气', severity: 'warning' }, projectId);
  } finally { issueStore.close(); }
  await service.startProject({ projectId, mode: 'review-issues' });
  await finished();
  assert.deepEqual(f.requests.slice(sent).flatMap(request => request.units.map(unit => unit.id)), [linked]);
  assert.deepEqual((await readUnits()).filter(unit => unit.id !== linked), saved.filter(unit => unit.id !== linked));
});

test('a human racing the representative keeps their independent revision and an incremental position consumes the frozen machine result', async t => {
  const buttons = ['a', 'b', 'c'].map(id => cancelButton(id));
  const sent = deferred(), release = deferred();
  t.after(() => release.resolve());
  const f = await buttonFixture(t, buttons, async (args, payload) => {
    sent.resolve(payload.units.map(unit => unit.id));
    await release.promise;
    return { records: payload.units.map(unit => ({ id: unit.id, translation: '取消', notes: '冻结机器结果' })) };
  });
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
  assert.equal(status, 'ready', lastError);
  const units = async () => (await f.service.listText({ projectId })).units;
  const initial = await units();
  await f.service.startProject({ projectId, mode: 'translation' });
  const sentIds = await sent.promise;
  assert.equal(sentIds.length, 1);
  const representativeId = sentIds[0];
  const manual = initial.find(unit => unit.id !== representativeId);
  let confirmed;
  try {
    confirmed = await f.service.saveText({ projectId, unitId: manual.id, translation: '保留我的决定', notes: '先于模型定稿', expectedRevision: 0, action: 'confirm' });
  } finally { release.resolve(); }
  await complete(f.service, projectId);
  const after = await units();
  assert.deepEqual(after.find(unit => unit.id === manual.id), confirmed);
  assert.deepEqual([confirmed.revision, confirmed.status, confirmed.buttonEquivalence.detached], [1, 'proofread', true]);
  assert.equal(confirmed.buttonEquivalence.sourceResult, undefined);
  const machine = after.filter(unit => unit.id !== manual.id);
  assert.deepEqual(machine.map(unit => [unit.status, unit.revision, unit.translation]), Array(2).fill(['translated', 1, '取消']));
  assert.equal(f.requests.length, 1);
  const representative = machine.find(unit => unit.id === representativeId);
  const receipt = representative.buttonEquivalence.sourceResult;
  await f.service.saveText({ projectId, unitId: representativeId, translation: '退回', notes: '代表人工定稿', expectedRevision: 1, action: 'confirm' });

  buttons.push(cancelButton('new-position'));
  const store = createStore(f.dataDir);
  const otherMachine = machine.find(unit => unit.id !== representativeId);
  try {
    store.putUnit(projectId, { ...otherMachine, locked: true, manualLock: true });
    const current = store.one('projects', projectId);
    const staged = JSON.parse(await readFile(current.nativeStage.path, 'utf8'));
    const extraction = await f.worker('extract', { workspaceDir: path.join(current.workspaceDir, 'incremental-native') });
    await writeFile(current.nativeStage.path, JSON.stringify({ ...staged, extraction, allowAdditional: true }));
    store.patchProject(projectId, { prepared: false, nativePrepared: false, nativeRetryRevision: undefined });
  } finally { store.close(); }
  const reprepare = await f.service.startProject({ projectId });
  assert.equal(reprepare.status, 'ready', reprepare.lastError);
  const beforeIncrement = await units();
  const locked = beforeIncrement.find(unit => unit.id === otherMachine.id);
  assert.equal(locked.locked, true); assert.equal(locked.manualLock, true);
  const fresh = beforeIncrement.find(unit => unit.legacyId === 'new-position');
  assert.deepEqual([fresh.status, fresh.revision], ['pending', 0]);
  await f.service.startProject({ projectId, mode: 'translation' });
  await complete(f.service, projectId);
  const incremented = await units();
  assert.equal(f.requests.length, 1, 'A newly discovered position costs no send when its machine receipt is still valid');
  assert.deepEqual(incremented.filter(unit => unit.id !== fresh.id), beforeIncrement.filter(unit => unit.id !== fresh.id));
  const reused = incremented.find(unit => unit.id === fresh.id);
  assert.deepEqual([reused.status, reused.revision, reused.translation], ['translated', 1, '取消']);
  assert.deepEqual(reused.buttonEquivalence.sourceResult, receipt);
});

test('a changed pending member returns to ordinary translation while an unchanged sibling still reuses the representative', async t => {
  const sent = deferred(), release = deferred(), sends = [];
  t.after(() => release.resolve());
  const f = await buttonFixture(t, ['a', 'b', 'c'].map(id => cancelButton(id)), async (args, payload) => {
    const ids = payload.units.map(unit => unit.id);
    sends.push(ids);
    const first = sends.length === 1;
    if (first) { sent.resolve(ids); await release.promise; }
    return { records: ids.map(id => ({ id, translation: first ? '取消' : '返回' })) };
  });
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
  assert.equal(status, 'ready', lastError);
  const initial = (await f.service.listText({ projectId })).units;
  await f.service.startProject({ projectId, mode: 'translation' });
  const [representativeId] = await sent.promise;
  const [changed, sibling] = initial.filter(unit => unit.id !== representativeId);
  try {
    const store = createStore(f.dataDir);
    try {
      // A work-package keep operation can accept an external note without submitting the pending text.
      const edited = { ...changed, revision: changed.revision + 1, notes: '外部待校对备注', notesOrigin: 'external' };
      store.transaction(projectId, () => { store.putUnit(projectId, edited); store.addRevision(projectId, edited); });
    } finally { store.close(); }
  } finally { release.resolve(); }
  await complete(f.service, projectId);
  assert.deepEqual(sends, [[representativeId], [changed.id]]);
  const units = new Map((await f.service.listText({ projectId })).units.map(unit => [unit.id, unit]));
  assert.deepEqual([units.get(changed.id).translation, units.get(changed.id).notes, units.get(changed.id).revision], ['返回', '外部待校对备注', 2]);
  assert.notEqual(units.get(changed.id).buttonEquivalence?.sourceResult?.unitId, representativeId);
  assert.deepEqual([units.get(sibling.id).translation, units.get(sibling.id).revision], ['取消', 1]);
  assert.deepEqual(units.get(sibling.id).buttonEquivalence.sourceResult, units.get(representativeId).buttonEquivalence.sourceResult);
});

for (const [label, source, controls, parameter, invalid, valid] of [
  ['reordered controls', 'Cancel {0:D2} {{CTRL0001}} or {{CTRL0002}}', { '{{CTRL0001}}': '<b>', '{{CTRL0002}}': '</b>' }, 'selection-id',
    '取消 {0:D2} {{CTRL0002}} 或 {{CTRL0001}}', '取消 {0:D2} {{CTRL0001}} 或 {{CTRL0002}}'],
  ['missing format slot', 'Cancel {0:D2}', {}, 'selection-id', '取消', '取消 {0:D2}'],
  ['added format slot', 'Cancel {0:D2}', {}, 'selection-id', '取消 {0:D2} {1}', '取消 {0:D2}'],
]) test(`button reuse rejects ${label} before writing any physical position`, async t => {
  const buttons = ['a', 'b'].map(id => cancelButton(id, { source, controls, parameter }));
  let calls = 0, projectId;
  const f = await buttonFixture(t, buttons, async (args, payload) => {
    calls++;
    if (calls === 2) {
      const { units } = await f.service.listText({ projectId });
      assert.deepEqual(units.map(unit => [unit.status, unit.revision, unit.translation, unit.buttonEquivalence?.sourceResult]),
        Array(2).fill(['pending', 0, source, undefined]), 'The rejected result reached zero physical positions');
    }
    return { records: payload.units.map(unit => ({ id: unit.id, translation: calls === 1 ? invalid : valid })) };
  });
  const prepared = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
  projectId = prepared.id;
  assert.equal(prepared.status, 'ready', prepared.lastError);
  await f.service.startProject({ projectId, mode: 'translation' });
  await complete(f.service, projectId);
  const { units } = await f.service.listText({ projectId });
  assert.equal(calls, 2, JSON.stringify(f.requests.map(request => ({ targets: request.units.map(unit => unit.id), repair: request.repairInstruction }))));
  assert.equal(f.requests[0].units.length, 1);
  assert.deepEqual(f.requests[1].units.map(unit => unit.id), f.requests[0].units.map(unit => unit.id));
  assert.deepEqual(units.map(unit => [unit.status, unit.revision, unit.translation]), Array(2).fill(['translated', 1, valid]));
  assert.equal(new Set(units.map(unit => unit.buttonEquivalence?.sourceResult?.requestId)).size, 1);
  assert.ok(units.every(unit => unit.buttonEquivalence?.sourceResult?.requestId));
});

const overlappingWrite = cancelButton('overlapping-write', { source: 'Another literal', kind: 'message', proven: false });
overlappingWrite.row.context.file = overlappingWrite.native.file = 'overlap-a.tscn';
overlappingWrite.native.targets[0].start++;

for (const [label, buttons, sourceLanguage] of [
  ['unknown source language', ['a', 'b'].map(id => cancelButton(id)), undefined],
  ['different format argument identities', ['room', 'item'].map(parameter => cancelButton(parameter, { source: 'Cancel {0}', parameter })), 'en'],
  ['short generic UI text across menu files', ['menu-a', 'menu-b'].map(id => cancelButton(id, { proven: false })), 'en'],
  ['an overlapping physical write', [cancelButton('overlap-a'), cancelButton('overlap-b'), overlappingWrite], 'en'],
  ['dialogue, item, direction and proven cancel button with identical text', [
    cancelButton('dialogue', { kind: 'message', context: { speaker: 'Fixture speaker' }, proven: false }),
    cancelButton('item', { kind: 'item_name', proven: false }),
    cancelButton('direction', { kind: 'ui_text', context: { property: 'text' }, proven: false }),
    cancelButton('cancel'),
  ], 'en'],
]) test(`button reuse sends all independent positions for ${label}`, async t => {
  let translations;
  const f = await buttonFixture(t, buttons, async (args, payload) => ({
    records: payload.units.map(unit => ({ id: unit.id, translation: translations.get(unit.id) })),
  }));
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage });
  assert.equal(status, 'ready', lastError);
  const initial = (await f.service.listText({ projectId })).units;
  translations = new Map(initial.map((unit, index) => [unit.id, `各自译文 ${index + 1}${unit.source.includes('{0}') ? ' {0}' : ''}`]));
  await f.service.startProject({ projectId, mode: 'translation' });
  await complete(f.service, projectId);
  assert.deepEqual(f.requests.flatMap(request => request.units.map(unit => unit.id)).sort(), [...translations.keys()].sort());
  const { units } = await f.service.listText({ projectId });
  assert.deepEqual(units.map(unit => [unit.translation, unit.status, unit.revision]), initial.map(unit => [translations.get(unit.id), 'translated', 1]));
  assert.equal(units.filter(unit => unit.buttonEquivalence?.sourceResult?.unitId !== undefined && unit.buttonEquivalence.sourceResult.unitId !== unit.id).length, 0);
});

test('a model-declared equivalent button with read evidence cannot bypass native proof', async t => {
  const buttons = ['menu-a', 'menu-b'].map(id => cancelButton(id, { proven: false, context: { property: 'cancel_button_text' } }));
  let source, target, proposed = false;
  const f = await buttonFixture(t, buttons, async (args, payload) => {
    const requested = payload.units[0];
    if (!source) {
      source = requested.id; target = initial.find(unit => unit.id !== source).id;
      return { evidenceRequests: [{ query: { ids: [target] }, reason: 'Check the other cancellation control' }] };
    }
    if (requested.id === source && !proposed) {
      assert.ok(payload.evidenceResults?.length || payload.evidenceHistory?.length);
      proposed = true;
      return { records: [{ id: source, translation: '取消' }], semanticDecisions: [{ id: 'self-described-equivalence',
        entity: 'ConfirmationDialog', sense: 'cancel', scope: { unitIds: [source, target] }, evidenceIds: [source, target],
        equivalence: { fromUnitId: source, toUnitIds: [target] } }] };
    }
    return { records: [{ id: requested.id, translation: '返回' }] };
  });
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
  assert.equal(status, 'ready', lastError);
  const initial = (await f.service.listText({ projectId })).units;
  await f.service.startProject({ projectId, mode: 'translation' });
  await complete(f.service, projectId);
  assert.equal(proposed, true);
  assert.deepEqual(f.requests.map(request => request.units.map(unit => unit.id)), [[source], [source], [target]]);
  const { units } = await f.service.listText({ projectId });
  assert.equal(units.find(unit => unit.id === target).translation, '返回');
  assert.ok(units.every(unit => unit.buttonEquivalence === undefined));
  const inspection = createStore(f.dataDir);
  try {
    const decision = inspection.one('projects', projectId).semanticPreparation.decisions.find(item => item.id === 'self-described-equivalence');
    assert.deepEqual(decision.equivalenceSuggestion, { fromUnitId: source, toUnitIds: [target] });
    assert.equal(decision.equivalence, undefined);
  } finally { inspection.close(); }
});

test('manual shared-field editing commits all linked translations atomically and keeps individual notes', async (t) => {
  const f = await fixture(t, { units: synchronizedUnits() });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const before = (await f.service.listText({ projectId: project.id })).units;
  const edited = await f.service.saveText({ projectId: project.id, unitId: before[0].id, translation: '统一标题', notes: '人工核定', expectedRevision: 0 });
  const after = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(edited.revision, 1);
  assert.deepEqual(after.slice(0, 2).map(unit => [unit.translation, unit.status, unit.revision]), [['统一标题', 'translated', 1], ['统一标题', 'translated', 1]]);
  assert.equal(after[0].notes, '人工核定'); assert.equal(after[1].notes, before[1].notes);
  assert.deepEqual(after[2], before[2]);
  await assert.rejects(f.service.saveText({ projectId: project.id, unitId: before[1].id, translation: '过期修改', expectedRevision: 0 }), /已更新/);
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units, after);
});

test('three responses without a complete synchronized pair pause on its unchanged baseline without silent skips', async (t) => {
  let calls = 0;
  const f = await fixture(t, { units: synchronizedUnits(), provider: async (args, payload) => ({ records: ++calls === 1 ? [{ id: payload.units[0].id, translation: '统一标题' }] : [] }) });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const accepted = await accept(f.service, project.id, 2);
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  const result = await eventually(async () => { const current = await f.service.getProject({ projectId: project.id }); return current.status === 'paused' && current; });
  assert.equal(calls, 3); assert.equal(result.pending, 2); assert.equal(result.skipped, 0);
  assert.deepEqual(f.requests.map((request) => request.units.length), [2, 2, 2]);
  const units = (await f.service.listText({ projectId: project.id })).units;
  assert.deepEqual(units.slice(0, 2).map((unit) => [unit.translation, unit.revision, unit.status]), [['Neutral', 0, 'pending'], ['Neutral', 0, 'pending']]);
  assert.deepEqual(units[2], accepted);
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(project.id).find(task => task.role === 'translation');
    assert.equal(task.status, 'paused'); assert.equal(task.requestCount, 3);
    assert.deepEqual(task.candidateRecords ?? [], [], 'An incomplete synchronized group is not a valid candidate');
    assert.deepEqual(task.requestHistory.map(request => request.newValidIds), [[], [], []]);
  } finally { store.close(); }
  await tick();
  assert.equal(calls, 3, 'A paused format window must not dispatch another request or rebuy the accepted line');
});

test('contradictory synchronized translations retry the whole pair before committing either field', async (t) => {
  let calls = 0, projectId;
  const f = await fixture(t, { units: synchronizedUnits(), provider: async (args, payload) => {
    if (++calls === 1) return { records: payload.units.map((unit, index) => ({ id: unit.id, translation: index ? '另一标题' : '首份标题' })) };
    assert.deepEqual((await f.service.listText({ projectId })).units.slice(0, 2).map((unit) => unit.revision), [0, 0]);
    return { records: payload.units.map((unit) => ({ id: unit.id, translation: '统一标题' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); projectId = project.id; await accept(f.service, project.id, 2);
  await f.service.startProject({ projectId: project.id, mode: 'translation' }); const result = await complete(f.service, project.id);
  assert.equal(result.skipped, 0); assert.deepEqual(f.requests.map((request) => request.units.length), [2, 2]);
  assert.deepEqual((await f.service.listText({ projectId })).units.slice(0, 2).map((unit) => [unit.translation, unit.revision]), [['统一标题', 1], ['统一标题', 1]]);
});

test('managed fragment boundaries are restored in storage and build without padding ordinary text', async (t) => {
  const builds = [];
  const units = [
    { id: 'ingredients', kind: 'message', source: 'Ingredients  ', tokens: [], context: { file: 'ingredients', fragment: true } },
    { id: 'accepted', kind: 'message', source: ' accepted', tokens: [], context: { file: 'accepted', fragment: true } },
    { id: 'plain', kind: 'message', source: 'Plain line  ', tokens: [], context: { file: 'plain' } },
  ];
  const f = await fixture(t, { units, worker: async (command, args) => {
    if (command === 'build') {
      builds.push(args.translations ?? []);
      await mkdir(args.outputDir, { recursive: true });
      return { buildDir: args.outputDir };
    }
  }, provider: async (args, payload) => {
    const translated = new Map([['Ingredients  ', '食材'], [' accepted', '已接受'], ['Plain line  ', '普通文本']]);
    return { records: payload.units.map(unit => ({ id: unit.id, translation: translated.get(unit.source) ?? `译文 ${unit.source}` })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await complete(f.service, project.id);
  const byLegacy = new Map((await f.service.listText({ projectId: project.id })).units.map(unit => [unit.legacyId, unit]));
  assert.equal(byLegacy.get('ingredients').translation, '食材  ');
  assert.equal(byLegacy.get('accepted').translation, ' 已接受');
  assert.equal(byLegacy.get('plain').translation, '普通文本');
  assert.ok(builds.length, 'the sample build observes accepted translations');
  for (const rows of builds) {
    const built = new Map(rows.map(row => [row.legacyId ?? row.id, row.translation]));
    if (built.has('ingredients')) assert.equal(built.get('ingredients'), '食材  ');
    if (built.has('accepted')) assert.equal(built.get('accepted'), ' 已接受');
    if (built.has('plain')) assert.equal(built.get('plain'), '普通文本');
  }
  const finalBuilt = new Map(builds.at(-1).map(row => [row.legacyId ?? row.id, row.translation]));
  assert.equal(finalBuilt.get('ingredients'), '食材  ');
  assert.equal(finalBuilt.get('accepted'), ' 已接受');
  assert.equal(finalBuilt.get('plain'), '普通文本');
});

test('proofreading also restores managed fragment boundaries before commit', async (t) => {
  const units = [{ id: 'ingredients', kind: 'message', source: 'Ingredients  ', tokens: [], context: { file: 'ingredients', fragment: true } }];
  const f = await fixture(t, { units, provider: async (args, payload) => {
    if (args.role === 'proofreading') {
      const edits = payload.units.map(unit => ({ id: unit.id, expectedRevision: unit.revision, translation: '食材' }));
      return { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id), edits,
        issues: edits.map(edit => ({ unitId: edit.id, kind: 'correction', resolution: 'fixed', message: '保留片段边界' })) } };
    }
    return { records: payload.units.map(unit => ({ id: unit.id, translation: '食材' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await complete(f.service, project.id);
  await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
  await complete(f.service, project.id);
  assert.equal((await f.service.listText({ projectId: project.id })).units[0].translation, '食材  ');
});

const managedFormatUnit = (id, source) => ({ id, kind: 'message', source, tokens: [],
  context: { file: 'managed-display', fragment: true, siteKind: 'format-template' } });

test('missing managed format slots are rejected and retried before any build', async (t) => {
  let calls = 0;
  const units = [managedFormatUnit('level', 'Level {0}')];
  const f = await fixture(t, { units, provider: async (args, payload) => {
    calls++;
    return { records: payload.units.map(unit => ({ id: unit.id, translation: '等级' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await eventually(async () => (await f.service.getProject({ projectId: project.id })).status === 'paused');
  assert.equal(calls, 3, 'a missing runtime slot costs a repair retry, not silent acceptance');
  assert.equal(f.commands.filter(command => command === 'build').length, 0, 'the broken placeholder never reaches the native writer');
  assert.equal((await f.service.listText({ projectId: project.id })).units[0].translation, 'Level {0}');
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(project.id).find(task => task.role === 'translation');
    assert.equal(task.status, 'paused');
    assert.match(task.error, /格式占位符缺失/);
  } finally { store.close(); }
});

test('a new format index in sixteen model results retries only that row and never reaches build', async t => {
  const broken = '等级 {0} {3}';
  const rows = [
    ['level', 'Level {0}', '等级 {0}'],
    ['reordered', 'Player {0} at level {1,4:D2}', '等级 {1,4:D2}，玩家 {0}，再次显示 {0}'],
    ['escaped', 'Literal {{0}}, value {0}', '字面 {{0}}，数值 {{{0}}}'],
    ...Array.from({ length: 13 }, (_, i) => [`score-${i}`, `Score ${i}: {0}`, `积分 ${i}：{0}`]),
  ];
  const translations = new Map(rows.map(([, source, translation]) => [source, translation]));
  const builds = [];
  const f = await fixture(t, { units: rows.map(([id, source]) => managedFormatUnit(id, source)),
    worker: (command, args) => { if (command === 'build') builds.push(args.translations); },
    provider: (args, payload) => ({ records: payload.units.map(unit => ({ id: unit.id,
      translation: !payload.repairInstruction && unit.source === 'Level {0}' ? broken : translations.get(unit.source) })) }),
  });
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(status, 'ready', lastError);
  const initial = (await f.service.listText({ projectId })).units;
  const level = initial.find(unit => unit.legacyId === 'level');
  await f.service.startProject({ projectId, mode: 'translation' });
  const result = await eventually(async () => {
    const current = await f.service.getProject({ projectId });
    assert.notEqual(current.status, 'paused', current.lastError);
    return current.status === 'completed' && current;
  });
  assert.equal(result.translated, 16);
  assert.deepEqual(f.requests.map(request => request.units.map(unit => unit.id)), [initial.map(unit => unit.id), [level.id]]);
  assert.deepEqual(f.requests[1].repairInstruction.rejectedEntries.map(entry => entry.unitId), [level.id]);
  assert.deepEqual((await f.service.listText({ projectId })).units.map(unit => [unit.legacyId, unit.translation, unit.revision]),
    rows.map(([id, , translation]) => [id, translation, 1]));
  assert.ok(builds.some(build => build.some(row => row.id === 'level' && row.translation === '等级 {0}')));
  assert.equal(builds.filter(build => build.some(row => row.translation === broken)).length, 0);
});

test('manual saves enforce managed format contracts and reopen units without template metadata', async t => {
  const controls = { '{{CTRL0001}}': '{0}', '{{CTRL0002}}': '{1:D2}', '{{CTRL0003}}': '<b>', '{{CTRL0004}}': '</b>' };
  const units = [managedFormatUnit('level', 'Level {0}'),
    { ...managedFormatUnit('layout', 'Player {{CTRL0001}}, score {{CTRL0002}}, {{CTRL0003}}literal{{CTRL0004}}'), tokens: Object.keys(controls) },
    { id: 'plain', kind: 'message', source: 'Literal {0}', tokens: [], context: { siteKind: 'concat-fragment', fragment: true } },
    { id: 'legacy', kind: 'message', source: 'Legacy literal {0}', tokens: [], context: { fragment: true } }];
  const f = await fixture(t, { units, worker: async (command, args) => {
    if (command !== 'extract') return;
    await mkdir(args.workspaceDir, { recursive: true });
    await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: { layout: { controls } } }));
  } });
  const { id: projectId, status, lastError } = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(status, 'ready', lastError);
  const before = (await f.service.listText({ projectId })).units;
  const level = { projectId, unitId: before[0].id, expectedRevision: before[0].revision };
  await assert.rejects(f.service.saveText({ ...level, translation: '等级 {0} {3}' }), /格式占位符/);
  await assert.rejects(f.service.saveText({ ...level, translation: '等级', action: 'confirm' }), /格式占位符/);
  const layoutEdit = { projectId, unitId: before[1].id, expectedRevision: before[1].revision };
  assert.deepEqual(before[1].context.controlBindings, controls);
  await assert.rejects(f.service.saveText({ ...layoutEdit, translation: '分数 {{CTRL0002}}，玩家 {{CTRL0001}}' }), /保护标记/);
  assert.deepEqual((await f.service.listText({ projectId })).units, before);
  const layout = await accept(f.service, projectId, 1, '分数 {{CTRL0002}}，玩家 {0}，再次显示 {{CTRL0001}}，{{CTRL0003}}左 {{ 右 }}{{CTRL0004}}');
  const plain = await accept(f.service, projectId, 2, '普通字面文本 {3}');
  await f.service.close();

  const reopened = await createService({ dataDir: f.dataDir, worker: f.worker, scriptTools: null, deferCatalog: true });
  try {
    assert.deepEqual((await reopened.listText({ projectId })).units, [before[0], layout, plain, before[3]]);
    assert.equal(Object.hasOwn(before[3].context, 'siteKind'), false);
    const legacy = await accept(reopened, projectId, 3, '旧工程的字面文本');
    assert.equal(legacy.translation, '旧工程的字面文本');
  } finally { await reopened.close(); }
});

test('a pre-memory workspace reopens read-only and resumes pending text without an extra extraction or request', async t => {
  const f = await fixture(t);
  const { id: projectId } = await f.service.createProject({ gameDir: f.gameDir });
  const finalized = await accept(f.service, projectId, 0, '旧工程里的人工定稿。');
  const commands = f.commands.length;
  const service = await f.reopen();
  const memory = await service.readVoiceMemory({ projectId });
  assert.deepEqual(memory, { version: 1, targetLanguage: 'zh-Hans', revision: 0, cards: [], history: [], roleMaps: [] });
  assert.deepEqual((await service.listText({ projectId, unitId: finalized.id })).units, [finalized]);
  assert.deepEqual(f.commands.slice(commands), ['catalog']);
  assert.equal(f.requests.length, 0);
  const store = createStore(f.dataDir);
  try { assert.equal(Object.hasOwn(store.one('projects', projectId), 'voiceMemory'), false); }
  finally { store.close(); }
  await service.startProject({ projectId, mode: 'translation' });
  await complete(service, projectId);
  assert.ok(f.requests.length > 0);
  assert.ok(f.requests.every(request => request.units.every(unit => unit.id !== finalized.id)));
  assert.equal(f.commands.filter(command => command === 'extract').length, 1);
  assert.deepEqual((await service.listText({ projectId, unitId: finalized.id })).units, [finalized]);
});

test('host-confirmed record columns and manual cards preserve their independent revisions across reopening', async t => {
  const texts = ['Wait beside the lantern.', 'Keep the harbor gate open.'];
  const f = await fixture(t, { units: texts.map((source, index) => ({ id: `r${index}`, kind: 'table-display', source, tokens: [] })) });
  const file = 'records.csv';
  const bytes = Buffer.from(`id,utterance,ink,emblem,coin,turn\nr0,${texts[0]},sailor,sailor,keeper,evening\nr1,${texts[1]},sailor,sailor,keeper,evening\n`);
  await writeFile(path.join(f.gameDir, file), bytes);
  const { id: projectId } = await f.service.createProject({ gameDir: f.gameDir });
  // Seed the same digest-bound locator previously admitted by the host record reader.
  const initial = (await f.service.listText({ projectId })).units;
  const { rows } = readTable({ bytes, file }), reader = createRecordSourceReader({ bytes, file });
  const store = createStore(f.dataDir);
  try {
    initial.forEach((unit, index) => {
      const { byteStart, byteEnd } = rows[index][1];
      const locator = { file, format: 'table-cell', encoding: 'utf-8', byteStart, byteEnd,
        table: { delimiter: ',', key: unit.legacyId, keyColumn: 'id', sourceColumn: 'utterance', targetColumn: 'utterance' } };
      const sourceContext = reader.contextFor({ locator, source: unit.source });
      assert.equal(sourceContext.facts.recordLocator.state, 'confirmed');
      store.putUnit(projectId, { ...unit, context: { ...unit.context, sourceContext, adaptationLocator: locator } });
    });
  } finally { store.close(); }
  let service = await f.reopen();
  const read = () => service.readVoiceMemory({ projectId });
  const [first, second] = (await service.listText({ projectId })).units;
  const selected = () => service.readVoiceSource({ projectId, unitId: first.id });
  const before = await selected();
  assert.equal(before.source, texts[0]);
  assert.equal(before.record.fresh, true);
  assert.deepEqual(before.scopes, { speaker: [], relationship: [] });
  assert.ok(before.record.fields.some(field => field.kind === 'column' && field.key === 'ink' && field.value === 'sailor'));
  let memory = await read(), cardId;
  const change = async (action, claim) => {
    memory = await service.changeVoiceMemory({ projectId, expectedRevision: memory.revision, cardId, action, claim });
    return memory;
  };
  const roleClaim = { unitId: first.id, expectedUnitRevision: first.revision,
    roles: { speaker: { column: 'ink' }, addressee: { column: 'coin' }, branch: { column: 'turn' } } };
  await assert.rejects(change('confirmRoleMap', { ...roleClaim, roles: { speaker: { column: 'missing' } } }), { code: 'VOICE_MEMORY_CONFLICT' });
  await change('confirmRoleMap', roleClaim);
  assert.equal(memory.roleMaps[0].anchorUnitId, first.id);
  assert.equal(Object.hasOwn(memory.roleMaps[0], 'records'), false);
  const mapId = memory.roleMaps[0].id;
  const draft = await accept(service, projectId, 0, '留在灯旁等待。', 'save');
  const approved = await selected();
  assert.equal(approved.speaker.label, 'sailor');
  assert.equal(approved.addressee.label, 'keeper');
  assert.equal(approved.record.roleMap.state, 'confirmed');
  assert.deepEqual(approved.scopes.relationship, ['record']);
  assert.equal((await service.readVoiceSource({ projectId, unitId: second.id })).speaker.label, 'sailor');

  const claim = { kind: 'relationship', facet: 'relationship', value: '同伴', scope: { type: 'record' },
    evidence: [{ unitId: first.id, expectedUnitRevision: approved.revision, start: 0, end: 4 }] };
  await assert.rejects(change('create', { ...claim, evidence: [{ ...claim.evidence[0], expectedUnitRevision: approved.revision + 1 }] }),
    { code: 'VOICE_MEMORY_CONFLICT' });
  await change('create', claim);
  cardId = memory.cards[0].id;
  assert.equal(memory.cards[0].state, 'candidate');
  await change('confirm'); await change('lock');
  assert.equal(memory.cards[0].state, 'locked');
  const evidence = await service.readVoiceEvidence({ projectId, cardId });
  assert.equal(evidence.fresh, true);
  assert.equal(evidence.evidence.source, 'Wait');
  assert.equal(evidence.evidence.unitId, first.id);
  assert.deepEqual((await service.listText({ projectId })).units, [draft, second]);

  const locked = memory;
  const confirmedDraft = await accept(service, projectId, 0, draft.translation);
  assert.equal(confirmedDraft.confirmation.source, 'human');
  assert.ok(confirmedDraft.revision > draft.revision);
  assert.deepEqual(await read(), locked);
  const final = await accept(service, projectId, 1, '让港口大门保持开启。');
  assert.equal(final.confirmation.source, 'human');
  service = await f.reopen();
  assert.deepEqual(await read(), locked);
  const reopened = (await service.listText({ projectId })).units;
  assert.deepEqual(reopened, [confirmedDraft, final]);
  await change('revoke');
  assert.equal(memory.cards[0].state, 'revoked');
  assert.equal(memory.history.at(-1).previous.state, 'locked');
  assert.equal(memory.history.at(-1).actor, 'human:local');
  service = await f.reopen();
  assert.deepEqual(await read(), memory);
  await change('restore');
  assert.equal(memory.cards[0].state, 'locked');

  const revisedDraft = await accept(service, projectId, 0, '在灯火旁等着。');
  memory = await read();
  assert.equal(memory.cards[0].state, 'stale');
  const revisedEvidence = { evidence: [{ ...claim.evidence[0], expectedUnitRevision: revisedDraft.revision }] };
  await change('rebind', revisedEvidence);
  assert.equal(memory.cards[0].state, 'locked');

  await change('confirmRoleMap', { ...roleClaim, expectedUnitRevision: revisedDraft.revision,
    roles: { ...roleClaim.roles, speaker: { column: 'emblem' } } });
  assert.equal(memory.roleMaps[0].id, mapId);
  assert.equal(memory.cards[0].state, 'stale');
  assert.equal(memory.cards[0].staleFrom, 'locked');
  assert.equal((await service.readVoiceEvidence({ projectId, cardId })).fresh, false);
  await change('rebind', revisedEvidence);
  assert.equal(memory.cards[0].state, 'locked');
  assert.equal(memory.cards[0].id, cardId);
  assert.equal((await service.readVoiceEvidence({ projectId, cardId })).fresh, true);

  await writeFile(path.join(f.gameDir, file), bytes.toString().replace('ink', 'changed'));
  const stale = await selected();
  assert.equal(stale.record.roleMap.state, 'stale');
  assert.equal(stale.record.fresh, false);
  assert.deepEqual(stale.record.fields, []);
  assert.equal((await read()).cards[0].state, 'stale');
  assert.equal(f.requests.length, 0);
});
