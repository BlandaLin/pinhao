import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './store.mjs';
import { sha256 } from '../exchange/index.mjs';

const parent = path.resolve('local', 'available-text-tests');
await mkdir(parent, { recursive: true });
const nativeFile = 'data/native.json';
const unresolvedFiles = ['data/extra-a.json', 'data/extra-b.json'];
const lines = ['The lantern shines.', 'The door opens.'];
const secrets = { encrypt: value => `fixture:${value}`, decrypt: value => value.slice(8) };

async function settle(service, projectId, status = 'completed') {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const project = await service.getProject({ projectId });
    if (project.status === status) return project;
    if (['paused', 'failed'].includes(project.status) && status === 'completed') assert.fail(JSON.stringify(project));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Available text did not reach ${status}`);
}

async function fixture(t, { engine = 'RPG Maker MZ', strict = false, empty = false, rejectRoundtrip = false, preflight } = {}) {
  const directory = await mkdtemp(path.join(parent, 'case-'));
  const gameDir = path.join(directory, 'game'), dataDir = path.join(directory, 'profile');
  await mkdir(path.join(gameDir, 'data'), { recursive: true });
  await mkdir(path.join(gameDir, 'save'));
  await writeFile(path.join(gameDir, 'Game.exe'), 'neutral launcher marker');
  await writeFile(path.join(gameDir, nativeFile), JSON.stringify({ lines, logic: { switch: 3 } }));
  for (const file of unresolvedFiles) await writeFile(path.join(gameDir, file), JSON.stringify({ text: 'Retain this unresolved scene.', logic: { id: file } }));
  await writeFile(path.join(gameDir, 'save/current.dat'), 'retain private progress');
  const originals = new Map(await Promise.all([nativeFile, ...unresolvedFiles, 'save/current.dat'].map(async file => [file, await readFile(path.join(gameDir, file))])));
  const calls = { adaptations: [], translation: 0, proofreading: 0, roundtrip: 0, build: 0, assemble: 0 };
  let coveragePending = true, resolveAdaptation = false, roundtripFails = rejectRoundtrip;
  const coverage = () => ({
    unitCount: empty ? 0 : lines.length, completeness: coveragePending ? 'partial' : 'complete', needsAdaptation: coveragePending,
    summary: { extracted: empty ? 0 : 1, 'display-text-candidate': coveragePending ? unresolvedFiles.length : 0, unresolvedCandidates: coveragePending ? unresolvedFiles.length : 0 },
    resources: [{ file: nativeFile, kind: empty ? 'unclassified' : 'extracted', units: empty ? 0 : lines.length },
      ...(coveragePending ? unresolvedFiles.map(file => ({ file, kind: 'display-text-candidate', units: 0 })) : [])],
    dynamicCandidates: coveragePending ? unresolvedFiles.map((file, index) => ({ id: `candidate-${index}`, file, source: 'Retain this unresolved scene.' })) : [],
    triggers: coveragePending ? ['suspected-omission'] : [],
  });
  const worker = async (command, input) => {
    if (preflight) await preflight(command);
    if (command === 'catalog') return { engines: [], nativeRevision: 'available-text-fixture-1' };
    if (command === 'assistInfo') return { supported: false, modes: [] };
    if (command === 'probe') return { engine, root: '.', capabilities: { extract: true, nativeBuild: true, assist: false, assistModes: [] } };
    if (command === 'extract') {
      const units = empty ? [] : lines.map((source, index) => ({ id: `native:${index}`, source, kind: 'message', tokens: [], context: { file: nativeFile } }));
      await mkdir(input.workspaceDir, { recursive: true });
      await writeFile(path.join(input.workspaceDir, 'manifest.json'), JSON.stringify({ engine, units: Object.fromEntries(units.map(unit => [unit.id, { controls: {} }])) }));
      return { workspaceDir: input.workspaceDir, units, sourceFingerprint: sha256(lines) };
    }
    if (command === 'roundtrip') {
      calls.roundtrip++;
      if (roundtripFails) throw new Error('Neutral native roundtrip failed');
      return { valid: true, passed: true };
    }
    if (command === 'validate') return { valid: true };
    if (command === 'build') {
      calls.build++;
      const content = JSON.parse(await readFile(path.join(gameDir, nativeFile), 'utf8'));
      for (const record of input.translations) content.lines[Number(record.id.split(':')[1])] = record.translation;
      await mkdir(path.join(input.outputDir, 'data'), { recursive: true });
      await writeFile(path.join(input.outputDir, nativeFile), JSON.stringify(content));
      return { buildDir: input.outputDir };
    }
    if (command === 'assemble') {
      calls.assemble++;
      await cp(gameDir, input.outputDir, { recursive: true });
      await cp(input.buildDir, input.outputDir, { recursive: true });
      return { outputDir: input.outputDir, launchPath: path.join(input.outputDir, 'Game.exe') };
    }
    throw new Error(`Unexpected fixture worker command ${command}`);
  };
  const create = (deferCatalog = false) => createService({ dataDir, worker, deferCatalog, scriptTools: null, imageTools: null,
    secrets: preflight ? { ...secrets, decrypt: async value => {
      const key = secrets.decrypt(value);
      await preflight(key);
      return key;
    } } : secrets,
    adapterLab: { dispatch: async () => null }, coverageScanner: async () => coverage(),
    technicalProvider: async () => ({ decision: 'native-standard', summary: 'Neutral native resources verified', selectedCandidateIds: [] }),
    provider: async ({ role, wire }) => {
      calls[role]++;
      return { records: wire.payload.units.map(unit => ({ id: unit.id,
        translation: role === 'proofreading' ? unit.currentTranslation : `译文：${unit.source}`, notes: unit.notes ?? '' })) };
    },
    adaptationProvider: async args => {
      calls.adaptations.push(args.assignment?.files ?? null);
      if (resolveAdaptation) { coveragePending = false; return { status: 'resolved', reason: 'Current remaining candidates were reviewed', reused: true }; }
      return { status: 'needs-review', reason: 'Neutral remaining resource validation is pending', retryable: true,
        continuation: { action: 'pause', reasonCode: 'FIXTURE_RESOURCE_PENDING' } };
    },
  });
  let service = await create();
  const settings = defaultSettings(); settings.pauseOnLocalFailure = strict; settings.connection.model = 'available-text-fixture'; settings.connection.apiKey = 'fixture-credential';
  if (preflight) settings.roles.technical = { useShared: false, connection: { ...settings.connection, apiKey: 'fixture-technical' } };
  await service.saveSettings(settings);
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(directory), parent);
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  });
  return { gameDir, calls, originals, get service() { return service; },
    reopen: async (deferCatalog = false) => { await service.close(); service = await create(deferCatalog); },
    resolveRemaining: () => { resolveAdaptation = true; },
    failRoundtrip: () => { roundtripFails = true; },
  };
}

async function assertPreserved(f, project) {
  for (const [file, bytes] of f.originals) assert.deepEqual(await readFile(path.join(f.gameDir, file)), bytes, `Original ${file} remains unchanged`);
  for (const file of unresolvedFiles) assert.deepEqual(await readFile(path.join(project.builds.at(-1).path, file)), f.originals.get(file), `Unresolved ${file} remains original in the product`);
}

for (const engine of ['RPG Maker MZ', 'Godot']) test(`verified ${engine} text proceeds through translation, proofreading and build with remaining coverage debt`, async t => {
  const f = await fixture(t, { engine });
  const created = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(created.adaptationPending, true); assert.equal(created.total, lines.length);
  await f.service.startProject({ projectId: created.id });
  const completed = await settle(f.service, created.id);
  assert.equal(completed.adaptationPending, false); assert.equal(completed.adaptationAvailable, true); assert.equal(completed.adaptationDeferred, true);
  assert.equal(completed.coverage.needsAdaptation, true); assert.equal(completed.coverage.summary.unresolvedCandidates, unresolvedFiles.length);
  assert.equal(completed.adaptation.pendingJobs, unresolvedFiles.length);
  assert.deepEqual(f.calls.adaptations.flat().sort(), unresolvedFiles, 'Known native engines split independent resources before deferring unresolved coverage');
  assert.ok(completed.issues.some(issue => issue.category === 'coverage-deferred' && !issue.resolvedAt));
  assert.ok(f.calls.translation > 0 && f.calls.proofreading > 0); assert.equal(f.calls.assemble, 1);
  const output = JSON.parse(await readFile(path.join(completed.builds[0].path, nativeFile), 'utf8'));
  assert.deepEqual(output, { lines: lines.map(line => `译文：${line}`), logic: { switch: 3 } });
  await assertPreserved(f, completed);
});

test('strict local-failure mode pauses and explicit available-text continuation overrides this project once', async t => {
  const f = await fixture(t, { strict: true });
  const created = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: created.id });
  const paused = await settle(f.service, created.id, 'paused');
  assert.equal(paused.adaptationPending, true); assert.equal(paused.adaptationDeferred, false); assert.equal(paused.canContinueAvailableText, true);
  assert.equal(paused.builds.length, 0, 'strict technical failure must not automatically publish a final product; a pinned first sample is allowed');
  const beforeContinue = f.calls.translation;
  await f.service.continueAvailableText({ projectId: created.id });
  const completed = await settle(f.service, created.id);
  assert.equal(completed.adaptationAvailable, true); assert.equal(completed.adaptationPending, false);
  assert.equal((await f.service.snapshot()).settings.pauseOnLocalFailure, true, 'One project choice preserves the shared strict setting');
  assert.ok(f.calls.translation >= beforeContinue, 'already paid text work remains available after explicit continuation');
  await assertPreserved(f, completed);
});

test('deferred work survives restart without rerunning adaptation and explicit retry preserves accepted text', async t => {
  const f = await fixture(t);
  const created = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: created.id });
  await settle(f.service, created.id);
  const unit = (await f.service.listText({ projectId: created.id })).units[0];
  const accepted = await f.service.saveText({ projectId: created.id, unitId: unit.id, expectedRevision: unit.revision,
    translation: '保留人工校对文字。', notes: '保留人工备注' });
  const adaptationCount = f.calls.adaptations.length;
  await f.reopen();
  const restored = await f.service.getProject({ projectId: created.id });
  assert.equal(restored.adaptationDeferred, true); assert.equal(restored.adaptationAvailable, true);
  await f.service.startProject({ projectId: created.id });
  await settle(f.service, created.id);
  assert.equal(f.calls.adaptations.length, adaptationCount, 'Text continuation skips already deferred technical work');
  f.resolveRemaining();
  await f.service.grantAdaptationBudget({ projectId: created.id, grantId: 'explicit-remaining-resource-fixture', httpAttempts: 0, windows: 1,
    reason: 'Explicit fixture retry after new remaining-resource evidence became available' });
  await f.service.retryAdaptation({ projectId: created.id });
  const completed = await settle(f.service, created.id);
  assert.ok(f.calls.adaptations.length > adaptationCount, 'Explicit supplement resumes the remaining resource tasks');
  assert.equal(completed.adaptationPending, false); assert.equal(completed.adaptationAvailable, false); assert.equal(completed.adaptationDeferred, false);
  const current = (await f.service.listText({ projectId: created.id })).units.find(item => item.id === unit.id);
  assert.equal(current.translation, accepted.translation); assert.equal(current.notes, accepted.notes); assert.equal(current.revision, accepted.revision);
  assert.equal(JSON.parse(await readFile(path.join(completed.builds.at(-1).path, nativeFile), 'utf8')).lines[0], accepted.translation);
  await assertPreserved(f, completed);
});

for (const options of [{ empty: true }, { rejectRoundtrip: true }]) test(`${options.empty ? 'zero extracted text' : 'failed native roundtrip'} keeps continuation and build unavailable`, async t => {
  const f = await fixture(t, options);
  const created = await f.service.createProject({ gameDir: f.gameDir });
  assert.equal(created.status, 'failed'); assert.equal(created.total, 0); assert.equal(created.canContinueAvailableText, false);
  await assert.rejects(f.service.continueAvailableText({ projectId: created.id }), /提取|回写/);
  await assert.rejects(f.service.buildProject({ projectId: created.id }), /提取|回写/);
  assert.equal(f.calls.build, 0); assert.equal(f.calls.assemble, 0); assert.equal(f.calls.translation, 0);
});

test('a failed recheck of previously extracted text keeps available-text continuation paused', async t => {
  const f = await fixture(t, { strict: true });
  const created = await f.service.createProject({ gameDir: f.gameDir });
  f.failRoundtrip();
  await assert.rejects(f.service.continueAvailableText({ projectId: created.id }), /roundtrip failed/);
  const current = await f.service.getProject({ projectId: created.id });
  assert.equal(current.adaptationDeferred, false); assert.equal(current.adaptationPending, true);
  await assert.rejects(f.service.buildProject({ projectId: created.id }), /回写|验证|检查|roundtrip/);
  assert.equal(f.calls.translation, 0); assert.equal(f.calls.build, 0);
});

function holdPreflight() {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let checkpoint;
  return { arm: name => { checkpoint = name; }, release: release.resolve,
    untilHeld: pending => Promise.race([entered.promise, pending.then(() => assert.fail('start bypassed held preflight'))]),
    async wait(name) {
      if (name !== checkpoint) return;
      checkpoint = undefined;
      entered.resolve();
      await release.promise;
    } };
}

function savedRun(project) {
  const store = createStore(project.workspaceDir);
  try {
    const current = store.one('projects', project.id);
    return { runConfig: current.runConfig, accounting: current.adaptationAccounting, tasks: store.tasks(project.id) };
  } finally { store.close(); }
}

function assertNoDispatch(f, current, previousRun) {
  assert.equal(current.status, 'paused');
  assert.deepEqual(current.tasks, []);
  assert.deepEqual(savedRun(current), previousRun);
  assert.equal(f.calls.translation + f.calls.proofreading + f.calls.adaptations.length, 0);
}

for (const [label, method, checkpoint, mode] of [
  ['available text', 'continueAvailableText', 'roundtrip', 'translation'],
  ['text connection', 'continueAvailableText', 'fixture-credential', 'translation'],
  ['review connection', 'startProject', 'fixture-credential', 'proofreading'],
  ['normal technical connection', 'startProject', 'fixture-technical', 'translation'],
  ['extraction-only technical connection', 'retryAdaptation', 'fixture-technical'],
]) test(`a second pause revokes ${label} preflight`, async t => {
  const gate = holdPreflight();
  const f = await fixture(t, { empty: method === 'retryAdaptation', preflight: gate.wait });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId: project.id, mode };
  await f.service.pauseProject(input);
  gate.arm(checkpoint);
  const pending = f.service[method](input);
  let previousRun;
  try {
    await gate.untilHeld(pending);
    previousRun = savedRun(project);
    assert.equal(previousRun.runConfig?.windowId, undefined);
    for (const ledger of Object.values(previousRun.accounting ?? {})) {
      assert.deepEqual(ledger.windows, []);
      assert.deepEqual(ledger.attempts, {});
    }
    assert.equal((await f.service.pauseProject(input)).status, 'paused');
  } finally { gate.release(); }
  assert.equal((await pending).status, 'paused');
  await new Promise(resolve => setImmediate(resolve));
  const current = await f.service.getProject(input);
  assertNoDispatch(f, current, previousRun);
  if (checkpoint === 'roundtrip') {
    assert.equal(current.adaptationDeferred, false);
    await f.service.continueAvailableText(input);
    assert.equal((await settle(f.service, project.id)).translated, lines.length);
  }
});

test('a completed post-pause text run keeps its one window when a concurrent duplicate start finishes preflight', async t => {
  const gate = holdPreflight();
  const f = await fixture(t, { preflight: gate.wait });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId: project.id, mode: 'translation' };
  await f.service.pauseProject(input);
  gate.arm('fixture-credential');
  const delayed = f.service.startProject(input);
  let windowId, calls;
  try {
    await gate.untilHeld(delayed);
    await f.service.startProject(input);
    const completed = await settle(f.service, project.id);
    assert.equal(completed.translated, lines.length);
    windowId = savedRun(project).runConfig.windowId;
    assert.ok(windowId);
    calls = structuredClone(f.calls);
  } finally { gate.release(); }
  assert.equal((await delayed).status, 'completed');
  assert.equal(savedRun(project).runConfig.windowId, windowId);
  assert.deepEqual(f.calls, calls);
});

for (const control of ['pauseProject', 'cancelProject', 'close']) test(`${control} revokes starts, continuations and retries waiting for the desktop catalog`, async t => {
  const gate = holdPreflight();
  const f = await fixture(t, { preflight: gate.wait });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId: project.id };
  const previousRun = savedRun(project);
  gate.arm('catalog');
  await f.reopen(true);
  const pending = Promise.all(['startProject', 'continueAvailableText', 'retryAdaptation'].map(method => f.service[method](input)));
  try {
    await gate.untilHeld(pending);
    if (control === 'close') {
      const revoked = assert.rejects(pending, { name: 'AbortError' });
      const closing = f.service.close();
      gate.release();
      await Promise.all([closing, revoked]);
      assert.deepEqual(savedRun(project), previousRun);
      assert.equal(f.calls.translation + f.calls.proofreading + f.calls.adaptations.length, 0);
      return;
    }
    assert.equal((await f.service[control](input)).status, 'paused');
  }
  finally { gate.release(); }
  assert.ok((await pending).every(result => result.status === 'paused'));
  const current = await f.service.getProject(input);
  assert.equal(current.adaptationDeferred, false);
  assertNoDispatch(f, current, previousRun);
});

for (const action of ['cancelProject', 'deleteProject', 'close']) test(`${action} revokes held technical preflight`, async t => {
  const gate = holdPreflight();
  const f = await fixture(t, { preflight: gate.wait });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId: project.id, mode: 'translation' };
  const previousRun = savedRun(project);
  gate.arm('fixture-technical');
  const pending = f.service.startProject(input);
  try {
    await gate.untilHeld(pending);
    await f.service[action](input);
  } finally { gate.release(); }
  if (action === 'cancelProject') assertNoDispatch(f, await pending, previousRun);
  else {
    await assert.rejects(pending, { name: 'AbortError' });
    await f.reopen();
    const projects = (await f.service.snapshot()).projects;
    if (action === 'deleteProject') assert.deepEqual(projects, []);
    else assert.equal(projects[0].status, project.status);
    assert.deepEqual(savedRun(project), previousRun);
    assert.equal(f.calls.translation + f.calls.proofreading + f.calls.adaptations.length, 0);
  }
});

test('revoking one project preserves another pending start and a later explicit continuation', async t => {
  const first = holdPreflight(), second = holdPreflight();
  const f = await fixture(t, { preflight: async name => { await first.wait(name); await second.wait(name); } });
  const a = await f.service.createProject({ gameDir: f.gameDir });
  const b = await f.service.createProject({ gameDir: f.gameDir });
  const input = { projectId: a.id, mode: 'translation' };
  first.arm('fixture-technical');
  const stale = f.service.startProject(input);
  let resumedWindow;
  try {
    await first.untilHeld(stale);
    second.arm('fixture-technical');
    const independent = f.service.startProject({ ...input, projectId: b.id });
    try {
      await second.untilHeld(independent);
      assert.equal((await f.service.pauseProject(input)).status, 'paused');
    } finally { second.release(); }
    await independent;
    assert.equal((await settle(f.service, b.id)).translated, lines.length);
    await f.service.continueAvailableText(input);
    assert.equal((await settle(f.service, a.id)).translated, lines.length);
    resumedWindow = savedRun(a).runConfig.windowId;
    assert.ok(resumedWindow);
  } finally { first.release(); }
  assert.equal((await stale).status, 'completed');
  assert.equal(savedRun(a).runConfig.windowId, resumedWindow);
});
