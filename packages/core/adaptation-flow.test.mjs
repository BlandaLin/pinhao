import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';
import { createAdapterLab } from '../technical/adaptation/adapter-lab.mjs';
import { runAdaptation } from '../technical/adaptation.mjs';

const root = path.resolve('local', 'adaptation-flow-tests');
await mkdir(root, { recursive: true });
const secrets = { encrypt: value => `test:${Buffer.from(value).toString('base64')}`, decrypt: value => Buffer.from(value.slice(5), 'base64').toString() };
const provider = async ({ wire, role }) => {
  const input = wire.payload;
  return { records: input.units.map(unit => ({ id: unit.id, translation: role === 'proofreading' ? unit.currentTranslation : `译文：${unit.source}`, notes: '' })) };
};
const technicalProvider = async () => ({ decision: 'native-standard', summary: '中性配方检查完成', selectedCandidateIds: [] });

async function until(service, projectId, predicate = project => project.status === 'completed', timeout = 20000) {
  const end = Date.now() + timeout;
  let latest;
  while (Date.now() < end) {
    latest = await service.getProject({ projectId });
    if (predicate(latest)) return latest;
    if (latest.status === 'paused' && predicate !== undefined && latest.lastError) throw new Error(`制作暂停：${latest.lastError}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`等待项目超时：${JSON.stringify(latest)}`);
}

function adapter(file, id = 'extra-scene', field = 'lines') {
  const manifest = { schemaVersion: 1, id, version: '1.0.0', engine: 'Neutral Custom Resource', scope: { files: [file] }, license: 'GPL-3.0-or-later', sources: [] };
  const resource = JSON.stringify(file);
  const code = `({detect(host){return {matched:host.list('').some(item=>item.path===${resource})}},extract(host){const data=JSON.parse(host.readText(${resource}));return {units:data.${field}.map((source,i)=>({id:'${id}:'+i,source,kind:'message',context:{file:${resource},scene:'neutral'},locator:{file:${resource},pointer:'/${field}/'+i}})),coverage:[{file:${resource},status:'extracted'}]}},validate(){return {valid:true}},roundtrip(host){host.writeBytes(${resource},host.readBytes(${resource}));return {}},build(host,input){const data=JSON.parse(host.readText(${resource}));for(const unit of input.units)if(Object.hasOwn(input.translations,unit.id))data.${field}[Number(unit.locator.pointer.split('/').pop())]=input.translations[unit.id];host.writeText(${resource},JSON.stringify(data));return {}},assemble(){return {complete:true}}})`;
  return { manifest, code };
}

function nativeWorker({ unknown = false, engine = 'RPG Maker MV' } = {}) {
  return async (command, args) => {
    if (command === 'catalog') return { engines: [] };
    if (command === 'assistInfo') return { supported: false, modes: [] };
    if (command === 'probe') {
      if (unknown) throw Object.assign(new Error('Unknown neutral engine header'), { code: 'UNKNOWN_ENGINE' });
      return { engine, root: '.', capabilities: { extract: true, nativeBuild: true, assist: false } };
    }
    if (command === 'extract') {
      const value = JSON.parse(await readFile(path.join(args.gameDir, 'data', 'native.json'), 'utf8'));
      await mkdir(args.workspaceDir, { recursive: true });
      await writeFile(path.join(args.workspaceDir, 'fixture-native-source.json'), JSON.stringify({ gameDir: args.gameDir }));
      const units = value.lines.map((source, index) => ({ id: `native:${index}`, source, kind: 'message', tokens: [], context: { file: 'data/native.json', scene: 'neutral-native' } }));
      await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: Object.fromEntries(units.map(unit => [unit.id, { controls: {} }])) }));
      return { workspaceDir: args.workspaceDir, units, sourceFingerprint: sha256(value), coverage: { resources: [{ file: 'data/native.json', status: 'text_extracted', units: units.length }] } };
    }
    if (command === 'roundtrip' || command === 'validate') return { valid: true, passed: true };
    if (command === 'build') {
      assert.equal(unknown, false, 'unknown engine uses the verified lab build route');
      const source = JSON.parse(await readFile(path.join(args.workspaceDir, 'fixture-native-source.json'), 'utf8'));
      const data = JSON.parse(await readFile(path.join(source.gameDir, 'data', 'native.json'), 'utf8'));
      for (const translation of args.translations) {
        assert.match(translation.id, /^native:/, 'supplemental records stay out of the mature native writer');
        data.lines[Number(translation.id.split(':')[1])] = translation.translation;
      }
      await mkdir(path.join(args.outputDir, 'data'), { recursive: true });
      await writeFile(path.join(args.outputDir, 'data', 'native.json'), JSON.stringify(data));
      return { buildDir: args.outputDir };
    }
    if (command === 'assemble') {
      assert.equal(unknown, false, 'unknown engine uses the verified lab assembler');
      await cp(args.gameDir, args.outputDir, { recursive: true });
      await cp(args.buildDir, args.outputDir, { recursive: true });
      return { outputDir: args.outputDir, launchPath: path.join(args.outputDir, 'Game.exe') };
    }
    throw new Error(`Unexpected native command ${command}`);
  };
}

async function fixture(t, { unknown = false, strict = false, adaptationProvider, engine } = {}) {
  const directory = await mkdtemp(path.join(root, 'flow-'));
  const gameDir = path.join(directory, 'game'), dataDir = path.join(directory, 'app-data'), labDir = path.join(directory, 'recipes');
  await mkdir(path.join(gameDir, 'data'), { recursive: true });
  await mkdir(path.join(gameDir, 'save'));
  await writeFile(path.join(gameDir, 'save', 'private-save.rpgsave'), 'keep-save');
  await writeFile(path.join(gameDir, 'Game.exe'), 'neutral executable marker');
  if (!unknown) await writeFile(path.join(gameDir, 'data', 'native.json'), '{"lines":["A known whole scene."],"logic":{"switch":9}}');
  await writeFile(path.join(gameDir, 'data', 'custom.json'), '{"lines":["A hidden whole scene."],"logic":{"id":"keep"}}');
  const worker = nativeWorker({ unknown, engine });
  const projectFor = ({ projectId }) => {
    const store = createStore(dataDir);
    try { return store.one('projects', projectId); }
    finally { store.close(); }
  };
  const workspaceFor = input => projectFor(input).workspaceDir;
  const create = async () => createService({ dataDir, worker, secrets, provider, technicalProvider, scriptTools: null, imageTools: null, adapterLab: await createAdapterLab({ dataDir: labDir, workspaceFor }), adaptationProvider });
  let service = await create();
  const settings = defaultSettings(); settings.pauseOnLocalFailure = strict; settings.connection.model = 'neutral-fixture'; settings.connection.apiKey = 'host-fixture-key';
  await service.saveSettings(settings);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  return { directory, gameDir, projectFor, get service() { return service; }, reopen: async () => { await service.close(); service = await create(); return service; } };
}

test('unknown engine enters the shared technical queue, repairs an adapter and reuses it after service restart', async t => {
  let modelSessions = 0;
  const selected = adapter('data/custom.json', 'unknown-scene');
  const f = await fixture(t, { unknown: true, adaptationProvider: args => runAdaptation({ ...args, generate: async ({ tools }) => {
    modelSessions++;
    const broken = await tools.write_adapter.execute({ ...selected, code: selected.code.replace("JSON.parse(host.readText", "JSON.parseBROKEN(host.readText") });
    assert.equal((await tools.validate_adapter.execute({ candidateId: broken.candidateId })).passed, false);
    const repaired = await tools.write_adapter.execute(selected);
    const validation = await tools.validate_adapter.execute({ candidateId: repaired.candidateId });
    assert.equal(validation.passed, true, validation.error?.message);
    await tools.submit_recipe.execute({ candidateId: repaired.candidateId, validationId: validation.validationId, metadata: { summary: 'Unknown neutral game text' } });
  } }) });
  const before = await readFile(path.join(f.gameDir, 'data', 'custom.json'));
  const created = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(created.status, 'failed');
  assert.match(created.lastError, /Unknown neutral engine/);
  await f.service.startProject({ projectId: created.id });
  const completed = await until(f.service, created.id);
  assert.equal(modelSessions, 1);
  assert.equal(completed.total, 1);
  assert.equal(completed.builds.length, 1);
  assert.ok(completed.tasks.some(task => task.role === 'technical' && task.status === 'succeeded'));
  const product = JSON.parse(await readFile(path.join(completed.builds[0].path, 'data', 'custom.json'), 'utf8'));
  assert.deepEqual(product.lines, ['译文：A hidden whole scene.']);
  assert.equal(product.logic.id, 'keep');
  assert.deepEqual(await readFile(path.join(f.gameDir, 'data', 'custom.json')), before);
  assert.equal(await readFile(path.join(f.gameDir, 'save', 'private-save.rpgsave'), 'utf8'), 'keep-save');
  await f.reopen();
  const second = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: second.id });
  const reused = await until(f.service, second.id);
  assert.equal(reused.adaptation.reused, true);
  assert.equal(reused.total, 1);
  assert.equal(modelSessions, 1, 'second import reuses a persisted recipe without another model session');
  const project = f.projectFor({ projectId: second.id }), workDir = project.workspaceDir;
  const binding = JSON.parse(await readFile(path.join(project.workbenchDir, 'pinhao-adapter-binding.json'), 'utf8').then(text => text.trim().split('\n').at(-1)));
  const validation = JSON.parse(await readFile(path.join(workDir, 'technical-lab', 'validations', `${binding.validationId}.json`), 'utf8').then(text => text.trim().split('\n').at(-1)));
  assert.equal(validation.passed, true);
  assert.ok(validation.sample.path.startsWith(path.join(workDir, 'technical-lab', 'runs') + path.sep));
});

test('coverage gaps add a checked supplemental overlay while preserving the mature native writer', async t => {
  const selected = adapter('data/custom.json', 'supplement-scene');
  const f = await fixture(t, { adaptationProvider: args => runAdaptation({ ...args, generate: async ({ tools }) => {
    const context = await tools.inspect_context.execute({});
    assert.ok(context.coverage.triggers.includes('suspected-omission'));
    const candidate = await tools.write_adapter.execute(selected);
    const validation = await tools.validate_adapter.execute({ candidateId: candidate.candidateId });
    await tools.submit_recipe.execute({ candidateId: candidate.candidateId, validationId: validation.validationId, metadata: {} });
  } }) });
  const beforeNative = await readFile(path.join(f.gameDir, 'data', 'native.json'));
  const beforeCustom = await readFile(path.join(f.gameDir, 'data', 'custom.json'));
  const created = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(created.status, 'ready');
  assert.equal(created.total, 1);
  assert.equal(created.coverage.needsAdaptation, true);
  await f.service.startProject({ projectId: created.id });
  const completed = await until(f.service, created.id);
  assert.equal(completed.engine, 'RPG Maker MV');
  assert.equal(completed.total, 2);
  const productDir = completed.builds[0].path;
  assert.deepEqual(JSON.parse(await readFile(path.join(productDir, 'data', 'native.json'), 'utf8')), { lines: ['译文：A known whole scene.'], logic: { switch: 9 } });
  const custom = JSON.parse(await readFile(path.join(productDir, 'data', 'custom.json'), 'utf8'));
  assert.deepEqual(custom.lines, ['译文：A hidden whole scene.']);
  assert.equal(custom.logic.id, 'keep');
  assert.deepEqual(await readFile(path.join(f.gameDir, 'data', 'native.json')), beforeNative);
  assert.deepEqual(await readFile(path.join(f.gameDir, 'data', 'custom.json')), beforeCustom);
});

test('a closed Godot project accepts missing clues, appends the missed line and rebuilds its confirmed translations', async t => {
  const nativeFile = 'data/native.json', customFile = 'data/custom.json';
  const clues = ['Duck!', '渡口场景里的警告'];
  const source = { lines: ['Ferry ahead.'], alarm: [clues[0]], logic: { switch: 9 } };
  let investigating = false;
  const contexts = [];
  const f = await fixture(t, { engine: 'Godot', strict: true,
    adaptationProvider: args => runAdaptation({ ...args, generate: async ({ tools }) => {
      let definition;
      if (investigating) {
        const context = await tools.inspect_context.execute({});
        contexts.push(context.missingClues);
        assert.deepEqual(context.missingClues, clues);
        assert.deepEqual(f.projectFor({ projectId: args.project.id }).adaptationRequest.missingClues, clues);
        const hits = await tools.search_files.execute({ query: context.missingClues[0], content: true });
        assert.deepEqual([...new Set(hits.items.map(hit => hit.file))], [nativeFile]);
        definition = adapter(nativeFile, 'ferry-alarm', 'alarm');
      } else definition = adapter(customFile, 'ferry-scene');
      definition.manifest.engine = 'Godot';
      const candidate = await tools.write_adapter.execute(definition);
      const validation = await tools.validate_adapter.execute({ candidateId: candidate.candidateId });
      assert.equal(validation.passed, true, JSON.stringify(validation.error));
      const result = await tools.submit_recipe.execute({ candidateId: candidate.candidateId, validationId: validation.validationId, metadata: {} });
      assert.equal(result.taskComplete, true, JSON.stringify(result));
    } }),
  });
  await writeFile(path.join(f.gameDir, nativeFile), JSON.stringify(source));
  await writeFile(path.join(f.gameDir, 'project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://dock.tscn"\n');
  await writeFile(path.join(f.gameDir, 'dock.tscn'), '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://dock.gd" id="1"]\n[node name="Dock" type="Label"]\nscript = ExtResource("1")\n');
  await writeFile(path.join(f.gameDir, 'dock.gd'), 'extends Label\nfunc _ready():\n\tvar scene = JSON.parse_string(FileAccess.get_file_as_string("res://data/native.json"))\n\tset("text", scene.alarm[0])\n');
  const created = await f.service.beginProject({ gameDir: f.gameDir });
  const input = { projectId: created.id };
  await until(f.service, created.id, project => project.status === 'ready');
  await f.service.startProject(input);
  const closed = await until(f.service, created.id);
  assert.equal(closed.engine, 'Godot');
  assert.equal(closed.coverage.needsAdaptation, false);
  assert.equal(closed.total, 2);
  assert.equal(f.projectFor(input).adaptationRequest, undefined);
  await f.reopen();
  const translations = { 'Ferry ahead.': '前方渡口。', 'A hidden whole scene.': '请登船。' };
  for (const unit of (await f.service.listText(input)).units) {
    await f.service.saveText({ ...input, unitId: unit.id, expectedRevision: unit.revision, translation: translations[unit.source], notes: '人工校对', action: 'confirm' });
  }
  const old = (await f.service.listText(input)).units;
  for (const unit of old) {
    assert.equal(unit.confirmation.source, 'human');
    assert.equal(unit.notesOrigin, 'human');
    assert.equal(unit.status, 'proofread');
  }
  const previous = await f.service.buildProject(input);
  assert.deepEqual(JSON.parse(await readFile(path.join(previous.path, nativeFile), 'utf8')), { ...source, lines: ['前方渡口。'] });
  await assert.rejects(f.service.retryAdaptation(input), /当前资源适配已完成/);
  for (const invalid of [null, [], [''], '   ', ['valid', 1], 'x'.repeat(513), Array(17).fill('x')]) {
    await assert.rejects(f.service.retryAdaptation({ ...input, missingClues: invalid }), /漏句线索/);
    assert.equal(f.projectFor(input).adaptationRequest, undefined);
  }
  await assert.rejects(f.service.retryAdaptation({ ...input, recheck: 'true' }), /recheck/);
  investigating = true;
  await f.service.retryAdaptation({ ...input, missingClues: [` ${clues[0]} `, clues[1], clues[0]] });
  const completed = await until(f.service, created.id, project => project.status === 'ready');
  assert.equal(completed.total, 3);
  assert.deepEqual(contexts, [clues]);
  assert.equal(f.projectFor(input).adaptationRequest, undefined);
  await f.reopen();
  const all = (await f.service.listText(input)).units;
  assert.deepEqual(all.slice(0, 2), old);
  const added = all[2];
  assert.equal(added.source, clues[0]);
  assert.equal(added.status, 'pending');
  await f.service.saveText({ ...input, unitId: added.id, expectedRevision: added.revision, translation: '快低头！', action: 'confirm' });
  const built = await f.service.buildProject(input);
  assert.deepEqual(JSON.parse(await readFile(path.join(built.path, nativeFile), 'utf8')), { ...source, lines: ['前方渡口。'], alarm: ['快低头！'] });
  assert.deepEqual(JSON.parse(await readFile(path.join(built.path, customFile), 'utf8')), { lines: ['请登船。'], logic: { id: 'keep' } });
  assert.deepEqual((await f.service.listText(input)).units.slice(0, 2), old);
  assert.equal(await readFile(path.join(f.gameDir, nativeFile), 'utf8'), JSON.stringify(source));
  assert.equal(await readFile(path.join(f.gameDir, customFile), 'utf8'), '{"lines":["A hidden whole scene."],"logic":{"id":"keep"}}');
});

test('continueAvailableText keeps the deferred request reopenable and prioritizes clue-hit files without overwriting confirmed text', async t => {
  const nativeFile = 'data/native.json', customFile = 'data/custom.json';
  const clue = 'Duck!';
  let investigating = false;
  const contexts = [];
  const f = await fixture(t, { engine: 'Godot', strict: true,
    adaptationProvider: args => {
      if (!investigating) return { status: 'verified', extractions: [] };
      return runAdaptation({ ...args, generate: async ({ tools }) => {
        const context = await tools.inspect_context.execute({});
        contexts.push({ missingClues: context.missingClues, missingClueFiles: context.missingClueFiles, files: context.assignment?.files });
        assert.deepEqual(context.assignment?.files, [nativeFile]);
        const definition = adapter(nativeFile, 'deferred-clue-alarm', 'alarm');
        definition.manifest.engine = 'Godot';
        const candidate = await tools.write_adapter.execute(definition);
        const validation = await tools.validate_adapter.execute({ candidateId: candidate.candidateId });
        assert.equal(validation.passed, true, JSON.stringify(validation.error ?? validation.diagnostics));
        await tools.submit_recipe.execute({ candidateId: candidate.candidateId, validationId: validation.validationId, metadata: {} });
      } });
    } });
  const settings = defaultSettings();
  settings.pauseOnLocalFailure = true;
  settings.proofreading = false;
  settings.connection.model = 'neutral-fixture';
  settings.connection.apiKey = 'host-fixture-key';
  await f.service.saveSettings(settings);
  const source = { lines: ['Ferry ahead.'], alarm: [clue], logic: { switch: 9 } };
  await writeFile(path.join(f.gameDir, nativeFile), JSON.stringify(source));
  await writeFile(path.join(f.gameDir, customFile), '{"lines":["A hidden whole scene."],"logic":{"id":"keep"}}');
  await writeFile(path.join(f.gameDir, 'project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://dock.tscn"\n');
  await writeFile(path.join(f.gameDir, 'dock.tscn'), '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://dock.gd" id="1"]\n[node name="Dock" type="Label"]\nscript = ExtResource("1")\n');
  await writeFile(path.join(f.gameDir, 'dock.gd'), 'extends Label\nfunc _ready():\n\ttext = "A hidden whole scene."\n\tvar scene = JSON.parse_string(FileAccess.get_file_as_string("res://data/native.json"))\n\tset("text", scene.alarm[0])\n');
  const created = await f.service.beginProject({ gameDir: f.gameDir });
  const input = { projectId: created.id };
  await until(f.service, created.id, project => project.status === 'ready', 30000);
  const before = (await f.service.listText(input)).units;
  assert.equal(before.length, 1);
  await f.service.saveText({ ...input, unitId: before[0].id, expectedRevision: before[0].revision, translation: '前方渡口。', notes: '人工定稿', action: 'confirm' });
  const confirmed = (await f.service.listText(input)).units[0];
  assert.equal(confirmed.confirmation.source, 'human');
  assert.equal(confirmed.notesOrigin, 'human');
  await f.service.startProject(input);
  const paused = await until(f.service, created.id, project => project.status === 'paused', 30000);
  assert.ok(!paused.adaptationDeferred, 'an ordinary paused adaptation is not yet the deferred text path');
  assert.ok(f.projectFor(input).adaptationRequest, 'the paused technical request stays attached');
  await f.service.continueAvailableText(input);
  const completed = await until(f.service, created.id, project => project.status === 'completed', 30000);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.adaptationDeferred, true, 'deferred adaptation survives text completion and export');
  assert.ok(f.projectFor(input).adaptationRequest, 'continueAvailableText keeps the pending request for later clues');
  const assertConfirmed = unit => {
    assert.equal(unit.translation, confirmed.translation);
    assert.deepEqual(unit.confirmation, confirmed.confirmation);
    assert.equal(unit.notes, confirmed.notes);
    assert.equal(unit.notesOrigin, confirmed.notesOrigin);
    assert.deepEqual(unit.review, confirmed.review);
    assert.equal(unit.status, confirmed.status);
  };
  assertConfirmed((await f.service.listText(input)).units[0]);
  const productBefore = await readFile(path.join(completed.builds[0].path, nativeFile), 'utf8');
  investigating = true;
  await f.service.retryAdaptation({ ...input, missingClues: [clue] });
  const rechecked = await until(f.service, created.id, project => project.status === 'ready', 30000);
  assert.deepEqual(contexts, [{ missingClues: [clue], missingClueFiles: [nativeFile], files: [nativeFile] }]);
  assert.equal(f.projectFor(input).adaptationRequest, undefined, 'the clue pass closes only after integrating new text');
  const all = (await f.service.listText(input)).units;
  assertConfirmed(all[0]);
  const added = all.find(unit => unit.source === clue);
  assert.ok(added, JSON.stringify(all.map(unit => unit.source)));
  assert.equal(added.status, 'pending');
  assert.equal(await readFile(path.join(rechecked.builds[0].path, nativeFile), 'utf8'), productBefore);
});

test('a string clue or an explicit Godot recheck persists a new request before technical model preflight', async t => {
  const f = await fixture(t, { engine: 'Godot' });
  await writeFile(path.join(f.gameDir, 'data', 'custom.json'), '{}');
  await f.service.saveSettings(defaultSettings());
  for (const options of [{ missingClues: '  Wait here.  ' }, { recheck: true }]) {
    const project = await f.service.createProject({ gameDir: f.gameDir });
    const input = { projectId: project.id };
    assert.equal(project.status, 'ready');
    assert.equal(f.projectFor(input).adaptationRequest, undefined);
    await assert.rejects(f.service.retryAdaptation({ ...input, ...options }), /技术模型/);
    const request = f.projectFor(input).adaptationRequest;
    assert.ok(request.id);
    assert.deepEqual(request.missingClues, options.missingClues ? ['Wait here.'] : undefined);
    await f.reopen();
    await assert.rejects(f.service.retryAdaptation(input), /技术模型/);
    assert.deepEqual(f.projectFor(input).adaptationRequest, request);
  }
});

test('a Godot clue stays open when the technical result claims success without adding a location', async t => {
  let calls = 0;
  const f = await fixture(t, { engine: 'Godot', adaptationProvider: async () => {
    calls++;
    return { status: 'verified', extractions: [] };
  } });
  await writeFile(path.join(f.gameDir, 'data', 'custom.json'), '{}');
  const { id: projectId } = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId };
  const before = (await f.service.listText(input)).units;
  await f.service.retryAdaptation({ projectId, missingClues: 'Check the ferry alarm.' });
  const paused = await until(f.service, projectId, project => project.status === 'paused');
  assert.equal(calls, 1);
  assert.match(paused.lastError, /尚未接入/);
  assert.deepEqual(f.projectFor(input).adaptationRequest.missingClues, ['Check the ferry alarm.']);
  assert.deepEqual((await f.service.listText(input)).units, before);
});

test('cancelling adaptation and restarting the service resumes the candidate and retains existing translations', async t => {
  let enter, entered = new Promise(resolve => { enter = resolve; }), sessions = 0;
  const selected = adapter('data/custom.json', 'resume-scene');
  const f = await fixture(t, { adaptationProvider: args => runAdaptation({ ...args, generate: async ({ tools, signal }) => {
    if (++sessions === 1) {
      await tools.write_adapter.execute(selected); enter();
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } else {
      const context = await tools.inspect_context.execute({});
      assert.equal(context.progress.attempts, 1);
      const candidateId = context.progress.candidateId;
      assert.equal((await tools.read_adapter.execute({ candidateId })).code, selected.code);
      const validation = await tools.validate_adapter.execute({ candidateId });
      await tools.submit_recipe.execute({ candidateId, validationId: validation.validationId, metadata: {} });
    }
  } }) });
  const created = await f.service.createProject({ gameDir: f.gameDir });
  const native = (await f.service.listText({ projectId: created.id })).units[0];
  await f.service.saveText({ projectId: created.id, unitId: native.id, expectedRevision: native.revision, translation: '已有人工校对成果。', notes: '保留这份成果', action: 'confirm' });
  await f.service.startProject({ projectId: created.id });
  await entered;
  await f.service.cancelProject({ projectId: created.id });
  assert.equal((await f.service.getProject({ projectId: created.id })).status, 'paused');
  await f.reopen();
  const preserved = (await f.service.listText({ projectId: created.id })).units[0];
  assert.equal(preserved.translation, '已有人工校对成果。');
  assert.equal(preserved.notes, '保留这份成果');
  await f.service.startProject({ projectId: created.id });
  const completed = await until(f.service, created.id);
  assert.equal(sessions, 2, JSON.stringify({ adaptation: completed.adaptation, total: completed.total, deferred: completed.adaptationDeferred,
    request: f.projectFor({ projectId: created.id }).adaptationRequest }));
  assert.equal(completed.total, 2);
  const texts = (await f.service.listText({ projectId: created.id })).units;
  assert.equal(texts.find(unit => unit.legacyId === 'native:0').translation, '已有人工校对成果。');
  assert.equal(await readFile(path.join(f.gameDir, 'save', 'private-save.rpgsave'), 'utf8'), 'keep-save');
  const nativeOutput = JSON.parse(await readFile(path.join(completed.builds[0].path, 'data', 'native.json'), 'utf8'));
  assert.deepEqual(nativeOutput.lines, ['已有人工校对成果。']);
});

for (const unknown of [true, false]) test(`remaining uncovered resources keep ${unknown ? 'full' : 'supplemental'} adaptation paused after a valid single-scope recipe`, async t => {
  const selected = adapter('data/custom.json', unknown ? 'partial-full-scene' : 'partial-extra-scene');
  const f = await fixture(t, { unknown, strict: true, adaptationProvider: args => runAdaptation({ ...args, generate: async ({ tools }) => {
    const candidate = await tools.write_adapter.execute(selected);
    const validation = await tools.validate_adapter.execute({ candidateId: candidate.candidateId });
    assert.equal(validation.passed, true, validation.error?.message);
    await tools.submit_recipe.execute({ candidateId: candidate.candidateId, validationId: validation.validationId, metadata: { summary: 'Only the first extra resource is covered' } });
  } }) });
  const missingFile = path.join(f.gameDir, 'data', 'missing.json');
  await writeFile(missingFile, '{"dialogue":["A second uncovered whole scene."],"logic":{"target":"keep-second"}}');
  const beforeMissing = await readFile(missingFile);
  const created = await f.service.createProject({ gameDir: f.gameDir });
  if (!unknown) {
    assert.equal(created.coverage.needsAdaptation, true);
    const native = (await f.service.listText({ projectId: created.id })).units[0];
    await f.service.saveText({ projectId: created.id, unitId: native.id, expectedRevision: native.revision, translation: '已有准确译文。', notes: '保留原有成果', action: 'confirm' });
  }
  await f.service.startProject({ projectId: created.id });
  const terminal = await until(f.service, created.id, project => ['paused', 'failed', 'completed'].includes(project.status));
  assert.equal(terminal.status, 'paused', 'a verified partial recipe cannot mark unresolved resource coverage as completed');
  assert.equal(terminal.coverage.needsAdaptation, true, 'remaining extraction evidence stays attached to the project');
  assert.equal(terminal.builds.length, 0, 'a partial extraction stays in the technical stage');
  assert.deepEqual(await readFile(missingFile), beforeMissing);
  assert.equal(await readFile(path.join(f.gameDir, 'save', 'private-save.rpgsave'), 'utf8'), 'keep-save');
  if (!unknown) assert.equal((await f.service.listText({ projectId: created.id })).units.find(unit => unit.legacyId === 'native:0').translation, '已有准确译文。');
});
