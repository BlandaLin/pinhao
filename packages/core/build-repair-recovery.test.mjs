import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { createAcceptanceLedger } from './accepted-batches.mjs';
import { createAdaptationBudget } from './adaptation-budget.mjs';
import { PROMPT_VERSION } from './provider.mjs';
import { sha256 } from '../exchange/index.mjs';

const parent = path.resolve('local/build-repair-recovery-tests');
const hash = value => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().filter(key => item[key] !== undefined).map(key => [key, item[key]])) : item)).digest('hex');

async function fixture(t, mode, committed = true) {
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'case-'));
  const gameDir = path.join(root, 'game'), workspaceDir = path.join(root, 'project'), dataDir = path.join(root, 'profile');
  const old = path.join(workspaceDir, 'old'), writer = path.join(workspaceDir, 'writer');
  let service, db, calls = 0, roundtrips = 0;
  t.after(async () => { await service?.close(); db?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  for (const directory of [gameDir, old, writer]) await mkdir(directory, { recursive: true });
  const original = JSON.stringify({ text: 'An original complete scene.' });
  await writeFile(path.join(gameDir, 'scene.json'), original);
  const locator = { file: 'scene.json', pointer: '/text' };
  const unit = { id: 'u-a', legacyId: 'a', kind: 'message', source: 'An original complete scene.',
    sourceHash: sha256('An original complete scene.'), translation: 'Accepted human text', notes: 'Human note', revision: 7,
    status: 'translated', tokens: [], context: { file: 'scene.json', adaptationLocator: locator, controlFingerprint: sha256({}) } };
  const raw = { id: 'a', source: unit.source, tokens: [], controls: {}, locator };
  const binding = { recipeId: 'recipe', candidateId: 'candidate', units: [{ id: 'a' }] };
  for (const directory of [old, writer]) await writeFile(path.join(directory, 'pinhao-adapter-binding.json'), JSON.stringify(binding));
  const connection = { baseUrl: 'http://127.0.0.1:1/v1', model: 'captured-model' }, sourceFingerprint = sha256('source');
  const request = { id: 'r', kind: 'build-repair', accountingVersion: 1, nativeRevision: 'pinhao-native-pipeline-2',
    jobs: [{ id: 'build-repair-r', kind: 'build-repair', files: null, ownerId: 'owner', assignmentRevision: 7 }], integratedUnitIds: ['u-a'],
    failure: { code: 'NATIVE_BUILD_FAILED', repairBundle: { phase: 'build', error: 'Synthetic writer failure', sourceFingerprint } } };
  if (mode === 'other-job') request.jobs.push({ id: 'unfinished', files: ['other.json'] });
  const fingerprint = adaptation => sha256({ role: 'technical', kind: 'adaptation', adaptation, prompt: PROMPT_VERSION,
    source: sourceFingerprint, targetLanguage: 'zh-Hans', endpoint: connection.baseUrl, model: connection.model, dependencyHash: undefined, units: [] });
  db = createStore(dataDir);
  db.put('settings', { id: 'global', ...defaultSettings(), proofreading: false, processImages: false, concurrency: 1,
    connection: { ...connection, model: 'later-settings-model' } });
  db.put('projects', { id: 'p', name: 'Synthetic repair', gameDir, workspaceDir, workbenchDir: old, prepared: true, engine: 'Neutral',
    resourceRoot: '.', sourceFingerprint, status: 'paused', targetLanguage: 'zh-Hans', inventory: { unitCount: 1 },
    publication: { generation: 3, workbenchDir: old }, adaptationRequest: request, adaptationProgress: { status: 'integration-pending' },
    buildRepair: { attempts: 1, error: 'Synthetic writer failure' }, runConfig: { mode: 'translation', targetLanguage: 'zh-Hans',
      proofreading: false, processImages: false, connections: { translation: connection, technical: connection, proofreading: connection } } });
  db.putUnit('p', unit, 0); db.addRevision('p', unit);
  for (const [id, requestId] of [['old-task', 'old-request'], ['current-task', mode === 'wrong-task' ? 'different' : 'r']])
    db.putTask('p', { id, projectId: 'p', role: 'technical', kind: 'adaptation', status: 'paused', attempts: 1,
      fingerprint: fingerprint(requestId), input: [], unitIds: [], connection, promptVersion: PROMPT_VERSION, targetLanguage: 'zh-Hans' });
  const owner = createAdaptationBudget({ readProject: id => db.one('projects', id), patchProject: (id, patch) => db.patchProject(id, patch),
    transaction: (id, action) => db.transaction(id, action) }).forRequest('p', 'r', { historyCoverage: 'complete', enforceLimits: false });
  owner.openWindow({ windowId: 'current-task:1' });
  const extraction = { workspaceDir: writer, units: [raw], binding };
  const directory = path.join(workspaceDir, 'technical/r/accepted-receipts');
  await mkdir(directory, { recursive: true });
  const payload = { schemaVersion: 1, projectId: 'p', adaptationRequestId: 'r', originOwnerId: 'owner', assignmentRevision: 7,
    windowId: 'current-task:1', recipeId: 'recipe', candidateId: 'candidate', extractionHash: hash(extraction), workspaceDir: writer };
  if (mode === 'revision') payload.assignmentRevision = 8;
  if (mode === 'owner') payload.originOwnerId = 'other-owner';
  if (mode === 'window') payload.windowId = 'old-task:1';
  const record = { id: hash(payload), payload, payloadHash: hash(payload) };
  await writeFile(path.join(directory, `${payload.extractionHash}.extraction.json`), JSON.stringify(extraction));
  await writeFile(path.join(directory, `${record.id}.receipt.json`), JSON.stringify(record));
  if (committed) {
    const ledger = createAcceptanceLedger({ store: db, projectId: 'p', adaptationRequestId: 'r' });
    ledger.enqueue(record);
    ledger.commit(record.id, () => {
      db.patchProject('p', { workbenchDir: mode === 'writer' ? old : writer,
        publication: { generation: mode === 'generation' ? 5 : 4, workbenchDir: mode === 'writer' ? old : writer } });
      return { addedUnits: mode === 'partial' ? 1 : 0, registryChanged: true, generation: 4 };
    });
    if (mode === 'stale') db.put('acceptance_receipts', { ...db.one('acceptance_receipts', record.id), status: mode }, 'p');
    if (mode === 'pending') db.put('acceptance_receipts', { id: 'pending-other', payload: { ...payload }, status: 'pending' }, 'p');
  }
  db.close(); db = undefined;
  const coverage = { needsAdaptation: mode === 'coverage', completeness: mode === 'coverage' ? 'review-required' : 'complete',
    resources: [], summary: { unresolvedCandidates: mode === 'coverage' ? 1 : 0 }, triggers: mode === 'coverage' ? ['gap'] : [] };
  service = await createService({ dataDir, worker: async command => { if (command === 'catalog') return {}; throw Error(`Forbidden ${command}`); },
    scriptTools: null, imageTools: null, coverageScanner: async () => coverage,
    adapterLab: { describeVerificationCapabilities: async () => ({}), assertAcceptedFresh: async () => {
      if (mode === 'freshness' || mode === 'stale') throw Object.assign(Error('Synthetic stale proof'), { code: 'ADAPTER_ACCEPTED_STALE' });
    }, dispatch: async command => {
      assert.equal(command, 'roundtrip'); roundtrips++;
      if (mode === 'race') {
        const store = createStore(dataDir);
        try { store.patchProject('p', { publication: { generation: 5, workbenchDir: writer } }); } finally { store.close(); }
      }
      if (mode === 'binding-race') await writeFile(path.join(writer, 'pinhao-adapter-binding.json'), JSON.stringify({ ...binding, candidateId: 'other' }));
      return { valid: mode !== 'roundtrip' };
    } },
    adaptationProvider: async () => { calls++; return { status: 'verified', extractions: [extraction], coverage }; },
    provider: async () => { throw Error('Text provider must not run'); } });
  const snapshot = () => { const store = createStore(dataDir); try {
    return { project: store.one('projects', 'p'), tasks: store.tasks('p'), units: store.units('p'), receipt: store.one('acceptance_receipts', record.id) };
  } finally { store.close(); } };
  return { snapshot, unit, original, gameDir, writer, service, calls: () => calls, roundtrips: () => roundtrips };
}

for (const committed of [false, true]) test(`W05: recovery completes repair without another provider (${committed ? 'published' : 'accepted'})`, async t => {
  const f = await fixture(t, 'valid', committed), state = f.snapshot();
  assert.equal(state.project.adaptationRequest, undefined);
  assert.equal(state.tasks.find(task => task.id === 'current-task').status, 'succeeded');
  assert.equal(state.tasks.find(task => task.id === 'old-task').status, 'paused');
  assert.equal(state.project.adaptationAccounting.r.closedReason, 'verified-and-integrated');
  assert.equal(state.project.publication.generation, 4);
  assert.equal(state.receipt.attempts, 1); assert.equal(state.receipt.status, 'integrated');
  assert.deepEqual(state.units, [f.unit]); assert.ok(f.roundtrips() > 0); assert.equal(f.calls(), 0);
  assert.equal(await readFile(path.join(f.gameDir, 'scene.json'), 'utf8'), f.original);
});

for (const mode of ['revision', 'owner', 'window', 'generation', 'writer', 'partial', 'pending', 'stale', 'coverage', 'other-job', 'wrong-task', 'roundtrip', 'freshness', 'race', 'binding-race'])
  test(`W05: recovery cannot clear unproven repair (${mode})`, async t => {
    const f = await fixture(t, mode), state = f.snapshot();
    assert.equal(state.project.adaptationRequest.id, 'r');
    assert.notEqual(state.tasks.find(task => task.id === 'old-task').status, 'succeeded');
    assert.notEqual(state.tasks.find(task => task.id === 'current-task').status, 'succeeded');
    assert.equal(state.project.adaptationAccounting.r.closedAt, undefined);
    assert.deepEqual(state.units, [f.unit]); assert.equal(f.calls(), 0);
  });
