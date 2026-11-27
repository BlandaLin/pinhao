import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createService, createRunScope, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { scanTerminology } from './glossary.mjs';
import { sha256 } from '../exchange/index.mjs';

function traceReads(t) {
  const reads = new Map();
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    for (const method of ['get', 'all']) {
      const execute = statement[method];
      statement[method] = function (...args) {
        const key = `${method}:${sql}`;
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return execute.apply(this, args);
      };
    }
    return statement;
  });
  return {
    clear: () => reads.clear(),
    count: pattern => [...reads].filter(([sql]) => pattern.test(sql)).reduce((sum, [, count]) => sum + count, 0),
  };
}

function unit(index, status = 'pending') {
  const source = `Neutral scene line ${index}.`;
  return { id: `unit:${index}`, legacyId: `line:${index}`, source, translation: source, notes: '', kind: 'message',
    context: { file: 'data/Scene001.json', event: Math.floor(index / 16), page: 1 }, tokens: [], revision: 0, status, sourceHash: sha256(source) };
}

async function fixture(t, options = {}) {
  const count = options.count ?? 1500;
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-service-performance-'));
  const dataDir = path.join(root, 'data'), gameDir = path.join(root, 'original'), workspaceDir = path.join(root, 'workspace');
  await mkdir(gameDir);
  const seed = createStore(dataDir);
  seed.put('projects', { id: 'neutral-project', name: 'Neutral large project', gameDir, workspaceDir,
      engine: 'MV', prepared: true, status: 'ready', stage: '文字工作台就绪', targetLanguage: 'zh-Hans',
      workbenchDir: path.join(root, 'workspace'), technicalPlan: { decision: 'native' }, sampleValidation: { nativeStructure: 'passed' },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      inventory: { capabilities: { assist: true, assistModes: ['live'] } }, nameGlossary: options.nameGlossary,
      coverage: { format: 1, unitCount: count, summary: { extracted: count }, needsAdaptation: false, triggers: [], completeness: 'structural',
        unknownClusters: Array.from({ length: count }, (_, index) => ({ resource: `resource:${index}`, candidates: ['Neutral candidate.'] })),
        resources: [{ file: 'data/Scene001.json' }], reviewItems: [], dynamicCandidates: [], imageCandidates: [] } });
  seed.transaction('neutral-project', () => {
    for (let index = 0; index < count; index++) {
      const row = options.unit?.(index) ?? unit(index);
      seed.putUnit('neutral-project', row, index); seed.addRevision('neutral-project', row);
    }
    options.seed?.(seed);
  });
  options.seedProjects?.(seed);
  seed.close();
  let modelCalls = 0;
  const service = await createService({ dataDir, worker: async command => {
    if (command === 'catalog') return { engines: [] };
    throw new Error(`Unexpected worker call: ${command}`);
  }, provider: async args => {
    modelCalls++;
    if (options.provider) return options.provider(args);
    throw new Error('This fixture uses no model requests');
  }, scriptTools: null, imageTools: null });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); });
  return { dataDir, workspaceDir, service, modelCalls: () => modelCalls };
}

function seedHistory(store, count) {
  for (let index = 0; index < count; index++) store.putTask('neutral-project', {
    id: `history:${index}`, projectId: 'neutral-project', fingerprint: `history:${index}`,
    role: 'translation', status: 'succeeded', unitIds: [`old:${index}`],
    input: [{ id: `old:${index}`, revision: 0, sourceHash: `hash:${index}` }],
    attempts: 1, requestHistory: [{ receivedCharacters: 4096, status: 'succeeded' }],
    candidateRecords: [{ id: `old:${index}`, translation: 'Retained neutral candidate.' }],
  });
}

test('three hot manual saves in 10,000 rows match a full terminology scan with no full text reads', async t => {
  const trace = traceReads(t), projectId = 'neutral-project', language = 'zh-Hans';
  const rows = Array.from({ length: 10_000 }, (_, index) => unit(index));
  const name = (index, actorId, translation, status, context = {}, fields = {}) => ({ ...rows[index], source: 'Nova', sourceHash: sha256('Nova'),
    kind: 'speaker_name', translation, status, context: { actorId, ...context }, ...fields });
  const syncGroup = 'name-link\uD800';
  rows[0] = name(0, 1, '诺娃', 'proofread', {}, { confirmation: { source: 'human' } });
  rows[1] = name(1, 2, 'Nova', 'pending', { syncGroup });
  rows[2] = name(2, 1, '洛娃', 'translated', { syncGroup });
  const source = 'The Lantern is lit.';
  rows[3] = { ...rows[3], source, sourceHash: sha256(source), translation: '灯亮了。', status: 'translated', termChoices: [{ source: 'Lantern', translation: '灯' }] };
  let expected = scanTerminology(rows, undefined, language);
  let db;
  t.after(() => db?.close());
  const f = await fixture(t, { count: rows.length, unit: index => rows[index], nameGlossary: expected });
  db = new DatabaseSync(path.join(f.workspaceDir, 'pinhao.sqlite'));
  db.exec(`CREATE TRIGGER reject_glossary_write BEFORE UPDATE ON projects
    WHEN instr(new.body, '拒绝译名') > 0 BEGIN SELECT RAISE(ABORT, 'fixture glossary write rejected'); END`);
  const savedGlossary = () => JSON.parse(db.prepare('SELECT body FROM projects WHERE id=?').get(projectId).body).nameGlossary;
  const read = async (index, service = f.service) => (await service.listText({ projectId, unitId: rows[index].id })).units[0];
  const input = (index, translation, action = 'save') => ({ projectId, unitId: rows[index].id, expectedRevision: rows[index].revision, translation, action });
  const save = async (index, translation, { action, linked = [], service = f.service } = {}) => {
    rows[index] = await service.saveText(input(index, translation, action));
    for (const other of linked) rows[other] = await read(other, service);
    expected = scanTerminology(rows, expected, language);
    assert.deepEqual(savedGlossary(), expected);
    return expected.entries;
  };

  await save(4, '预热文字。');
  trace.clear();
  let entries = await save(1, '新星', { action: 'confirm', linked: [2] });
  assert.equal(rows[2].translation, '新星');
  assert.deepEqual(entries.find(entry => entry.scope.identity === 'actor:2').lockSource, { kind: 'unit', unitIds: [rows[1].id] });
  const firstActor = entries.find(entry => entry.scope.identity === 'actor:1');
  assert.deepEqual(firstActor.votes.map(vote => vote.count), [0, 0]);
  assert.equal(firstActor.needsReview, true);
  assert.equal(firstActor.translation, '诺娃');
  assert.deepEqual(firstActor.lockSource, { kind: 'unit', unitIds: [rows[0].id] });
  entries = await save(1, '娜薇', { linked: [2] });
  assert.equal(entries.find(entry => entry.scope.identity === 'actor:2').translation, '娜薇');
  assert.equal(entries.find(entry => entry.scope.identity === 'actor:2').locked, undefined);
  entries = await save(3, '照明已经打开。');
  assert.equal(entries.some(entry => entry.source === 'Lantern'), false);
  assert.equal(trace.count(/^all:SELECT body FROM units WHERE project_id=\? ORDER BY position$/), 0);
  assert.equal(trace.count(/all:SELECT body FROM units WHERE project_id=\? AND json_extract\(body,'\$\.context\.syncGroup'\)=json_extract\(\?/), 2);
  assert.match(db.prepare(`EXPLAIN QUERY PLAN SELECT body FROM units WHERE project_id=? AND json_extract(body,'$.context.syncGroup')=json_extract(?,'$') ORDER BY position`)
    .get(projectId, JSON.stringify(syncGroup)).detail, /SEARCH units USING INDEX units_project_sync_group/);

  await assert.rejects(f.service.saveText(input(1, '拒绝译名')), /fixture glossary write rejected/);
  assert.deepEqual(await read(1), rows[1]);
  assert.deepEqual(await read(2), rows[2]);
  assert.deepEqual(savedGlossary(), expected);
  await save(5, '回滚后文字。');
  rows[6] = name(6, 3, '外部定稿', 'proofread', {}, { confirmation: { source: 'human' } });
  db.prepare('UPDATE units SET body=? WHERE project_id=? AND id=?').run(JSON.stringify(rows[6]), projectId, rows[6].id);
  entries = await save(7, '外部修改后文字。');
  assert.equal(entries.find(entry => entry.scope.identity === 'actor:3').translation, '外部定稿');
  await f.service.close();
  const reopened = await createService({ dataDir: f.dataDir, worker: async () => ({ engines: [] }), scriptTools: null, imageTools: null });
  try {
    assert.deepEqual(await read(6, reopened), rows[6]);
    await save(8, '重开后文字。', { service: reopened });
  } finally { await reopened.close(); }
});

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('run scopes build membership once and preserve empty, absent and sparse scope semantics', () => {
  const ids = Array.from({ length: 131609 }, (_, index) => `unit:${index}`);
  let iterations = 0;
  const iterate = ids[Symbol.iterator].bind(ids);
  ids[Symbol.iterator] = function () { iterations++; return iterate(); };
  ids.includes = () => { throw new Error('Linear membership must not be used'); };
  const inScope = createRunScope(ids);
  assert.equal(iterations, 1);
  for (let index = 0; index < ids.length; index++) assert.equal(inScope({ id: `unit:${index}` }), true);
  assert.equal(iterations, 1);
  assert.equal(inScope({ id: 'missing' }), false);
  assert.equal(createRunScope()({ id: 'any' }), true);
  assert.equal(createRunScope([])({ id: 'any' }), false);
  assert.deepEqual([unit(0), unit(1), unit(2)].filter(createRunScope(['unit:2', 'unit:0'])).map(row => row.id), ['unit:0', 'unit:2']);
});

test('compact summaries and host context retain full history on disk without loading it', async t => {
  const trace = traceReads(t);
  const manifest = { files: Array.from({ length: 100 }, (_, index) => ({ path: `resource:${index}`, sha256: `hash:${index}` })) };
  const f = await fixture(t, { count: 16, seed: store => {
    seedHistory(store, 1024);
    store.put('builds', { id: 'build:0', path: 'neutral-output', checks: [], outputManifest: manifest,
      assistance: { supported: true, modes: ['live'] } }, 'neutral-project');
  } });
  trace.clear();
  const compact = await f.service.getProject({ projectId: 'neutral-project', summaryOnly: true });
  assert.equal(compact.taskTotal, 1024);
  assert.deepEqual(compact.tasks.map(task => task.id), Array.from({ length: 8 }, (_, offset) => `history:${1016 + offset}`));
  assert.equal(Object.hasOwn(compact.builds[0], 'outputManifest'), false);
  assert.equal(trace.count(/SELECT body FROM tasks WHERE project_id=\? ORDER BY rowid/), 0);
  trace.clear();
  const context = await f.service.getProjectContext({ projectId: 'neutral-project' });
  assert.equal(context.builds[0].id, 'build:0');
  assert.equal(Object.hasOwn(context, 'tasks'), false);
  assert.equal(Object.hasOwn(context, 'coverage'), false);
  assert.equal(trace.count(/FROM tasks/), 0);
  await assert.rejects(f.service.getProjectContext({ projectId: 'missing' }), /重新选择项目/);
  const full = await f.service.getProject({ projectId: 'neutral-project' });
  assert.equal(full.tasks.length, 1024);
  assert.deepEqual(full.builds[0].outputManifest, manifest);
  const inspect = createStore(f.dataDir);
  try {
    assert.equal(inspect.one('tasks', 'history:0').candidateRecords[0].translation, 'Retained neutral candidate.');
    assert.deepEqual(inspect.one('builds', 'build:0').outputManifest, manifest);
  } finally { inspect.close(); }
});

test('progress snapshot lifetime follows project deletion and service close', async t => {
  const projectId = 'neutral-project', otherId = 'other-project';
  const reads = traceReads(t);
  const { service } = await fixture(t, { seedProjects(store) {
    const project = store.one('projects', projectId);
    const workspaceDir = path.join(path.dirname(project.workspaceDir), 'other-workspace');
    store.put('projects', { ...project, id: otherId, workspaceDir, workbenchDir: workspaceDir });
    store.transaction(otherId, () => {
      for (let index = 0; index < 1500; index++) store.putUnit(otherId, unit(index, index === 0 ? 'translated' : 'pending'), index);
    });
  } });

  // Observe the instance's private cache during warm-up without exposing a service API.
  let snapshots;
  const set = Map.prototype.set;
  const observer = t.mock.method(Map.prototype, 'set', function (id, value) {
    if (id === projectId && Array.isArray(value?.units) && value.positions instanceof Map) snapshots = this;
    return set.call(this, id, value);
  });
  const detail = id => service.getProject({ projectId: id, summaryOnly: true });
  try {
    assert.equal((await detail(projectId)).progress.total, 1500);
    assert.equal((await detail(otherId)).progress.total, 1500);
  } finally { observer.mock.restore(); }

  assert.ok(snapshots);
  const sizes = id => [snapshots.get(id)?.units.length ?? 0, snapshots.get(id)?.positions.size ?? 0];
  assert.deepEqual(sizes(projectId), [1500, 1500]);
  assert.deepEqual(sizes(otherId), [1500, 1500]);

  await t.test('deletion releases 1500 statuses and positions and keeps the other project hot', async subtest => {
    const otherSnapshot = snapshots.get(otherId);
    assert.equal((await service.deleteProject({ projectId })).deleted, true);
    assert.deepEqual(sizes(projectId), [0, 0]);
    assert.equal(snapshots.has(projectId), false);
    reads.clear();
    assert.equal((await detail(otherId)).progress.done, 1);
    assert.equal(snapshots.get(otherId), otherSnapshot);
    const coldReads = reads.count(/^all:SELECT id,CASE WHEN [\s\S]* AS status FROM units WHERE project_id=\? ORDER BY position$/);
    assert.equal(coldReads, 0);
    subtest.diagnostic(`Deleted project statuses/positions: ${sizes(projectId).join('/')}; active project full progress reads: ${coldReads}`);
  });

  await t.test('close releases all remaining progress snapshots', async subtest => {
    assert.deepEqual(sizes(otherId), [1500, 1500]);
    await service.close();
    assert.equal(snapshots.size, 0);
    assert.deepEqual(sizes(otherId), [0, 0]);
    subtest.diagnostic(`Closed service snapshots: ${snapshots.size}; statuses/positions: ${sizes(otherId).join('/')}`);
  });
});

for (const mode of ['translation', 'proofreading']) test(`${mode} fills transport concurrency across singleton scenes and resumes without duplicate tasks`, async t => {
  const trace = traceReads(t), inputs = [];
  const f = await fixture(t, { count: 640,
    unit: index => {
      const row = unit(index, mode === 'proofreading' && index < 320 ? 'translated' : 'pending');
      return { ...row, context: { ...row.context, scene: index } };
    },
    seed: store => seedHistory(store, 2048),
    provider: async ({ signal, wire }) => {
      inputs.push(wire.payload.units.map(row => row.id));
      return new Promise((_resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    },
  });
  const settings = defaultSettings();
  settings.connection.model = 'neutral-fixture'; settings.concurrency = 3; settings.proofreading = false;
  settings.connection.contextWindow = 32768; settings.connection.maxOutputTokens = 1360;
  await f.service.saveSettings(settings);
  await f.service.startProject({ projectId: 'neutral-project', mode });
  trace.clear();
  await waitUntil(() => inputs.length === 3, 'Three transport requests must be in flight together');
  assert.equal(trace.count(/SELECT body FROM tasks WHERE project_id=\? ORDER BY rowid/), 0);
  const inspect = createStore(f.dataDir);
  let originalIds;
  try {
    const tasks = inspect.tasks('neutral-project', { statuses: ['queued', 'running'] });
    const running = tasks.filter(task => task.status === 'running');
    assert.equal(running.length, 3);
    assert.ok(tasks.every(task => task.role === mode));
    assert.ok(inputs.every(ids => ids.length > 1), 'Independent scenes must share transport requests');
    assert.deepEqual(inputs.map(ids => JSON.stringify(ids)).sort(), running.map(task => JSON.stringify(task.unitIds)).sort());
    const ids = tasks.flatMap(task => task.unitIds);
    assert.equal(new Set(ids).size, ids.length);
    if (mode === 'proofreading') assert.ok(ids.every(id => Number(id.split(':')[1]) < 320));
    originalIds = tasks.map(task => task.id);
    await f.service.cancelProject({ projectId: 'neutral-project' });
    assert.equal(inspect.tasks('neutral-project', { statuses: ['queued', 'running'] }).length, 0);
    await f.service.startProject({ projectId: 'neutral-project', mode });
    await waitUntil(() => inputs.length === 6, 'Resumed batches must fill concurrency');
    const resumed = inspect.tasks('neutral-project', { statuses: ['queued', 'running'] });
    assert.deepEqual(resumed.map(task => task.id), originalIds);
    assert.equal(inspect.tasks('neutral-project').length, 2048 + originalIds.length);
    assert.deepEqual(inputs.slice(3).map(ids => JSON.stringify(ids)).sort(), inputs.slice(0, 3).map(ids => JSON.stringify(ids)).sort(),
      'The same independent batches resume exactly once; asynchronous artifact writes may reorder their sends');
  } finally { await f.service.cancelProject({ projectId: 'neutral-project' }); inspect.close(); }
});

test('repeated desktop summaries reuse project and count snapshots without full text reads', async t => {
  const trace = traceReads(t), f = await fixture(t);
  const complete = await f.service.getProject({ projectId: 'neutral-project' });
  assert.equal(complete.coverage.unknownClusters.length, 1500);
  const compact = await f.service.getProject({ projectId: 'neutral-project', summaryOnly: true });
  assert.equal(Object.hasOwn(compact.coverage, 'unknownClusters'), false);
  assert.equal(Object.hasOwn(compact.coverage, 'resources'), false);
  assert.deepEqual(compact.coverage.summary, complete.coverage.summary);
  trace.clear();
  for (let index = 0; index < 40; index++) {
    const snapshot = await f.service.snapshot();
    const detail = await f.service.getProject({ projectId: 'neutral-project', summaryOnly: true });
    assert.equal(snapshot.projects[0].total, 1500);
    assert.equal(detail.pending, 1500);
    assert.equal(detail.canContinueAvailableText, true);
  }
  assert.equal(trace.count(/SUM\(CASE/), 0);
  assert.equal(trace.count(/SELECT (?:p\.)?body.* FROM projects.* WHERE (?:p\.)?id=/), 0);
  assert.equal(trace.count(/SELECT (?:p\.)?body.* FROM projects.* ORDER BY/), 0);
  assert.equal(trace.count(/SELECT body FROM units WHERE project_id=\? ORDER BY position/), 0);
  assert.equal(f.modelCalls(), 0);
});

test('cached service views reflect accepted edits, external commits, rollback and cancellation', async t => {
  const trace = traceReads(t), f = await fixture(t);
  const before = await f.service.getProject({ projectId: 'neutral-project', summaryOnly: true });
  const accepted = await f.service.saveText({ projectId: 'neutral-project', unitId: 'unit:0', translation: 'Translated neutral line.', expectedRevision: 0, action: 'confirm' });
  assert.equal(accepted.revision, 1);
  assert.equal((await f.service.snapshot()).projects[0].proofread, 1);
  const edited = (await f.service.snapshot()).projects[0];
  assert.notEqual(edited.textVersion, before.textVersion);
  const external = createStore(f.dataDir);
  try {
    external.transaction('neutral-project', () => {
      external.putUnit('neutral-project', unit(1, 'proofread'), 1);
      const project = external.one('projects', 'neutral-project');
      external.put('projects', { ...project, name: 'Updated neutral project' });
    });
    const updated = await f.service.getProject({ projectId: 'neutral-project', summaryOnly: true });
    assert.equal(updated.name, 'Updated neutral project');
    assert.equal(updated.proofread, 2);
    assert.notEqual(updated.textVersion, edited.textVersion);
    assert.throws(() => external.transaction('neutral-project', () => {
      external.putUnit('neutral-project', unit(2, 'proofread'), 2);
      external.put('projects', { ...external.one('projects', 'neutral-project'), name: 'Rolled-back name' });
      throw new Error('rollback fixture');
    }), /rollback fixture/);
    const retained = await f.service.snapshot();
    assert.equal(retained.projects[0].name, 'Updated neutral project');
    assert.equal(retained.projects[0].proofread, 2);
    assert.equal(retained.projects[0].textVersion, updated.textVersion);
  } finally { external.close(); }
  trace.clear();
  const beforeCancel = (await f.service.snapshot()).projects[0].textVersion;
  const cancelled = await f.service.cancelProject({ projectId: 'neutral-project' });
  assert.equal(cancelled.status, 'paused');
  assert.equal(cancelled.proofread, 2);
  assert.equal(cancelled.textVersion, beforeCancel);
  assert.equal((await f.service.snapshot()).projects[0].proofread, 2);
  assert.equal(trace.count(/SELECT body FROM units WHERE project_id=\? ORDER BY position/), 0);
  assert.equal((await f.service.listText({ projectId: 'neutral-project' })).units[0].translation, 'Translated neutral line.');
  assert.equal(f.modelCalls(), 0);
});

test('accepted text batches refresh only changed rows and cancellation preserves committed results', async t => {
  const trace = traceReads(t), accepted = new Map();
  let requests = 0, startedThird;
  const third = new Promise(resolve => { startedThird = resolve; });
  const f = await fixture(t, { provider: async ({ signal, wire }) => {
    requests++;
    if (requests === 1) trace.clear();
    if (requests === 3) {
      startedThird();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    const records = wire.payload.units.map(row => ({ id: row.id, translation: `Translated neutral ${row.id}.`, notes: '' }));
    for (const record of records) {
      assert.ok(!accepted.has(record.id), 'An accepted row must not be requested twice');
      accepted.set(record.id, record.translation);
    }
    return { records };
  } });
  const settings = defaultSettings(); settings.connection.model = 'neutral-fixture'; settings.concurrency = 1; settings.proofreading = false;
  settings.connection.contextWindow = 32768; settings.connection.maxOutputTokens = 1360;
  await f.service.saveSettings(settings);
  await f.service.startProject({ projectId: 'neutral-project', mode: 'translation' });
  await Promise.race([third, new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error('Third neutral batch was not dispatched')), 8000); timer.unref(); })]);
  assert.equal(trace.count(/SELECT body FROM units WHERE project_id=\? ORDER BY position/), 0);
  const stopped = await f.service.cancelProject({ projectId: 'neutral-project' });
  assert.equal(requests, 3);
  assert.ok(accepted.size > 0 && accepted.size < stopped.total);
  assert.equal(stopped.translated, accepted.size);
  assert.equal(stopped.pending, stopped.total - accepted.size);
  const inspect = createStore(f.dataDir);
  try {
    const rows = inspect.units('neutral-project');
    assert.equal(rows.length, 1500);
    assert.deepEqual(new Set(rows.filter(row => row.status === 'translated').map(row => row.id)), new Set(accepted.keys()));
    assert.ok(rows.every(row => accepted.has(row.id) ? row.translation === accepted.get(row.id)
      : row.status === 'pending' && row.translation === row.source));
  } finally { inspect.close(); }
});

test('six ordinary text agents preserve name choices and disjoint commits on resume without terminology jobs', async t => {
  let release, finish, active = 0, peak = 0;
  const gate = new Promise(resolve => { release = resolve; }), resumedGate = new Promise(resolve => { finish = resolve; });
  const requests = [];
  const f = await fixture(t, { count: 192,
    unit: index => ({ ...unit(index), source: `Person${index}`, translation: `Person${index}`,
      sourceHash: sha256(`Person${index}`), kind: 'character_name' }),
    provider: async ({ signal, wire }) => {
      const input = wire.payload;
      assert.equal(input.task, 'translation');
      requests.push(input.units.map(row => row.id));
      assert.ok(input.units.every(row => row.kind === 'character_name' && row.context.file === 'data/Scene001.json'));
      const request = requests.length;
      active++; peak = Math.max(peak, active);
      try {
        if (request <= 6) await gate;
        else if (request <= 12) await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          if (signal.aborted) reject(signal.reason);
        });
        else await resumedGate;
        return { records: input.units.map(row => ({ id: row.id, translation: `姓名${row.source.slice(6)}`, notes: '',
          termChoices: [{ source: row.source, translation: `姓名${row.source.slice(6)}` }] })) };
      } finally { active--; }
    },
  });
  t.after(release);
  const settings = defaultSettings(); settings.connection.model = 'neutral-fixture'; settings.concurrency = 6; settings.proofreading = false;
  settings.connection.contextWindow = 32768; settings.connection.maxOutputTokens = 400;
  await f.service.saveSettings(settings);
  await f.service.startProject({ projectId: 'neutral-project', mode: 'translation' });
  await waitUntil(() => requests.length === 6, 'Six normal text batches must overlap');
  assert.equal(active, 6);
  const committed = new Set(requests.flat());
  assert.equal(committed.size, requests.flat().length);
  const inspect = createStore(f.dataDir);
  try {
    release();
    await waitUntil(() => requests.length === 12, 'All six agents must move on to still-pending names');
    const interrupted = requests.slice(6);
    await f.service.cancelProject({ projectId: 'neutral-project' });
    const retained = inspect.units('neutral-project').filter(row => row.status === 'translated');
    assert.deepEqual(new Set(retained.map(row => row.id)), committed);
    assert.ok(retained.every(row => row.translation === `姓名${row.source.slice(6)}` && row.revision === 1
      && row.termChoices[0].source === row.source && row.termChoices[0].translation === row.translation));
    const previousTasks = inspect.tasks('neutral-project');
    await f.service.startProject({ projectId: 'neutral-project', mode: 'translation' });
    await waitUntil(() => requests.length === 18, 'Resume must refill all six slots with pending names');
    const resumed = requests.slice(12);
    assert.deepEqual(resumed.map(ids => JSON.stringify(ids)).sort(), interrupted.map(ids => JSON.stringify(ids)).sort());
    assert.equal(new Set(resumed.flat()).size, resumed.flat().length);
    assert.ok(resumed.flat().every(id => !committed.has(id)));
    const tasks = inspect.tasks('neutral-project');
    const previousSteps = Map.groupBy(previousTasks, task => task.logicalStepId);
    const resumedSteps = Map.groupBy(tasks, task => task.logicalStepId);
    for (const [stepId, previousChain] of previousSteps) {
      assert.ok(stepId, 'Resumable text tasks must have a logical step ID');
      const before = previousChain.flatMap(task => task.unitIds);
      const after = (resumedSteps.get(stepId) ?? []).flatMap(task => task.unitIds);
      const members = new Set(after);
      assert.deepEqual(members, new Set(before), `Logical step ${stepId} must conserve its members on resume`);
      assert.equal(members.size, after.length, `Logical step ${stepId} must assign each member to one task`);
    }
    const assigned = tasks.filter(task => ['running', 'queued'].includes(task.status)).flatMap(task => task.unitIds);
    assert.equal(new Set(assigned).size, assigned.length, 'Two live tasks must not own the same name');
    assert.ok(tasks.every(task => task.role === 'translation' && !['glossary', 'glossary-repair'].includes(task.kind)));
    finish();
    await waitUntil(() => inspect.counts('neutral-project').translated === 192, 'All remaining names must finish');
    const answered = [...requests.slice(0, 6), ...requests.slice(12)].flat();
    assert.equal(answered.length, 192);
    const finalRows = inspect.units('neutral-project');
    assert.deepEqual(new Set(answered), new Set(finalRows.map(row => row.id)));
    assert.ok(finalRows.every(row => row.revision === 1 && row.translation === `姓名${row.source.slice(6)}`
      && row.termChoices[0].source === row.source && row.termChoices[0].translation === row.translation));
    assert.equal(peak, 6);
  } finally { finish(); await f.service.cancelProject({ projectId: 'neutral-project' }); inspect.close(); }
});
