import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile, readFile, cp, unlink, rm } from 'node:fs/promises';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';

async function fixture(t, interrupted, { script = false, native = true, change, onRoundtrip } = {}) {
  const parent = path.resolve('local');
  const root = await mkdtemp(path.join(parent, 'reprepare-human-'));
  const dataDir = path.join(root, 'data'), gameDir = path.join(root, 'original');
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), 'Synthetic original; never launched.');
  const raw = ['confirmed', 'pending'].map(id => ({ id, source: `Complete neutral sentence ${id}. {{P1}}`,
    tokens: ['{{P1}}'], kind: 'message', context: { file: 'Map001.json', event: 1, page: 1 } }));
  if (script) for (const unit of raw) {
    unit.kind = 'script_display'; unit.locator = { file: 'plugin.js', byteStart: 10, byteEnd: 55 };
    unit.context = { file: 'plugin.js', line: 1, location: 'Old reading snippet.' };
  }
  let collision, providerCalls = 0, adaptationCalls = 0, technicalCalls = 0, recovering = false, extractions = 0;
  const manifest = { units: Object.fromEntries(raw.map((unit, index) => [unit.id,
    { file: 'data/Map001.json', targets: [['events', index + 1, 'name']], controls: { '{{P1}}': '\\V[1]' } }])) };
  const service = await createService({ dataDir, scriptTools: null, imageTools: null,
    coverageScanner: async () => ({ summary: {}, needsAdaptation: false, triggers: [] }),
    technicalProvider: async () => { technicalCalls++; return { decision: 'native', summary: 'Synthetic only', selectedCandidateIds: [] }; },
    adaptationProvider: async () => { adaptationCalls++; throw new Error('Unexpected adaptation invocation'); },
    provider: async ({ role, wire }) => {
      assert.equal(role, 'translation'); providerCalls++;
      return { records: wire.payload.units.map(unit => ({ id: unit.id,
        translation: 'Synthetic translated sentence {{P1}}', notes: 'MODEL_NONEMPTY_NOTE' })) };
    },
    worker: async (command, args) => {
      if (command === 'catalog') return { engines: [], nativeRevision: recovering && change ? 'synthetic-v2' : 'synthetic-v1' };
      if (command === 'probe') return { engine: 'MV' };
      if (command === 'extract') {
        extractions++;
        if (recovering) change?.(raw, manifest);
        await mkdir(args.workspaceDir, { recursive: true });
        if (native && !script) await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify(manifest));
        if (interrupted && extractions === 1) {
          collision = path.join(path.dirname(args.workspaceDir), 'context');
          await writeFile(collision, 'Interrupt after text commit, before reading-material creation.');
        }
        return { units: raw, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(raw) };
      }
      if (['roundtrip', 'validate'].includes(command)) {
        if (command === 'roundtrip' && recovering) await onRoundtrip?.({ dataDir, projectId: args.projectId });
        return { ok: true };
      }
      if (command === 'zip') { await cp(args.sourceDir, args.filePath, { recursive: true }); return { path: args.filePath }; }
      if (command === 'unzip') { await cp(args.filePath, args.outputDir, { recursive: true }); return { outputDir: args.outputDir }; }
      if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); return { buildDir: args.outputDir }; }
      throw new Error(`Unexpected worker command: ${command}`);
    } });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('reprepare-human-'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await service.saveSettings({ ...defaultSettings(), proofreading: false,
    connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'FAKE_PROVIDER_NO_NETWORK' } });
  const project = await service.createProject({ gameDir }), projectId = project.id;
  const inspect = () => {
    const store = createStore(dataDir);
    try { return { project: store.one('projects', projectId), units: store.units(projectId),
      counts: store.counts(projectId), issues: store.all('issues', projectId), tasks: store.tasks(projectId) }; }
    finally { store.close(); }
  };
  const initial = inspect();
  assert.equal(initial.units.length, 2);
  assert.equal(initial.project.prepared, !interrupted);
  if (interrupted) assert.match(initial.project.lastError, /EEXIST|exist/i);
  const save = (unit, patch) => service.saveText({ projectId, unitId: unit.id,
    expectedRevision: unit.revision, translation: unit.translation, ...patch });
  let [a, b] = initial.units;
  a = await save(a, { translation: 'Human accepted translation {{P1}}', action: 'confirm' });
  const packageDir = path.join(root, 'returned');
  await service.exportPackage({ projectId, filePath: packageDir, taskStage: 'translation' });
  const editablePath = path.join(packageDir, 'editable', 'units.json');
  const records = JSON.parse(await readFile(editablePath, 'utf8'));
  for (const row of records) {
    row.intent = row.id === a.id ? 'pending' : 'keep';
    if (row.id === a.id) row.notes = 'EXTERNAL_UNRESOLVED_QUESTION';
  }
  await writeFile(editablePath, JSON.stringify(records));
  await service.importPackage({ projectId, filePath: packageDir });
  a = await save(inspect().units[0], { notes: 'HUMAN_CONFIRMED_UNIT_NOTE' });
  b = await save(b, { notes: 'HUMAN_PENDING_UNIT_NOTE' });
  assert.equal(a.review.status, 'needs_evidence');
  assert.equal(a.confirmation.source, 'human');
  assert.equal(a.notesOrigin, 'human'); assert.equal(b.notesOrigin, 'human');
  return { service, projectId, inspect, root, dataDir,
    providerCalls: () => providerCalls,
    modelCalls: () => ({ translation: providerCalls, adaptation: adaptationCalls, technical: technicalCalls }),
    async recover() {
      assert.ok(interrupted); recovering = true;
      await unlink(collision);
      await service.startProject({ projectId, mode: 'translation' });
      assert.equal(providerCalls, 0, 'The recovery continuation must return before model work');
    } };
}

for (const interrupted of [false, true]) test(`${interrupted ? 'recovered' : 'uninterrupted'} preparation preserves human ownership and unresolved evidence`, async t => {
  const f = await fixture(t, interrupted), before = f.inspect();
  assert.equal(before.counts.needsEvidence, 1); assert.equal(before.counts.proofread, 0);
  if (interrupted) await f.recover();
  const recovered = f.inspect();
  assert.equal(recovered.project.prepared, true);
  for (let index = 0; index < before.units.length; index++) {
    for (const key of ['id', 'source', 'sourceHash', 'tokens', 'context', 'translation', 'notes', 'revision', 'status',
      'notesOrigin', 'confirmation', 'review']) assert.deepEqual(recovered.units[index][key], before.units[index][key], key);
  }
  assert.deepEqual(recovered.counts, before.counts);
  assert.deepEqual(recovered.issues.filter(issue => issue.category === 'text-question'), before.issues.filter(issue => issue.category === 'text-question'));
  await f.service.startProject({ projectId: f.projectId, mode: 'translation' });
  const deadline = Date.now() + 10000;
  let after;
  while (Date.now() < deadline) {
    after = f.inspect();
    if (after.units[1].status === 'translated') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(after.units[1].status, 'translated');
  assert.equal(after.units[1].notes, 'HUMAN_PENDING_UNIT_NOTE');
  assert.equal(f.providerCalls(), 1);
  await f.service.pauseProject({ projectId: f.projectId });
});

for (const [name, change, options] of [
  ['native targets', (_rows, manifest) => { manifest.units.confirmed.targets = [['events', 9, 'name']]; }],
  ['lost native targets', (_rows, manifest) => { delete manifest.units.confirmed.targets; }],
  ['native file', (_rows, manifest) => { manifest.units.confirmed.file = 'data/Map002.json'; }],
  ['control binding', (_rows, manifest) => { manifest.units.confirmed.controls['{{P1}}'] = '\\V[2]'; }],
  ['fallback event', rows => { rows[0].context.event = 9; }, { native: false }],
  ['adaptation locator', rows => { rows[0].locator.byteStart = 11; }, { script: true }],
  ['sync group', rows => { rows[0].context.syncGroup = 'new-group'; }],
]) test(`repreparation rejects changed ${name} without changing accepted work`, async t => {
  const f = await fixture(t, true, { ...options, change }), before = f.inspect();
  await assert.rejects(f.recover(), { code: 'PREPARATION_FACTS_CHANGED' });
  assertRejectedState(f, before);
  for (const action of ['continue', 'pauseProject', 'cancelProject']) {
    if (action !== 'continue') await f.service[action]({ projectId: f.projectId });
    await assert.rejects(f.service.startProject({ projectId: f.projectId, mode: 'translation' }), { code: 'PREPARATION_FACTS_CHANGED' });
    assertRejectedState(f, before);
  }
});

function assertRejectedState(f, before, expectedUnits = before.units) {
  const after = f.inspect();
  assert.deepEqual(f.modelCalls(), { translation: 0, adaptation: 0, technical: 0 });
  assert.deepEqual(after.tasks, before.tasks);
  assert.equal(after.project.status, 'paused');
  assert.equal(after.project.prepared, false);
  assert.match(after.project.lastError, /定位或控制保护事实已改变/);
  assert.deepEqual(after.units, expectedUnits);
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(after.issues.filter(issue => issue.category === 'text-question'), before.issues.filter(issue => issue.category === 'text-question'));
  assert.deepEqual(after.project.nativeStage, { ...before.project.nativeStage, status: 'facts-changed' });
  for (const key of ['workbenchDir', 'resourceRoot', 'imageReadRoot', 'scriptBinding', 'inventory',
    'sourceFingerprint', 'technicalSourceRoots', 'coverage', 'reviewDiagnosticsVersion'])
    assert.deepEqual(after.project[key], before.project[key], key);
  for (const key of ['id', 'failure', 'accountingVersion'])
    assert.deepEqual(after.project.adaptationRequest?.[key], before.project.adaptationRequest?.[key], key);
}

test('script reading snippet and display line may change with identical authoritative location', async t => {
  const f = await fixture(t, true, { script: true, change: rows => {
    for (const unit of rows) {
      unit.context.line = 2; unit.context.location = 'Updated reading snippet.';
      unit.locator = Object.fromEntries(Object.entries(unit.locator).reverse());
    }
  } }), before = f.inspect();
  await f.recover();
  const after = f.inspect();
  assert.equal(after.project.prepared, true);
  assert.equal(after.units[0].context.line, 2);
  assert.equal(after.units[0].context.location, 'Updated reading snippet.');
  for (let index = 0; index < before.units.length; index++) {
    for (const key of ['translation', 'notes', 'revision', 'status', 'notesOrigin', 'confirmation', 'review'])
      assert.deepEqual(after.units[index][key], before.units[index][key], key);
  }
  assert.deepEqual(after.counts, before.counts);
});

test('transaction recheck rejects an external protection edit after roundtrip and restores old bindings', async t => {
  let externallyWritten;
  const f = await fixture(t, true, { change: () => {}, onRoundtrip: ({ dataDir, projectId }) => {
    const external = createStore(dataDir);
    try {
      external.transaction(projectId, () => {
        const unit = external.units(projectId)[0], controls = { '{{P1}}': '\\V[9]' };
        const next = { ...unit, revision: unit.revision + 1,
          context: { ...unit.context, controlBindings: controls, controlFingerprint: sha256(controls) } };
        external.putUnit(projectId, next); external.addRevision(projectId, next);
      });
      externallyWritten = external.units(projectId);
    } finally { external.close(); }
  } }), before = f.inspect();
  await assert.rejects(f.recover(), { code: 'PREPARATION_FACTS_CHANGED' });
  assert.ok(externallyWritten);
  assertRejectedState(f, before, externallyWritten);
});

test('nonempty legacy tokens cannot acquire unproven control bindings during recovery', async t => {
  const f = await fixture(t, true, { change: () => {} }), legacy = createStore(f.dataDir);
  try {
    for (const unit of legacy.units(f.projectId)) {
      const { controlFingerprint, controlBindings, protectedControlSyntax, ...context } = unit.context;
      legacy.putUnit(f.projectId, { ...unit, context });
    }
  } finally { legacy.close(); }
  const before = f.inspect();
  await assert.rejects(f.recover(), { code: 'PREPARATION_FACTS_CHANGED' });
  assertRejectedState(f, before);
});
