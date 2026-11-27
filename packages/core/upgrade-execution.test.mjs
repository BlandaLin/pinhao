import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { createStore as createDatabaseStore } from './store.mjs';

const parent = path.resolve(process.env.PINHAO_SERVICE_TEST_TEMP ?? 'local/upgrade-execution-tests');
await mkdir(parent, { recursive: true });

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(parent, 'flow-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'profile');
  await mkdir(gameDir); await writeFile(path.join(gameDir, 'original.txt'), 'preserved original');
  const raw = options.units ?? [0, 1].map(id => ({ id: `line-${id}`, source: `A quiet room ${id}.`, kind: 'message', tokens: [], context: { file: 'scene.json' } }));
  const calls = [];
  const service = await createService({ dataDir, scriptTools: null, imageTools: null,
    technicalProvider: async () => ({ decision: 'native', summary: 'Neutral verification' }),
    provider: async args => { const payload = args.wire.payload; calls.push({ role: args.role, payload }); return options.provider?.(args, payload) ?? { records: payload.units.map(unit => ({ id: unit.id, translation: unit.currentTranslation ?? `中文 ${unit.source}` })) }; },
    worker: async (command, args) => {
      if (command === 'catalog') return {};
      if (command === 'probe') return { engine: 'MV' };
      if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); return { workspaceDir: args.workspaceDir, units: raw }; }
      if (['validate', 'roundtrip'].includes(command)) return {};
      if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'text.json'), JSON.stringify(args.translations)); return { buildDir: args.outputDir }; }
      if (command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'Game.exe'), 'neutral launcher'); await writeFile(path.join(args.outputDir, 'text.json'), await readFile(path.join(args.buildDir, 'text.json'))); return { outputDir: args.outputDir, launchPath: path.join(args.outputDir, 'Game.exe') }; }
      throw new Error(`Unexpected neutral command ${command}`);
    }, ...options.service });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  await service.saveSettings({ ...defaultSettings(), proofreading: false, concurrency: 1, connection: { baseUrl: 'http://localhost:1/v1', model: 'neutral' }, ...options.settings });
  const project = await service.createProject({ gameDir });
  return { root, dataDir, gameDir, service, project, calls };
}

async function finish(service, projectId) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const project = await service.getProject({ projectId });
    if (['completed', 'paused', 'failed'].includes(project.status)) return project;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Neutral service verification timed out');
}

async function measureOutputReads(directory, run, onChunk) {
  const createReadStream = fs.createReadStream;
  let bytes = 0;
  fs.createReadStream = (file, ...args) => {
    const stream = createReadStream(file, ...args);
    if (typeof file !== 'string') return stream;
    const relative = path.relative(directory, file);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return stream;
    const input = { [Symbol.asyncIterator]: stream[Symbol.asyncIterator].bind(stream) };
    stream[Symbol.asyncIterator] = async function* () {
      for await (const chunk of input) {
        bytes += chunk.length;
        if (onChunk) await onChunk();
        yield chunk;
      }
    };
    return stream;
  };
  syncBuiltinESMExports();
  try { return { result: await run(), bytes }; }
  finally { fs.createReadStream = createReadStream; syncBuiltinESMExports(); }
}

test('exception recovery isolates divergent linked candidates and retains unrelated completed records', async t => {
  const raw = ['a', 'b', 'c'].map(id => ({ id, source: id === 'c' ? 'Unrelated.' : 'Shared title', tokens: [], kind: 'message', context: { file: 'scene.json', ...(id !== 'c' ? { syncGroup: 'title' } : {}) } }));
  const f = await fixture(t, { units: raw, provider: async (_args, payload) => {
    throw Object.assign(new Error('Incomplete trailing JSON'), { code: 'INVALID_RESPONSE',
      completedRecords: payload.units.map((unit, index) => ({ id: unit.id, translation: `分歧${index}` })) });
  } });
  const prepared = createStore(f.dataDir);
  try { prepared.put('projects', { ...prepared.one('projects', f.project.id), sampleValidation: { nativeStructure: 'passed' } }); }
  finally { prepared.close(); }
  await f.service.startProject({ projectId: f.project.id });
  const done = await finish(f.service, f.project.id);
  const units = (await f.service.listText({ projectId: f.project.id })).units;
  const linked = units.filter(unit => unit.context.syncGroup);
  assert.equal(linked.length, 2);
  assert.ok(linked.every(unit => unit.status === 'skipped' && unit.translation === 'Shared title'));
  assert.equal(units.find(unit => unit.legacyId === 'c').status, 'translated', JSON.stringify({ error: done.lastError, tasks: done.tasks }));
  assert.equal(done.status, 'completed');
  assert.equal(done.skipped, linked.length);
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'preserved original');
});

test('zero-edit review records evidence issues without rewriting accepted translations', async t => {
  const f = await fixture(t, { settings: { proofreading: true }, provider: async ({ role }, payload) => role === 'proofreading'
    ? { review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id), edits: [],
      issues: [{ unitId: payload.units[0].id, kind: 'needs_evidence', resolution: 'open', message: '保留当前称呼，后续场景可补充身份依据' }] } }
    : { records: payload.units.map(unit => ({ id: unit.id, translation: `安静的房间 ${unit.source}` })) } });
  await f.service.startProject({ projectId: f.project.id });
  const done = await finish(f.service, f.project.id);
  assert.equal(done.status, 'completed', done.lastError);
  const units = (await f.service.listText({ projectId: f.project.id })).units;
  assert.equal(units.every(unit => unit.revision === 1 && unit.status === 'proofread'), true);
  assert.equal(done.issues.some(issue => issue.category === 'review-evidence'), true);
  assert.deepEqual(f.calls.filter(call => call.role === 'proofreading').map(call => call.payload.reviewScope?.stage), ['scene', 'consistency']);
});

test('ordinary dialogue is translated independently despite a model-declared equivalence', async t => {
  // The duplicate line carries a different term scope, so host-side fan-out deliberately skips it
  // (fanOutKeyFor includes semanticScope) and this exercises the model-declared equivalence path.
  const raw = Array.from({ length: 18 }, (_, i) => ({ id: `line-${i}`, source: (i === 16 ? 'A quiet room 0.' : `A quiet room ${i}.`).repeat(15), kind: 'message', tokens: [], context: { file: 'scene.json', ...(i === 16 ? { semanticScope: 'room-label' } : {}) } }));
  let sharedSource, sharedTarget, evidenceQueries = 0;
  const f = await fixture(t, { units: raw,
    // This case needs a separate target batch even when the chosen model can combine over 16 short rows.
    settings: { connection: { baseUrl: 'http://localhost:1/v1', model: 'neutral', contextWindow: 32768, maxOutputTokens: 900 } },
    provider: async (_args, payload) => {
      const records = payload.units.map(unit => ({ id: unit.id,
        translation: `${unit.id === sharedTarget ? '另一处译文' : '中文'} ${unit.source}` }));
      const source = payload.units[0];
      if (sharedTarget || !source.source.startsWith('A quiet room 0.')) return { records };
      if (!payload.evidenceResults?.some(answer => answer.query?.text === source.source)) {
        evidenceQueries++;
        return { evidenceRequests: [{ query: { text: source.source, offset: 0, limit: 32 }, reason: 'Find the separately scoped duplicate location label.' }] };
      }
      const target = payload.referenceOnly.find(unit => unit.id !== source.id && unit.source === source.source);
      assert.ok(target);
      sharedSource = source.id;
      sharedTarget = target.id;
      assert.ok(payload.units.every(unit => unit.id !== target.id), 'The separately scoped occurrence must still be a pending read-only reuse target');
      assert.ok(payload.evidenceResults.some(answer => answer.returnedIds.includes(target.id)), 'The host must actually supply the queried occurrence before it becomes equivalence evidence');
      return { records, semanticDecisions: [{ id: 'quiet-room-label', entity: 'room-label', sense: 'same authored location label',
        scope: { unitIds: [source.id, target.id] }, evidenceIds: [source.id, target.id], expectedRevision: 0,
        equivalence: { fromUnitId: source.id, toUnitIds: [target.id] } }] };
    } });
  await f.service.startProject({ projectId: f.project.id });
  const done = await finish(f.service, f.project.id);
  assert.equal(done.status, 'completed', done.lastError);
  assert.equal(evidenceQueries, 1);
  const { units } = await f.service.listText({ projectId: f.project.id });
  const source = units.find(unit => unit.id === sharedSource);
  const target = units.find(unit => unit.id === sharedTarget);
  assert.equal(source.translation, `中文 ${source.source}`);
  assert.equal(target.translation, `另一处译文 ${target.source}`);
  assert.equal(target.status, 'translated');
  assert.equal(target.revision, 1);
  assert.equal(target.semanticDecision, undefined);
  assert.equal(target.buttonEquivalence, undefined);
  assert.equal(f.calls.filter(call => call.role === 'translation'
    && call.payload.units.some(unit => unit.id === sharedTarget)).length, 1);
  const inspection = createStore(f.dataDir);
  try {
    const decision = inspection.one('projects', f.project.id).semanticPreparation.decisions.find(item => item.id === 'quiet-room-label');
    assert.deepEqual(decision?.equivalenceSuggestion, { fromUnitId: sharedSource, toUnitIds: [sharedTarget] });
    assert.equal(decision.equivalence, undefined);
  } finally { inspection.close(); }
  assert.equal(await readFile(path.join(f.gameDir, 'original.txt'), 'utf8'), 'preserved original');
});

test('modified managed output is retained and gets a fresh build instead of stale acceptance', async t => {
  const f = await fixture(t);
  await f.service.startProject({ projectId: f.project.id });
  const done = await finish(f.service, f.project.id);
  const first = done.builds.at(-1);
  await writeFile(path.join(first.path, 'text.json'), 'external edit');
  await assert.rejects(f.service.exportRelease({ projectId: f.project.id, filePath: path.join(f.root, 'share.zip') }), /重新生成/);
  const next = await f.service.buildProject({ projectId: f.project.id });
  assert.notEqual(first.id, next.id);
  assert.equal(await readFile(path.join(first.path, 'text.json'), 'utf8'), 'external edit');
  await f.service.cleanupProject({ projectId: f.project.id });
  assert.equal(await readFile(path.join(first.path, 'text.json'), 'utf8'), 'external edit');
});

test('task SQL fingerprint follows its body when a resumable identity is updated', async t => {
  const root = await mkdtemp(path.join(parent, 'store-')); const store = createDatabaseStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.putTask('project', { id: 'task', fingerprint: 'before' });
  store.putTask('project', { id: 'task', fingerprint: 'after' });
  assert.equal(store.db.prepare('SELECT fingerprint FROM tasks WHERE id=?').get('task').fingerprint, 'after');
  store.putTask('project', { id: 'other', fingerprint: 'before' });
});

test('cleanup checks old output again after a later text edit changed the build identity', async t => {
  const f = await fixture(t);
  await f.service.startProject({ projectId: f.project.id });
  const first = (await finish(f.service, f.project.id)).builds.at(-1);
  const oldTextPath = path.join(first.path, 'text.json');
  const oldText = await readFile(oldTextPath, 'utf8');
  const userText = oldText.replace('quiet', 'noisy');
  assert.notEqual(userText, oldText);
  await writeFile(oldTextPath, userText);
  const unit = (await f.service.listText({ projectId: f.project.id })).units[0];
  await f.service.saveText({ projectId: f.project.id, unitId: unit.id, translation: '后来修订的译文', expectedRevision: unit.revision });
  const second = await f.service.buildProject({ projectId: f.project.id });
  assert.notEqual(first.id, second.id);
  const { result: cleaned, bytes } = await measureOutputReads(first.path, () => f.service.cleanupProject({ projectId: f.project.id }));
  assert.equal(bytes, first.outputManifest.files.reduce((sum, file) => sum + file.size, 0));
  assert.equal(cleaned.removed, 0);
  assert.equal(cleaned.retained, 1);
  assert.equal(await readFile(oldTextPath, 'utf8'), userText);
  t.diagnostic(`Modified old output digest read ${bytes} bytes`);
});

test('automatic cleanup rechecks a save created during old output verification', async t => {
  const f = await fixture(t);
  const projectId = f.project.id;
  const unit = (await f.service.listText({ projectId })).units[0];
  const first = await f.service.buildProject({ projectId });
  const oldTextPath = path.join(first.path, 'text.json');
  const oldText = await readFile(oldTextPath, 'utf8');
  const save = path.join(first.path, 'file1.rpgsave');
  await assert.rejects(stat(save), { code: 'ENOENT' });
  await f.service.saveText({ projectId, unitId: unit.id, translation: '第二版的译文', expectedRevision: unit.revision });

  let saved = false;
  const { result: second, bytes } = await measureOutputReads(first.path, () => f.service.buildProject({ projectId }), async () => {
    if (saved) return;
    await writeFile(save, 'progress made during verification');
    saved = true;
  });
  assert.equal(saved, true);
  assert.equal(bytes, first.outputManifest.files.reduce((sum, file) => sum + file.size, 0));
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await f.service.getProject({ projectId })).builds.map(build => build.id), [first.id, second.id]);
  assert.equal(await readFile(save, 'utf8'), 'progress made during verification');
  assert.equal(await readFile(oldTextPath, 'utf8'), oldText);

  const { result: cleaned, bytes: savedBytes } = await measureOutputReads(first.path, () => f.service.cleanupProject({ projectId }));
  assert.equal(savedBytes, 0);
  assert.equal(cleaned.removed, 0);
  assert.equal(cleaned.retained, 1);
  assert.equal(await readFile(save, 'utf8'), 'progress made during verification');
  t.diagnostic(`Old output digest read ${bytes} bytes while a save appeared, then ${savedBytes} bytes during manual cleanup`);
});
