import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createSlotManager } from './service/slot-manager.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, message, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(10); }
  throw new Error(message);
}
async function waitGate(gate, signal) {
  let cancel;
  try {
    await Promise.race([gate.promise, new Promise((_, reject) => {
      cancel = () => reject(signal.reason); signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    })]);
  } finally { signal.removeEventListener('abort', cancel); }
}

async function seedProjects(projectIds, textUnits = 1, reviewUnits = 1) {
  const base = path.resolve('local/service-pool-admission-tests'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(path.join(base, 'admission-')), dataDir = path.join(directory, 'profile');
  const technicalFiles = Array.from({ length: 7 }, (_, index) => `data/extra-${index}.json`);
  const clear = { format: 1, completeness: 'complete', summary: {}, resources: [], reviewItems: [], dynamicCandidates: [], imageCandidates: [], triggers: [], needsAdaptation: false };
  const technicalCoverage = { ...clear, completeness: 'structural', resources: technicalFiles.map(file => ({ file, kind: 'display-text-candidate' })), triggers: ['suspected-omission'], needsAdaptation: true };
  const store = createStore(dataDir);
  for (const id of projectIds) {
    const gameDir = path.join(directory, id, 'game'), workspaceDir = path.join(directory, id, 'project');
    await mkdir(path.join(gameDir, 'data'), { recursive: true }); await mkdir(workspaceDir, { recursive: true });
    for (const file of id === 'technical' ? technicalFiles : ['data/native.json']) await writeFile(path.join(gameDir, file), JSON.stringify({ text: `Neutral ${file}` }));
    const units = Array.from({ length: id === 'text' ? textUnits : id === 'review' ? reviewUnits : 1 }, (_, index) => ({ id: `${id}:${index}`, legacyId: `${id}:${index}`, source: `Neutral line ${index}.`,
      sourceHash: sha256(`Neutral line ${index}.`), kind: 'message', tokens: [], notes: '', revision: 0, status: 'pending',
      ...(id === 'review' && { status: 'translated', translation: '中性台词。', revision: 1 }),
      context: { file: 'data/native.json', event: Math.floor(index / 16) + 1, page: 0 } }));
    store.put('projects', { id, name: id, gameDir, workspaceDir, workbenchDir: workspaceDir, engine: 'MV', prepared: true,
      status: 'ready', stage: 'Ready', targetLanguage: 'zh-Hans', inventory: {}, technicalPlan: { decision: 'native' },
      imagesPrepared: id !== 'ocr', sourceFingerprint: sha256(units), coverage: id === 'technical' ? technicalCoverage : clear,
      sampleValidation: { nativeStructure: 'passed' }, ...(id === 'technical' ? { adaptationRequest: { id: 'neutral-resource-run' } } : {}),
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    store.transaction(id, () => { units.forEach((unit, index) => { store.putUnit(id, unit, index); store.addRevision(id, unit); }); });
  }
  store.close();
  return { dataDir, directory, technicalCoverage, clear };
}

test('one released slot alternates between continuously queued translation and review projects', async t => {
  // The catalog reads newest first. Give the translation project that position and the first slot.
  const { dataDir, directory } = await seedProjects(['review', 'text'], 128, 128);
  const requests = [], changes = [];
  const service = await createService({ dataDir, worker: async () => ({ engines: [] }), scriptTools: null, imageTools: null,
    onChanged: change => changes.push(change),
    provider: async ({ role, wire, signal }) => {
      const gate = Promise.withResolvers();
      requests.push({ role, gate });
      await waitGate(gate, signal);
      if (role === 'proofreading') return { review: { protocol: 'pinhao-review-1', reviewedIds: wire.payload.units.map(unit => unit.id), edits: [], issues: [] } };
      return { records: wire.payload.units.map(unit => ({ id: unit.id, translation: `译文 ${unit.id}`, notes: '' })) };
    },
  });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const settings = defaultSettings();
  Object.assign(settings.connection, { model: 'neutral-rotation', contextWindow: 32768, maxOutputTokens: 800 });
  await service.saveSettings({ ...settings, concurrency: 1 });
  changes.length = 0;
  await service.startProject({ projectId: 'text', mode: 'translation' });
  await until(() => requests.length === 1, 'First translation did not start');
  assert.ok(changes.some(change => change.scope === 'slots'));
  assert.ok(changes.some(change => change.scope === 'project'));
  assert.ok(changes.every(change => change.scope === 'slots' || (change.scope === 'project' && change.projectId === 'text')));
  await service.startProject({ projectId: 'review', mode: 'proofreading' });
  for (const [index, expected] of ['translation', 'proofreading', 'translation', 'proofreading'].entries()) {
    await until(() => requests.length > index, `No admission after ${index} completions`);
    assert.equal(requests[index].role, expected);
    if (index < 3) requests[index].gate.resolve();
  }
});

test('a throttled text retry releases its slot for a project on a ready connection', async t => {
  const { dataDir, directory } = await seedProjects(['text', 'late-text']);
  const calls = [], gate = Promise.withResolvers();
  const service = await createService({ dataDir, worker: async () => ({ engines: [] }), scriptTools: null, imageTools: null,
    provider: async ({ connection, signal }) => {
      calls.push(connection.model);
      if (connection.model === 'throttled') throw Object.assign(new Error('Busy'), { statusCode: 429, responseHeaders: { 'retry-after': '60' } });
      await waitGate(gate, signal);
    },
  });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const settings = defaultSettings();
  settings.concurrency = 1;
  settings.connection.model = 'throttled';
  await service.saveSettings(settings);
  await service.startProject({ projectId: 'text', mode: 'translation' });
  await until(async () => calls.length === 1 && (await service.diagnosticSnapshot({ projectId: 'text' })).inFlight === 0,
    'Throttled project kept the only slot');
  assert.equal((await service.getProject({ projectId: 'text' })).status, 'running');
  settings.connection.model = 'ready';
  await service.saveSettings(settings);
  await service.startProject({ projectId: 'late-text', mode: 'translation' });
  await until(() => calls.length === 2, 'Ready project did not obtain the slot');
  assert.deepEqual(calls, ['throttled', 'ready']);
  assert.equal((await service.diagnosticSnapshot({ projectId: 'text' })).inFlight, 0);
});

test('a queued review dependency takes zero slots while ready projects rotate and a lone project saturates', () => {
  let limit = 1;
  const slots = createSlotManager({ getLimit: () => limit, isClosing: () => false, wake() {} });
  const first = { id: 'c0', projectId: 'C', reviewRoundId: 'round', reviewPage: { sceneId: 'scene', index: 0 }, unitIds: ['first'] };
  const second = { ...first, id: 'c1', reviewPage: { ...first.reviewPage, index: 1 }, unitIds: ['second'] };
  const admissions = [], held = [];
  const admit = projectId => {
    // The earlier page is queued but waiting. Its successor must pass the real review-page gate.
    const slot = projectId === 'C'
      ? slots.tryAcquire(second, { queued: [first, second], project: {}, unitById: id => ({ id }) })
      : slots.tryAcquire({ id: `${projectId}-${admissions.length}`, projectId, kind: 'translation' });
    if (!slot) return false;
    admissions.push(projectId); held.push(slot);
    return true;
  };
  for (let turn = 0; turn < 6; turn++) {
    slots.dispatchReady(['A', 'C', 'B'], admit);
    assert.equal(slots.count, 1);
    assert.equal(slots.hasProject('C'), false);
    held.pop().release();
  }
  assert.deepEqual(admissions, ['A', 'B', 'A', 'B', 'A', 'B']);
  limit = 4;
  slots.dispatchReady(['C', 'A'], admit);
  assert.equal(slots.count, limit);
  assert.deepEqual(admissions.slice(6), ['A', 'A', 'A', 'A']);
  held.forEach(slot => slot.release());
  slots.dispatchReady(['C'], admit);
  assert.equal(slots.count, 0);
});

for (const stop of ['pause', 'close']) test(`actual service fills released text slots and returns technical admissions on ${stop}`, { timeout: 35000 }, async t => {
  const { dataDir, directory, technicalCoverage, clear } = await seedProjects(['text', 'technical', 'late-text'], 64);
  const textGate = Promise.withResolvers(), technicalGate = Promise.withResolvers(), lateGate = Promise.withResolvers(), textReady = Promise.withResolvers(), firstTechnical = Promise.withResolvers();
  let textRequests = 0, lateRequests = 0; const started = [];
  const service = await createService({ dataDir, secrets: { encrypt: value => `neutral:${value}`, decrypt: value => value.slice(8) }, scriptTools: null, imageTools: null,
    coverageScanner: async ({ rootDir }) => rootDir.includes(`${path.sep}technical${path.sep}`) ? technicalCoverage : clear,
    provider: async ({ wire, signal }) => {
      if (wire.payload.units[0].id.startsWith('late-text:')) { lateRequests++; await waitGate(lateGate, signal); }
      else { textRequests++; if (textRequests === 4) textReady.resolve(); await waitGate(textGate, signal); }
      return { records: wire.payload.units.map(unit => ({ id: unit.id, translation: `中性译文${unit.id}`, notes: '' })) };
    },
    adaptationProvider: async ({ assignment, signal }) => {
      started.push(assignment.files[0]); firstTechnical.resolve();
      await waitGate(technicalGate, signal);
      signal.throwIfAborted();
      return { status: 'needs-review', retryable: false, continuationNeeded: false, reason: 'Controlled admission fixture finished' };
    },
    technicalProvider: async () => ({ decision: 'native', selectedCandidateIds: [] }),
    worker: async (command, args) => {
      if (command === 'catalog') return { engines: [] };
      if (command === 'build' || command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'neutral.txt'), 'Neutral output'); return command === 'build' ? { buildDir: args.outputDir } : { outputDir: args.outputDir, runtimeVerified: false }; }
      if (command === 'validate' || command === 'roundtrip') return { valid: true, passed: true };
      throw new Error(`Unexpected isolated worker command ${command}`);
    },
  });
  t.after(async () => { textGate.resolve(); lateGate.resolve(); technicalGate.resolve(); await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  const settings = defaultSettings(); settings.concurrency = 5; settings.proofreading = false;
  // Leave four independent text requests under the current full-output estimate, not a legacy unit cap.
  settings.connection.contextWindow = 32768; settings.connection.maxOutputTokens = 480;
  settings.connection.model = 'neutral-admission'; await service.saveSettings(settings);
  await service.grantAdaptationBudget({ projectId: 'technical', grantId: 'explicit-admission-fixture', httpAttempts: 20, windows: 1,
    reason: 'Explicit isolated allowance for the manually seeded existing technical request' });
  await service.startProject({ projectId: 'text' });
  await until(() => textRequests === 4, `Expected four occupied text slots, got ${textRequests}`);
  await textReady.promise;
  await service.startProject({ projectId: 'technical' });
  await until(() => started.length === 1, 'Technical parent did not start in the remaining slot'); await firstTechnical.promise;
  assert.equal((await service.getProject({ projectId: 'technical' })).runtime.active, 5);
  if (stop === 'close') {
    await service.close();
    assert.equal(started.length, 1, 'closing with four occupied text slots never dispatches waiting technical children');
    const inspection = createStore(dataDir);
    try { assert.equal(inspection.one('projects', 'technical').status, 'paused'); } finally { inspection.close(); }
    return;
  }
  await service.startProject({ projectId: 'late-text' });
  textGate.resolve();
  await until(() => lateRequests === 1 && started.length >= 4, 'Ordinary queued text did not obtain a released slot alongside technical work');
  assert.equal(started.length, 4, 'the still-running ordinary text request keeps one of the five host slots');
  assert.equal((await service.getProject({ projectId: 'technical' })).runtime.active, 5);
  lateGate.resolve();
  await until(() => started.length >= 5, `Released text slots did not fill independent resources; started=${started.length}`);
  const running = await service.getProject({ projectId: 'technical' });
  assert.equal(started.length, 5); assert.equal(running.runtime.active, 5); assert.equal(running.runtime.limit, 5);
  await service.pauseProject({ projectId: 'technical' });
  await until(async () => (await service.getProject({ projectId: 'technical' })).runtime.active === 0, 'Paused technical children did not return their slots');
  assert.equal(started.length, 5, 'queued resources never start after the pause');
});

test('translation, review, OCR and technical workers contend for the same five service slots', async t => {
  const { dataDir, directory, technicalCoverage } = await seedProjects(['text', 'review', 'ocr', 'technical']);
  const gate = Promise.withResolvers(), entered = [], live = new Set(), occupancy = [];
  async function hold(kind, signal) {
    const request = { kind };
    entered.push(kind);
    live.add(request);
    try {
      const snapshot = await service.diagnosticSnapshot();
      occupancy.push({ executing: live.size, reserved: snapshot.reduce((n, p) => n + p.inFlight, 0) });
      await waitGate(gate, signal);
    } finally { live.delete(request); }
  }
  const service = await createService({ dataDir, scriptTools: null,
    worker: async command => {
      if (command === 'catalog') return { engines: [] };
      throw new Error(`Unexpected worker command ${command}`);
    },
    coverageScanner: async () => technicalCoverage,
    provider: ({ role, signal }) => hold(role, signal),
    imageTools: { prepareImages: ({ signal }) => hold('ocr', signal) },
    adaptationProvider: ({ signal }) => hold('adaptation', signal),
  });
  t.after(async () => {
    await service.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  });
  const settings = defaultSettings();
  settings.connection.model = 'neutral-mixed';
  await service.saveSettings({ ...settings, concurrency: 5, processImages: true });
  // The technical project already has accepted native text. Only its resource jobs should run.
  await service.saveText({ projectId: 'technical', unitId: 'technical:0', expectedRevision: 0, translation: '已定稿。' });
  await service.grantAdaptationBudget({ projectId: 'technical', grantId: 'mixed-pool', httpAttempts: 20, windows: 1,
    reason: 'Run independent synthetic resource jobs' });
  for (const [projectId, kind] of [['text', 'translation'], ['review', 'proofreading'], ['ocr', 'ocr']]) {
    await service.startProject({ projectId, mode: kind === 'proofreading' ? kind : 'translation' });
    await until(() => entered.includes(kind), `Expected ${kind} to enter`);
  }
  await service.startProject({ projectId: 'technical', mode: 'translation' });
  await until(() => occupancy.length >= 5, 'Expected a technical parent and one surplus worker');
  assert.deepEqual(entered, ['translation', 'proofreading', 'ocr', 'adaptation', 'adaptation']);
  assert.equal((await service.diagnosticSnapshot({ projectId: 'technical' })).inFlight, 2);
  assert.equal((await service.testConnection()).ok, false);
  await service.pauseProject({ projectId: 'ocr' });
  await until(() => occupancy.length >= 6, 'The released OCR slot should admit one more technical worker');
  assert.equal((await service.diagnosticSnapshot({ projectId: 'technical' })).inFlight, 3);
  assert.ok(occupancy.every(({ executing, reserved }) => executing <= reserved && reserved <= 5));
  await service.close();
  assert.equal(live.size, 0);
  assert.equal(entered.length, 6);
});

test('a stale or repeated release cannot free a replacement slot or its review page', async () => {
  let wakes = 0;
  const counts = [];
  const slots = createSlotManager({ getLimit: () => 2, isClosing: () => false, wake: () => wakes++,
    onChanged: () => counts.push(slots.count) });
  const page = { id: 'review', projectId: 'book', kind: 'review-scene', reviewRoundId: 'round',
    reviewPage: { sceneId: 'scene', index: 0 }, unitIds: ['line'] };
  const context = { project: {}, queued: [], unitById: id => ({ id, source: 'Neutral line.' }) };
  const first = slots.tryAcquire(page, context);
  first.release();
  const replacement = slots.tryAcquire(page, context);
  first.release();
  assert.equal(wakes, 1);
  assert.equal(slots.tryAcquire({ ...page, id: 'conflicting-page' }, context), undefined);
  const other = slots.tryAcquire({ id: 'probe', kind: 'connection' });
  slots.cancelProject('book');
  assert.equal(replacement.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  assert.equal(slots.count, 2, 'Aborted work retains its slot until its finalizer runs');
  slots.cancelAll();
  assert.equal(other.signal.aborted, true);
  await assert.rejects(async () => {
    try { throw new Error('synthetic failure'); }
    finally { other.release(); }
  }, /synthetic failure/);
  other.release();
  assert.deepEqual(slots.projectTasks('book'), [{ id: 'review', kind: 'review-scene' }]);
  replacement.release();
  replacement.release();
  assert.equal(wakes, 3);
  assert.deepEqual(counts, [1, 0, 1, 2, 1, 0], 'only successful acquisitions and releases change global slots');
  assert.equal(slots.count, 0);
});
