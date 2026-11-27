import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './store.mjs';
import { createStore as createWorkspaceStore } from './workspace-store.mjs';
import { createService } from './service.mjs';
import { persistAcceptedBatch, discoverAcceptedBatches, readAcceptedBatch, createAcceptanceLedger } from './accepted-batches.mjs';
import { sha256 } from '../exchange/index.mjs';

test('accepted producer receipt survives a lost callback, database reopen and lost ACK without republishing', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-acceptance-'));
  let db;
  t.after(async () => { db?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  const directory = path.join(root, 'receipts');
  const extraction = { workspaceDir: path.join(root, 'writer'), units: [{ id: 'a', source: 'Hello', locator: { file: 'scene.json', pointer: '/text' } }], binding: { recipeId: 'recipe-a' } };
  const record = await persistAcceptedBatch({ directory, projectId: 'project-a', adaptationRequestId: 'request-a', extraction });
  assert.deepEqual(await readAcceptedBatch({ directory, record }), extraction);
  assert.equal((await discoverAcceptedBatches(directory)).length, 1);
  db = createStore(root);
  const connect = () => createAcceptanceLedger({ store: { ...db, transaction: (_project, action) => db.transaction(action) }, projectId: 'project-a', adaptationRequestId: 'request-a' });
  let ledger = connect();
  ledger.enqueue(record);
  assert.equal(ledger.pending().length, 1);
  assert.throws(() => ledger.commit(record.id, () => { db.put('projects', { id: 'project-a', publication: 1 }); throw new Error('disk transaction failed'); }));
  assert.equal(db.one('projects', 'project-a'), undefined);
  assert.equal(ledger.pending().length, 1);
  ledger.commit(record.id, () => { db.put('projects', { id: 'project-a', publication: 1 }); return { generation: 1, addedUnits: 1 }; });
  db.close();
  db = createStore(root); ledger = connect();
  assert.equal(ledger.findExtraction(extraction).id, record.id);
  ledger.enqueue(record);
  const result = ledger.commit(record.id, () => { throw new Error('must not publish twice'); });
  assert.equal(result.reused, true);
  assert.deepEqual(ledger.summary(), { accepted: 1, integrated: 1, pendingIntegration: 0, stale: 0 });
  assert.equal(db.one('projects', 'project-a').publication, 1);
});

test('receipt lookup serializes an extraction once across 100 misses and matches the original digest', () => {
  const extraction = {
    workspaceDir: 'writer',
    units: [{ source: 'Hello', locator: { pointer: '/text', file: 'scene.json' }, id: 'a' }],
    binding: { recipeId: 'recipe-a', omitted: undefined },
  };
  let serializations = 0;
  Object.defineProperty(extraction, 'toJSON', { value() { serializations++; return this; } });
  const legacyBytes = '{"binding":{"recipeId":"recipe-a"},"units":[{"id":"a","locator":{"file":"scene.json","pointer":"/text"},"source":"Hello"}],"workspaceDir":"writer"}';
  const legacyHash = createHash('sha256').update(legacyBytes).digest('hex');
  const receipts = Array.from({ length: 100 }, (_, index) => ({
    payload: { adaptationRequestId: 'request-a', extractionHash: index.toString(16).padStart(64, '0') },
  }));
  const ledger = createAcceptanceLedger({ store: { all: () => receipts }, projectId: 'project-a', adaptationRequestId: 'request-a' });
  assert.equal(ledger.findExtraction(extraction), undefined);
  assert.equal(serializations, 1);

  serializations = 0;
  const legacyReceipt = { payload: { adaptationRequestId: 'request-a', extractionHash: legacyHash }, status: 'integrated' };
  receipts.unshift({ payload: { ...legacyReceipt.payload, adaptationRequestId: 'request-b' } });
  receipts.push(legacyReceipt);
  assert.equal(ledger.findExtraction(extraction), legacyReceipt);
  assert.equal(serializations, 1);

  serializations = 0;
  receipts.length = 1;
  assert.equal(ledger.findExtraction(extraction), undefined);
  assert.equal(serializations, 0);
});

test('stale receipts stay auditable without blocking pending delivery and can be locally revalidated', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-acceptance-stale-'));
  const db = createStore(path.join(root, 'db'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  const record = await persistAcceptedBatch({ directory: path.join(root, 'receipts'), projectId: 'a', adaptationRequestId: 'r', extraction: { units: [] } });
  const ledger = createAcceptanceLedger({ store: { ...db, transaction: (_project, action) => db.transaction(action) }, projectId: 'a', adaptationRequestId: 'r' });
  ledger.enqueue(record);
  ledger.mark(record.id, 'stale', { code: 'ADAPTER_ACCEPTED_STALE', message: 'Consumer changed' });
  assert.equal(ledger.pending().length, 0);
  assert.deepEqual(ledger.summary(), { accepted: 1, integrated: 0, pendingIntegration: 0, stale: 1 });
  assert.equal(ledger.findExtraction({ units: [] }).lastError.code, 'ADAPTER_ACCEPTED_STALE');
  assert.equal(ledger.enqueue(record).status, 'stale', 'a replay cannot reset qualification');
  ledger.commit(record.id, () => ({ generation: 1, addedUnits: 0 }));
  assert.deepEqual(ledger.summary(), { accepted: 1, integrated: 1, pendingIntegration: 0, stale: 0 });
});

test('accepted record identity, project binding and extraction bytes cannot be replaced', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-acceptance-integrity-'));
  let db;
  t.after(async () => { db?.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  const record = await persistAcceptedBatch({ directory, projectId: 'a', adaptationRequestId: 'r', extraction: { units: [] } });
  db = createStore(path.join(directory, 'db'));
  const ledger = createAcceptanceLedger({ store: db, projectId: 'b', adaptationRequestId: 'r' });
  assert.throws(() => ledger.enqueue(record), { code: 'ACCEPTANCE_RECEIPT_CONFLICT' });
  await writeFile(path.join(directory, `${record.payload.extractionHash}.extraction.json`), '{"units":["changed"]}');
  await assert.rejects(readAcceptedBatch({ directory, record }), { code: 'ACCEPTANCE_RECEIPT_CONFLICT' });
});

const repairJob = { id: 'build-repair-r', kind: 'build-repair', files: null };
const revisedRepairJob = { ...repairJob, ownerId: 'repair-owner', assignmentRevision: 7 };
const repairRecoveryCases = [
  { name: 'current job owner and revision', job: revisedRepairJob, assignment: revisedRepairJob, accepted: true },
  { name: 'legacy coordinator revision zero', job: repairJob, accepted: true },
  { name: 'unexpected owner', job: revisedRepairJob, assignment: { ...revisedRepairJob, ownerId: 'other-job' } },
  { name: 'unexpected revision', job: revisedRepairJob, assignment: { ...revisedRepairJob, assignmentRevision: 8 } },
  { name: 'legacy coordinator with an unexpected revision', job: repairJob, assignment: { ownerId: 'coordinator', assignmentRevision: 1 } },
  { name: 'legacy coordinator for a reassigned job', job: revisedRepairJob },
  { name: 'current owner outside its assigned files', job: { ...repairJob, files: ['other.json'] }, assignment: repairJob },
  { name: 'legacy coordinator for a file-assigned job', job: { ...repairJob, files: ['scene.json'] } },
];

for (const { name, job, assignment, accepted } of repairRecoveryCases) test(`service reopens a pending repair receipt with ${name}`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'repair-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }));
  const gameDir = path.join(root, 'game'), dataDir = path.join(root, 'profile'), workspaceDir = path.join(root, 'project');
  const previousWriter = path.join(workspaceDir, 'old'), writer = path.join(workspaceDir, 'writer');
  for (const directory of [gameDir, previousWriter, writer]) await mkdir(directory, { recursive: true });
  const locator = { file: 'scene.json', pointer: '/text' }, source = 'An original complete scene.';
  const original = JSON.stringify({ text: source, switchId: 9 });
  await writeFile(path.join(gameDir, locator.file), original);
  const unit = { id: 'u-a', legacyId: 'a', kind: 'message', source, sourceHash: sha256(source),
    translation: 'Accepted human text', notes: 'Human note', status: 'proofread', revision: 7, tokens: [],
    context: { file: locator.file, adaptationLocator: locator, controlFingerprint: sha256({}) } };
  const unitBinding = { id: 'a', source, locator, tokens: [] };
  const binding = { recipeId: 'recipe', units: [{ id: unitBinding.id }] };
  await writeFile(path.join(previousWriter, 'pinhao-adapter-binding.json'), JSON.stringify(binding));
  const withStore = action => {
    const store = createWorkspaceStore(dataDir);
    try { return action(store); } finally { store.close(); }
  };
  withStore(store => {
    store.put('projects', { id: 'p', name: 'Synthetic repair', gameDir, workspaceDir, workbenchDir: previousWriter,
      engine: 'Neutral', resourceRoot: '.', prepared: true, status: 'paused', targetLanguage: 'zh-Hans',
      publication: { generation: 3, workbenchDir: previousWriter },
      adaptationRequest: { id: 'r', kind: 'build-repair', accountingVersion: 1, jobs: [job] } });
    store.putUnit('p', unit, 0);
    store.addRevision('p', unit);
    store.putTask('p', { id: 'task', projectId: 'p', role: 'technical', kind: 'adaptation', status: 'paused', attempts: 1,
      fingerprint: 'repair-task' });
  });
  const directory = path.join(workspaceDir, 'technical', 'r', 'accepted-receipts');
  const record = await persistAcceptedBatch({ directory, projectId: 'p', adaptationRequestId: 'r', assignment,
    extraction: { workspaceDir: writer, units: [unitBinding], binding } });
  if (!assignment) {
    assert.equal(record.payload.originOwnerId, 'coordinator');
    assert.equal(record.payload.assignmentRevision, 0);
  }
  let roundtrips = 0, modelCalls = 0;
  const model = async () => { modelCalls++; throw new Error('Recovery should use the persisted receipt'); };
  for (let attempt = 0; attempt < 2; attempt++) {
    const service = await createService({ dataDir, scriptTools: null, imageTools: null, provider: model,
      adaptationProvider: model, adaptationLimits: { maxHttpAttempts: 1, maxWindows: 1 },
      adapterLab: { dispatch: async (command, input) => {
        assert.equal(command, 'roundtrip');
        assert.equal(input.workspaceDir, writer);
        roundtrips++;
        return { valid: true };
      } },
      worker: async command => { assert.equal(command, 'catalog'); return {}; } });
    await service.close();
    withStore(store => {
      const project = store.one('projects', 'p'), receipt = store.one('acceptance_receipts', record.id);
      assert.equal(receipt?.status, accepted ? 'integrated' : 'stale', JSON.stringify(receipt?.lastError));
      assert.equal(receipt.attempts, 1);
      assert.equal(receipt.lastError?.code, accepted ? undefined : 'INTEGRATION_OWNER_STALE');
      assert.deepEqual(project.publication, { generation: accepted ? 4 : 3, workbenchDir: accepted ? writer : previousWriter });
      assert.deepEqual(store.units('p'), [unit]);
      assert.deepEqual(project.adaptationAccounting.r.windows, []);
      assert.deepEqual(project.adaptationAccounting.r.attempts, {});
    });
  }
  assert.equal(roundtrips, accepted ? 1 : 0);
  assert.equal(modelCalls, 0);
  assert.equal(await readFile(path.join(gameDir, locator.file), 'utf8'), original);
});
