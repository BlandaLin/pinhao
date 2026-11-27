import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';

const original = 'Immutable synthetic game resource';
const line = index => ({ id: `line-${index}`, kind: 'dialogue', tokens: [],
  source: `Nobody crossed the empty platform after the lanterns went out and the rain stopped ${String(index).padStart(3, '0')}.`,
  context: { file: 'dialogue.json', event: 1, page: 0 } });

async function fixture(t, { count, failSceneSend = () => false, sceneTransport, legacyBudget } = {}) {
  const units = Array.from({ length: count }, (_, index) => line(index));
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-scene-budget-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'data');
  const originalPath = path.join(gameDir, 'original.txt');
  const sceneSends = [];
  let service, projectId, firstPlan;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await mkdir(gameDir);
  await writeFile(originalPath, original);
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: 'MZ' };
    if (command === 'extract') {
      await mkdir(args.workspaceDir, { recursive: true });
      return { units, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(units) };
    }
    if (command === 'roundtrip' || command === 'validate') return { ok: true };
    if (command === 'build' || command === 'assemble') {
      await mkdir(args.outputDir, { recursive: true });
      return { buildDir: args.outputDir, outputDir: args.outputDir };
    }
    throw new Error(`Unexpected fixture worker command ${command}`);
  };
  const inspect = read => {
    const store = createStore(dataDir);
    try { return read(store); } finally { store.close(); }
  };
  const sceneTasks = () => inspect(store => store.tasks(projectId).filter(task => task.reviewStage === 'scene'));
  const planFor = logicalStepId => inspect(store => {
    const { workspaceDir } = store.one('projects', projectId);
    const db = new DatabaseSync(path.join(workspaceDir, 'pinhao.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT body FROM text_send_budgets WHERE project_id=? AND logical_id=?').get(projectId, logicalStepId);
      return row && JSON.parse(row.body);
    } finally { db.close(); }
  });
  const open = () => createService({ dataDir, worker, scriptTools: null, provider: async ({ role, wire, ...transport }) => {
    assert.equal(role, 'proofreading');
    const targetIds = wire.payload.units.map(unit => unit.id);
    if (wire.payload.reviewScope.stage === 'scene') {
      sceneSends.push(targetIds);
      if (sceneSends.length === 1 && !legacyBudget) firstPlan = planFor(sceneTasks()[0].logicalStepId);
      if (failSceneSend(sceneSends.length)) {
        throw Object.assign(new Error('Synthetic malformed review result'), { code: 'INVALID_RESPONSE', category: 'response_structure' });
      }
      await sceneTransport?.(transport);
    }
    return { review: { protocol: 'pinhao-review-1', reviewedIds: targetIds, edits: [], issues: [] } };
  } });
  const settings = defaultSettings();
  settings.concurrency = 1;
  settings.connection = { ...settings.connection, baseUrl: 'http://localhost:1/v1', model: 'local-scene-budget', maxOutputTokens: 1400 };
  if (legacyBudget) inspect(store => store.put('settings', { id: 'global', ...settings, textRequestBudget: legacyBudget }));
  service = await open();
  if (!legacyBudget) await service.saveSettings(settings);
  ({ id: projectId } = await service.beginProject({ gameDir, sourceLanguage: 'en' }));
  const wait = async (...statuses) => {
    const deadline = Date.now() + 30_000;
    let project;
    while (Date.now() < deadline) {
      project = await service.getProject({ projectId });
      if (statuses.includes(project.status) && !project.runtime.active) return project;
      await delay(20);
    }
    assert.fail(`Expected ${statuses.join('/')} but got ${project?.status}: ${project?.lastError ?? project?.stage}`);
  };
  const prepared = await wait('ready', 'paused', 'failed');
  assert.equal(prepared.status, 'ready', prepared.lastError);
  inspect(store => store.transaction(projectId, () => {
    for (const [index, unit] of store.units(projectId).entries()) {
      const translated = { ...unit, status: 'translated', revision: unit.revision + 1, translation: `灯灭雨停后，没有人走过空站台 ${index}。`, translationLanguage: 'zh-Hans' };
      store.putUnit(projectId, translated, index);
      store.addRevision(projectId, translated);
    }
  }));
  return { projectId, originalPath, sceneSends, sceneTasks, inspect, settings, planFor, get firstPlan() { return firstPlan; },
    start: () => service.startProject({ projectId, mode: 'proofreading' }),
    run: () => wait('completed', 'paused', 'failed'),
    saveSettings: value => service.saveSettings(value),
    async reopen() { await service.close(); service = await open(); },
    usage: logicalStepId => inspect(store => store.textRequestUsage(projectId, logicalStepId).total.httpAttempts) };
}

test('automatic budget completes a 711-line scene with capacity-driven pages and a structure retry', async t => {
  const failedSend = 34;
  const f = await fixture(t, { count: 711, failSceneSend: index => index === failedSend });
  await f.start();
  const finished = await f.run();
  assert.equal(finished.status, 'completed', finished.lastError);
  assert.equal(finished.proofread, 711);
  const [scene, ...otherScenes] = f.sceneTasks();
  assert.equal(otherScenes.length, 0);
  const successfulPages = f.sceneSends.filter((_, index) => index !== failedSend - 1);
  const targetIds = successfulPages.flat();
  assert.ok(successfulPages.length > 32);
  assert.ok(successfulPages.every(page => page.length > 0 && page.length < 711));
  assert.equal(targetIds.length, 711);
  assert.equal(new Set(targetIds).size, 711);
  assert.deepEqual(f.sceneSends[failedSend], f.sceneSends[failedSend - 1]);
  assert.equal(f.usage(scene.logicalStepId), successfulPages.length + 1);
  assert.deepEqual(f.planFor(scene.logicalStepId), f.firstPlan);
  assert.deepEqual(f.firstPlan, {
    version: 1, roundId: scene.reviewRoundId, pages: successfulPages.length, firstSends: successfulPages.length,
    retrySends: Math.min(8, Math.max(2, Math.ceil(successfulPages.length / 4))), evidenceSends: 24,
  });
  assert.equal(await readFile(f.originalPath, 'utf8'), original);
  t.diagnostic(`711 scene lines covered in ${successfulPages.length} pages with one structure retry and ${f.firstPlan.retrySends} reserved retry sends`);
});

test('an explicit zero send limit blocks the scene before invoking the provider', async t => {
  const f = await fixture(t, { count: 1 });
  await f.saveSettings({ ...f.settings, textRequestBudget: { ...f.settings.textRequestBudget, maxActualSends: 0 } });
  await f.start();
  const stopped = await f.run();
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.proofread, 0);
  assert.equal(f.sceneSends.length, 0);
  assert.equal(f.usage(), 0);
  assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_BUDGET_STOP');
});

test('a no-progress scene spends only its frozen retry allowance, even across restarts', async t => {
  const f = await fixture(t, { count: 1, failSceneSend: () => true });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  const plan = f.planFor(before.logicalStepId);
  assert.equal(plan.firstSends, 1);
  assert.equal(plan.retrySends, 2);
  assert.equal(f.sceneSends.length, 3);
  assert.equal(f.usage(before.logicalStepId), 3);
  for (let restart = 0; restart < 2; restart++) {
    await f.reopen();
    await f.saveSettings({ ...f.settings, textRequestBudget: { ...f.settings.textRequestBudget,
      maxActualSends: restart === 0 ? 64 : undefined } });
    await f.start();
    assert.equal((await f.run()).status, 'paused');
    const [after] = f.sceneTasks();
    assert.equal(after.textStop.code, 'TEXT_REQUEST_BUDGET_STOP');
    assert.equal(after.textStop.reason, 'text-retry-limit');
    assert.equal(after.logicalStepId, before.logicalStepId);
    assert.deepEqual(f.planFor(after.logicalStepId), plan);
    assert.equal(f.sceneSends.length, 3);
    assert.equal(f.usage(after.logicalStepId), 3);
  }
});

test('a dispatched scene page without a receipt blocks its smaller overlapping page after reopen', async t => {
  const f = await fixture(t, { count: 25, sceneTransport: async ({ reserveSend, onDispatched, onTransport }) => {
    assert.equal(reserveSend({ index: 1 }).ok, true);
    onDispatched({ index: 1 });
    await onTransport({ type: 'send', index: 1, dispatched: true });
    throw Object.assign(new Error('Synthetic disconnect after send'), {
      code: 'ECONNRESET', category: 'transport', transportRequests: 1, fetchStarted: true,
    });
  } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  const awaiting = logicalStepId => f.inspect(store => store.textRequestAwaiting(f.projectId, logicalStepId));
  assert.equal(f.sceneSends.length, 1);
  assert.equal(f.usage(before.logicalStepId), 1);
  const [unconfirmed] = awaiting(before.logicalStepId);
  assert.deepEqual(unconfirmed.targetUnitIds, f.sceneSends[0]);
  assert.equal(f.firstPlan.pages, 2);
  await f.reopen();
  await f.saveSettings({ ...f.settings, connection: { ...f.settings.connection, maxOutputTokens: 900 } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [after] = f.sceneTasks();
  assert.equal(after.logicalStepId, before.logicalStepId);
  assert.equal(after.textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.equal(f.inspect(store => store.one('projects', f.projectId).runConfig.connections.proofreading.maxOutputTokens), 900);
  assert.deepEqual(awaiting(after.logicalStepId).map(record => record.requestId), [unconfirmed.requestId]);
  assert.deepEqual(f.planFor(after.logicalStepId), f.firstPlan);
  assert.equal(f.sceneSends.length, 1);
  assert.equal(f.usage(after.logicalStepId), 1);
});

test('an unversioned saved 32-send cap stops the large scene and remains spent after reopening', async t => {
  const f = await fixture(t, { count: 711, legacyBudget: { maxActualSends: 32, maxEvidenceContinuations: 24 } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  assert.equal(before.textBudgetVersion, undefined);
  assert.equal(before.textStop.reason, 'text-send-limit');
  assert.equal(f.sceneSends.length, 32);
  assert.equal(f.usage(before.logicalStepId), 32);
  assert.ok(before.reviewedUnitIds.length < 711);
  await f.reopen();
  await f.saveSettings(f.settings);
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [after] = f.sceneTasks();
  assert.equal(after.textBudgetVersion, undefined);
  assert.equal(after.logicalStepId, before.logicalStepId);
  assert.equal(after.textStop.reason, 'text-send-limit');
  assert.deepEqual(after.reviewedUnitIds, before.reviewedUnitIds);
  assert.equal(f.sceneSends.length, 32);
  assert.equal(f.usage(after.logicalStepId), 32);
});
