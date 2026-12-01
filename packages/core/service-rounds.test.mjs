import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, cp, rm, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { StatementSync } from 'node:sqlite';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { sha256 } from '../exchange/index.mjs';
import { makeWorker } from '../../apps/desktop/electron/host.mjs';
import { createStore } from './workspace-store.mjs';
import { buildStoryContext } from '../exchange/story.mjs';
import { createReviewRound, reviewScopes, reviewScopeVersion } from './review-round.mjs';
import { loadTextRequestLedger } from './request-artifacts.mjs';
import { receiveTextResponse } from './provider.mjs';

const rootPath = process.env.PINHAO_WO7C_TMP ?? path.resolve('local/core-tests');
await mkdir(rootPath, { recursive: true });
const secrets = { encrypt: value => `neutral:${value}`, decrypt: value => value.slice(8) };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, timeout = 90000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(10); }
  throw new Error(message);
}
function rows(count, perScene = 1) {
  return Array.from({ length: count }, (_, index) => ({ id: `neutral:${index}`, source: `Neutral line ${index}.`,
    tokens: [], kind: 'dialogue', context: { file: 'neutral.json', event: Math.floor(index / perScene), page: 0 } }));
}
function fixtureWorker(units) {
  return async (command, args) => {
    if (command === 'probe') return { engine: 'MZ' };
    if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); return { units, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(units) }; }
    if (command === 'roundtrip' || command === 'validate') return { ok: true };
    if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); return { buildDir: args.outputDir }; }
    if (command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'Game.exe'), 'neutral fixture'); return { outputDir: args.outputDir, runtimeVerified: false }; }
    if (command === 'zip') { await cp(args.sourceDir, args.filePath, { recursive: true }); return { path: args.filePath }; }
    if (command === 'unzip') { await cp(args.filePath, args.outputDir, { recursive: true }); return { outputDir: args.outputDir }; }
    throw new Error(`Unexpected fixture worker command ${command}`);
  };
}
const review = (payload, edits = []) => ({ review: { protocol: 'pinhao-review-1', reviewedIds: payload.units.map(unit => unit.id),
  edits, issues: edits.map(edit => ({ unitId: edit.id, kind: 'correction', resolution: 'fixed', message: 'Neutral consistency correction.' })) } });
async function fixture(t, { units = rows(1), provider, concurrency = 3, configure = true, worker, strict = false, capacity = {} } = {}) {
  const root = await mkdtemp(path.join(rootPath, 'rounds-')), gameDir = path.join(root, 'original');
  await mkdir(gameDir); await writeFile(path.join(gameDir, 'original.txt'), 'neutral immutable source');
  const service = await createService({ dataDir: path.join(root, 'data'), worker: worker ?? fixtureWorker(units), secrets,
    provider, technicalProvider: async () => ({ decision: 'native', summary: 'Neutral native route', selectedCandidateIds: [] }), scriptTools: null });
  const beforeCleanup = [];
  t.after(async () => { await service.close(); for (const cleanup of beforeCleanup) await cleanup(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
  if (configure) { const settings = defaultSettings(); settings.concurrency = concurrency; settings.pauseOnLocalFailure = strict;
    settings.connection.model = 'neutral-fixture'; settings.connection.apiKey = 'neutral-key'; Object.assign(settings.connection, capacity); await service.saveSettings(settings); }
  return { service, root, gameDir, beforeCleanup };
}

test('scene result pages project saved receipts without writes or requests and retain a pinned round', async t => {
  let calls = 0;
  const f = await fixture(t, { units: rows(8, 8), provider: async () => { calls++; throw new Error('Browsing must not request a model'); } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  assert.deepEqual((await f.service.listText({ projectId: project.id, filter: 'reviewed' })).sceneReview, { state: 'none', committed: false });
  await f.service.close();
  const dataDir = path.join(f.root, 'data'), prepared = createStore(dataDir);
  let frozen, round, roundFile;
  try {
    frozen = prepared.units(project.id).map((unit, position) => {
      const next = { ...unit, status: 'translated', translation: `初翻 ${position}`, notes: '' };
      prepared.putUnit(project.id, next, position); return next;
    });
    const original = prepared.one('projects', project.id);
    round = createReviewRound({ projectId: project.id, id: 'browse-round', units: frozen, targetIds: frozen.slice(0, 6).map(unit => unit.id),
      story: buildStoryContext(frozen), glossary: original.nameGlossary });
    const scope = reviewScopes(round, 'scene')[0];
    roundFile = path.join(original.workspaceDir, 'rounds', round.id, '0.json');
    await mkdir(path.dirname(roundFile), { recursive: true }); await writeFile(roundFile, JSON.stringify(round));
    prepared.patchProject(project.id, { status: 'paused', textRound: { id: round.id, path: roundFile, phase: 'scene', targetCount: 6 } });
    const task = { id: 'browse-scene', projectId: project.id, role: 'proofreading', kind: 'review-scene', fingerprint: 'browse-scene',
      reviewRoundId: round.id, reviewStage: 'scene', reviewScopeId: scope.id, reviewScopeVersion: reviewScopeVersion(round, scope, [], 'scene'),
      reviewReadIds: scope.readIds, unitIds: scope.unitIds, input: frozen.slice(0, 6), status: 'paused', reviewedUnitIds: frozen.slice(0, 2).map(unit => unit.id),
      candidateRecords: [
        { id: frozen[0].id, translation: frozen[0].translation, notes: ' unchanged note' },
        { id: frozen[1].id, translation: '已保存的修订', notes: '修订备注' },
        { id: frozen[2].id, translation: '未验证流式内容' },
        { id: frozen[6].id, translation: '只读参考不得加入' },
      ], reviewChangedIds: [frozen[1].id] };
    prepared.putTask(project.id, task);
    for (const [index, patch] of [{ reviewRoundId: 'old-round' }, { reviewScopeVersion: 'old-version' }, { status: 'skipped' }, { status: 'cancelled' }, { status: 'stale' }].entries()) {
      prepared.putTask(project.id, { ...task, ...patch, id: `excluded-${index}`, fingerprint: `excluded-${index}` });
    }
  } finally { prepared.close(); }
  const service = await createService({ dataDir, worker: fixtureWorker(rows(8, 8)), secrets,
    provider: async () => { calls++; throw new Error('Browsing must not request a model'); }, scriptTools: null });
  f.beforeCleanup.push(() => service.close());
  const inspect = createStore(dataDir);
  f.beforeCleanup.push(() => inspect.close());
  const snapshot = () => JSON.stringify(['projects', 'tasks', 'units', 'revisions'].map(table => inspect.all(table, project.id)));
  const before = snapshot(), baseline = await readFile(roundFile, 'utf8');
  const input = { projectId: project.id, filter: 'reviewed', reviewRoundId: round.id };
  const first = await service.listText({ ...input, limit: 1 });
  assert.equal(first.total, 2); assert.equal(first.units[0].id, frozen[0].id);
  assert.deepEqual(first.sceneReview, { roundId: round.id, state: 'saved', committed: false });
  const second = await service.listText({ ...input, offset: 1, limit: 1 });
  assert.equal(second.units[0].translation, '已保存的修订');
  assert.equal((await service.listText({ ...input, search: '修订备注' })).total, 1);
  assert.equal((await service.listText({ ...input, search: 'neutral LINE' })).total, 2);
  assert.equal((await service.listText({ ...input, search: frozen[1].id })).total, 1);
  assert.equal((await service.listText({ ...input, search: '未验证流式内容' })).total, 0);
  assert.equal((await service.listText({ ...input, offset: 999 })).units.length, 0);
  assert.equal((await service.listText({ projectId: project.id, search: '已保存的修订' })).total, 0, 'Formal text searches do not see staged text');
  assert.equal((await service.listText({ projectId: project.id, filter: 'proofread' })).total, 0);
  assert.equal(snapshot(), before, 'Browsing does not persist any projection');
  assert.equal(await readFile(roundFile, 'utf8'), baseline);
  for (const phase of ['consistency', 'resolve', 'commit']) {
    inspect.patchProject(project.id, { textRound: { ...inspect.one('projects', project.id).textRound, phase } });
    assert.equal((await service.listText(input)).total, 2, `The scene view does not switch or disappear during ${phase}`);
  }
  const manual = { ...frozen[0], translation: '人工修改', revision: frozen[0].revision + 1 };
  inspect.putUnit(project.id, manual, 0);
  const manualBefore = snapshot();
  assert.equal((await service.listText(input)).total, 0, 'Manual changes invalidate their dependent scene, even while paused');
  assert.equal(snapshot(), manualBefore, 'Freshness checking is ephemeral and leaves tasks and the round intact');
  const committedFile = path.join(path.dirname(roundFile), '1.json');
  await writeFile(committedFile, JSON.stringify({ ...round, revision: 1, stage: 'committed', committedAt: new Date().toISOString() }));
  inspect.patchProject(project.id, { textRound: { ...inspect.one('projects', project.id).textRound, path: committedFile, phase: 'committed' } });
  const archived = await service.listText(input);
  assert.equal(archived.total, 2); assert.equal(archived.sceneReview.committed, true);
  assert.equal(archived.units[0].translation, frozen[0].translation, 'The completed scene view remains a labelled archive, not current formal text');
  inspect.patchProject(project.id, { textRound: { id: 'new-round', path: committedFile, phase: 'scene' } });
  assert.deepEqual(await service.listText(input), { total: 0, units: [], sceneReview: { state: 'changed', committed: false } });
  const translationFile = path.join(path.dirname(roundFile), 'translation.json');
  await writeFile(translationFile, JSON.stringify({ id: 'translation-only', projectId: project.id, stage: 'committed', targetIds: [] }));
  inspect.patchProject(project.id, { textRound: { id: 'translation-only', path: translationFile, phase: 'committed' } });
  assert.deepEqual((await service.listText({ projectId: project.id, filter: 'reviewed' })).sceneReview, { state: 'none', committed: false });
  assert.equal(calls, 0);
});

test('identical source text does not authorize semantic reuse across dialogue and direction controls', async t => {
  const calls = [];
  const f = await fixture(t, { concurrency: 1, units: [
    { id: 'agreement', source: 'Right.', kind: 'message', tokens: [], context: { file: 'dialogue.json', event: 1, speaker: 'Teacher' } },
    { id: 'direction', source: 'Right.', kind: 'menu', tokens: [], context: { file: 'settings.json', event: 2 } },
  ], provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'proofreading') return review(payload);
    calls.push(...payload.units.map(unit => unit.kind));
    return { records: payload.units.map(unit => ({ id: unit.id, translation: unit.kind === 'menu' ? '右侧。' : '对。' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await until(async () => (await f.service.getProject({ projectId: project.id })).status === 'completed', 'Context-specific translation did not finish');
  const { units } = await f.service.listText({ projectId: project.id });
  assert.equal(units.find(unit => unit.legacyId === 'direction').translation, '右侧。');
  assert.ok(calls.includes('message') && calls.includes('menu'));
});

test('valid scene reviews are not replaced by host-generated evidence queries', async t => {
  const sceneTargets = [];
  const f = await fixture(t, { units: rows(80, 80), provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}` })) };
    assert.equal(payload.evidenceResults?.length ?? 0, 0, 'Only the Agent can request additional reading');
    if (payload.reviewScope.stage === 'scene') sceneTargets.push(...payload.units.map(unit => unit.id));
    return review(payload);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  await until(async () => (await f.service.getProject({ projectId: project.id })).status === 'completed', 'Valid review did not reach formal D2 commit');
  assert.equal(sceneTargets.length, 80);
  assert.equal(new Set(sceneTargets).size, 80);
});

test('changing the configured model reopens locally exhausted text without losing its history', async t => {
  let valid = false, calls = 0;
  const f = await fixture(t, { concurrency: 1, units: [{ id: 'protected', source: 'A line {{P1}}', tokens: ['{{P1}}'],
    kind: 'message', context: { file: 'dialogue.json', event: 1 } }], provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'proofreading') return review(payload);
    calls++;
    return { records: payload.units.map(unit => ({ id: unit.id, translation: valid ? '有效文字 {{P1}}' : '缺少受保护标记' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  for (let cycle = 0; cycle < 3; cycle++) {
    await f.service.startProject({ projectId: project.id, mode: 'translation' });
    await until(async () => ['paused', 'completed'].includes((await f.service.getProject({ projectId: project.id })).status), 'Failure cycle did not settle');
  }
  const before = calls;
  const settings = (await f.service.snapshot()).settings;
  settings.connection.model = 'another-model';
  await f.service.saveSettings(settings);
  valid = true;
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await until(async () => (await f.service.listText({ projectId: project.id })).units[0].status === 'translated', 'Model change did not reopen the text');
  assert.ok(calls > before);
  const stored = createStore(path.join(f.root, 'data'));
  try { assert.ok(stored.tasks(project.id).some(task => task.attempts >= 3)); } finally { stored.close(); }
});

test('an incomplete streamed review cannot be promoted to a saved review when its request fails', async t => {
  let reviewCalls = 0;
  const f = await fixture(t, { units: rows(3), provider: async ({ role, wire, onRecords }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}`, notes: '' })) };
    assert.equal(payload.reviewScope.stage, 'scene');
    if (++reviewCalls === 1) {
      onRecords(payload.units.map(unit => ({ id: unit.id, translation: '尚未完成整批审阅的流式文字', notes: '不可定稿' })));
      throw Object.assign(new Error('The streamed prefix did not finish the review protocol'), { code: 'INVALID_REVIEW' });
    }
    assert.ok(payload.units.every(unit => unit.currentTranslation.startsWith('已翻译')));
    return review(payload);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return current.status === 'completed'; }, 'The complete review was not retried');
  assert.equal(reviewCalls, 2, 'A raw prefix is not a validated review receipt');
  const final = (await f.service.listText({ projectId: project.id })).units;
  assert.ok(final.every(unit => unit.status === 'proofread' && unit.translation.startsWith('已翻译') && unit.notes === ''));
});

test('a long scene repairs failed pending targets and leaves fresh pages clean', async t => {
  const units = rows(137, 137), requests = [];
  units[0].context.evidence = ['Neutral first-page speaker evidence'];
  const repairHeading = '【本次需要修正的问题】';
  const marker = (wire, ref) => '['.repeat(wire.state.markerDepth) + ref + ']'.repeat(wire.state.markerDepth);
  const targetMarker = (wire, id) => marker(wire, wire.state.entries.find(([, key]) => key === id)[0]);
  const f = await fixture(t, { units, concurrency: 1, capacity: { maxOutputTokens: 820 }, provider: async ({ role, wire, prompt }) => {
    const { payload, targetIds } = wire;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `初译 ${unit.source}` })) };
    if (payload.reviewScope?.stage !== 'scene') return review(payload);
    const index = requests.push({ wire, prompt }) - 1;
    const receive = raw => receiveTextResponse(raw, { wire, finishReason: 'stop' });
    if (index === 0) return receive('未按文字标记交付的修改');
    if (index === 1) {
      const [ref] = wire.state.entries.find(([, key]) => key === targetIds[0]);
      return receive(`${marker(wire, '附加信息')}\n${JSON.stringify({ read: [{ evidence: { unitId: ref, section: 'evidence' } }] })}`);
    }
    const edits = payload.units.map(unit => `${targetMarker(wire, unit.id)}\n校订 ${unit.source}`);
    if (index === 4) return receive([...edits, `${targetMarker(wire, targetIds.at(-1))}\n重复改文`].join('\n'));
    return receive([...edits, marker(wire, '完成')].join('\n'));
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  await until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return current.status === 'completed';
  }, 'The long scene did not finish');
  const [first, retry, evidence, secondPage, partial, patch] = requests;
  assert.ok(patch && partial.wire.targetIds.length > 1, JSON.stringify(requests.map(({ wire }) => wire.targetIds.length)));
  assert.equal(new Set(requests.map(({ wire }) => wire.payload.reviewScope.id)).size, 1);
  assert.equal(first.wire.payload.repairInstruction, undefined);
  for (const next of [retry, evidence]) {
    assert.deepEqual(next.wire.targetIds, first.wire.targetIds);
    assert.deepEqual(next.wire.payload.repairInstruction?.missingIds, first.wire.targetIds);
    assert.ok(next.prompt.includes(repairHeading));
    for (const id of next.wire.targetIds) {
      const original = targetMarker(first.wire, id);
      assert.equal(targetMarker(next.wire, id), original);
      assert.ok(next.prompt.includes(`${original}：`));
    }
  }
  assert.equal(evidence.wire.payload.evidenceResults?.[0]?.query.evidence.unitId, first.wire.targetIds[0]);
  assert.ok(evidence.prompt.includes('Neutral first-page speaker evidence'));
  const visited = new Set(first.wire.targetIds), fresh = [];
  for (const request of requests.slice(3)) {
    if (request.wire.targetIds.every(id => !visited.has(id))) fresh.push(request);
    for (const id of request.wire.targetIds) visited.add(id);
  }
  assert.deepEqual(fresh.slice(0, 2), [secondPage, partial]);
  const staleRepairs = fresh.filter(({ prompt }) => prompt.includes(repairHeading)).length;
  assert.equal(staleRepairs, 0, 'Fresh pages must never carry old repair feedback');

  const failedId = partial.wire.targetIds.at(-1), failedMarker = targetMarker(partial.wire, failedId);
  assert.ok(patch.wire.targetIds.includes(failedId));
  assert.ok(patch.wire.targetIds.some(id => !partial.wire.targetIds.includes(id)), 'The next page also has new targets');
  assert.ok(partial.wire.targetIds.slice(0, -1).every(id => !patch.wire.targetIds.includes(id)));
  assert.deepEqual(patch.wire.payload.repairInstruction?.missingIds, [failedId]);
  assert.deepEqual(patch.wire.payload.repairInstruction?.rejectedEntries.map(entry => entry.unitId), [failedId]);
  assert.equal(targetMarker(patch.wire, failedId), failedMarker);
  const repair = patch.prompt.split(`${repairHeading}\n`)[1].split('\n【')[0];
  assert.deepEqual(repair.match(/^\[+u\d+\]+：/gm), [`${failedMarker}：`]);
  const final = (await f.service.listText({ projectId: project.id, limit: 200 })).units;
  assert.equal(final.length, units.length);
  assert.ok(final.every(unit => unit.status === 'proofread' && unit.translation === `校订 ${unit.source}`));
  const store = createStore(path.join(f.root, 'data'));
  try {
    const scene = store.tasks(project.id).find(task => task.reviewStage === 'scene' && task.status === 'succeeded');
    assert.equal(scene.requestHistory.filter(request => request.status === 'failed' && request.code === 'INVALID_RESPONSE').length, 2);
    assert.equal(scene.textRepair?.length ?? 0, 0, 'Saved targets clear the repair binding while failure history stays available');
  } finally { store.close(); }
  t.diagnostic(`Fresh pages after structural failures carrying old repair feedback = ${staleRepairs}`);
});

test('reopening a legacy failed review task restores feedback from its saved target receipt', async t => {
  const units = rows(12, 12), requests = [];
  for (const unit of units) unit.source += ' A complete neutral scene context.'.repeat(8);
  let reopened = false;
  const provider = async ({ role, wire, prompt }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `初译 ${unit.source}` })) };
    if (payload.reviewScope?.stage === 'scene') {
      requests.push({ wire, prompt });
      if (!reopened) return receiveTextResponse('未按文字标记交付的修改', { wire, finishReason: 'stop' });
    }
    return review(payload);
  };
  const f = await fixture(t, { units, provider, concurrency: 1, strict: true, capacity: { maxOutputTokens: 650 } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  await until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    return current.status === 'paused' && !current.runtime.active;
  }, 'The failed review was not saved');
  await f.service.close();
  const dataDir = path.join(f.root, 'data'), store = createStore(dataDir);
  const unbound = '这条旧任务错误没有目标回执';
  let failureMessage;
  try {
    const task = store.tasks(project.id).find(item => item.reviewStage === 'scene' && item.status === 'paused');
    const failure = task.requestHistory.at(-1);
    assert.equal(failure.code, 'INVALID_RESPONSE');
    assert.ok(failure.recoveryBindingHash);
    failureMessage = failure.error;
    store.putTask(project.id, { ...task, textRepair: undefined, error: unbound });
  } finally { store.close(); }

  const failed = requests.at(-1).wire, before = requests.length;
  reopened = true;
  const service = await createService({ dataDir, worker: fixtureWorker(units), provider, secrets, scriptTools: null });
  f.beforeCleanup.push(() => service.close());
  await service.startProject({ projectId: project.id });
  await until(async () => {
    const current = await service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return current.status === 'completed';
  }, 'The reopened review did not finish');
  const [retry, ...fresh] = requests.slice(before);
  assert.deepEqual(retry.wire.targetIds, failed.targetIds);
  assert.deepEqual(retry.wire.payload.repairInstruction?.missingIds, failed.targetIds);
  assert.equal(retry.wire.payload.repairInstruction.message, failureMessage);
  assert.ok(retry.prompt.includes('【本次需要修正的问题】'));
  assert.ok(!retry.prompt.includes(unbound));
  assert.ok(fresh.length > 0);
  assert.ok(fresh.every(({ wire }) => wire.targetIds.every(id => !failed.targetIds.includes(id))
    && wire.payload.repairInstruction === undefined));
});

test('a failed later review page retains paid earlier pages and pauses without falsely stamping drafts as reviewed', async t => {
  const reviewPages = [], referencePages = [], repairPages = [], units = rows(20, 20);
  for (const unit of units) unit.source += ' A complete neutral scene context.'.repeat(20);
  let badId;
  const f = await fixture(t, { units, concurrency: 1, strict: true, provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `初译 ${unit.source}`, notes: '' })) };
    assert.equal(payload.reviewScope.stage, 'scene');
    const bad = payload.units.find(unit => unit.source.startsWith('Neutral line 19.'));
    reviewPages.push(payload.units.map(unit => unit.id));
    referencePages.push(payload.referenceOnly.map(unit => unit.id));
    repairPages.push(payload.repairInstruction);
    if (bad) badId = bad.id;
    return review(payload, [{ id: bad?.id ?? payload.units[0].id, translation: bad ? '错误新增 {{invented}}' : '已验证的首屏校订' }]);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  const completed = await until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    return current.status === 'paused' && current;
  }, 'Review page exhaustion did not settle');
  const badPage = reviewPages.findIndex(ids => ids.includes(badId));
  assert.ok(badPage > 0, `A capacity-limited page succeeds before the later failed page. Last error: ${completed.lastError}`);
  assert.ok(reviewPages.slice(badPage + 1).length >= 1);
  assert.ok(reviewPages.slice(badPage + 1).every(ids => ids.length === 1 && ids[0] === badId), 'Independent good receipts from the failed page are not bought again');
  assert.equal(repairPages[badPage], undefined);
  assert.deepEqual(repairPages[badPage + 1]?.missingIds, [badId]);
  assert.deepEqual(repairPages[badPage + 1]?.rejectedEntries.map(entry => entry.unitId), [badId]);
  const acceptedEarlier = new Set(reviewPages.slice(0, badPage).flat());
  assert.ok(referencePages.slice(badPage).every(ids => ids.every(id => !acceptedEarlier.has(id))), 'Accepted pages are excluded from later reference lists in the same scene');
  const final = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(final.filter(unit => unit.status === 'translated').length, 20);
  assert.ok(final.every(unit => unit.translation.startsWith('初译 ') && unit.review === undefined), 'D2 stays provisional while the scope is paused');
  assert.equal(completed.builds.length, 0);
  const store = createStore(path.join(f.root, 'data'));
  try {
    const failed = store.tasks(project.id).find(task => task.reviewStage === 'scene' && task.status === 'paused');
    assert.equal(failed.candidateRecords.length, 19);
    assert.equal(failed.reviewedUnitIds.length, 19);
    assert.equal(failed.candidateRecords.find(record => record.id === final[0].id).translation, '已验证的首屏校订');
    assert.ok(failed.candidateRecords.every(record => !record.translation.includes('{{invented}}')));
  } finally { store.close(); }
});

test('a paused D2 target retains its previous review and does not stamp provisional sibling coverage', async t => {
  const provider = async ({ role, wire }) => {
    assert.equal(role, 'proofreading');
    return review(wire.payload, [{ id: wire.payload.units[0].id, translation: '错误新增 {{invented}}' }]);
  };
  const f = await fixture(t, { units: rows(2, 2), concurrency: 1, strict: true, provider });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.close();
  const prepared = createStore(path.join(f.root, 'data'));
  const previous = { roundId: 'previous-round', status: 'proofread', reviewedAt: '2026-01-01T00:00:00.000Z', sourceRevision: 0, issues: [] };
  try {
    for (const [index, unit] of prepared.units(project.id).entries()) prepared.putUnit(project.id,
      { ...unit, translation: `已有译文 ${index}`, status: 'translated', ...(index === 0 ? { review: previous } : {}) }, index);
  } finally { prepared.close(); }
  const service = await createService({ dataDir: path.join(f.root, 'data'), worker: fixtureWorker(rows(2, 2)), secrets, provider, scriptTools: null,
    technicalProvider: async () => ({ decision: 'native', summary: 'Neutral native route', selectedCandidateIds: [] }) });
  f.beforeCleanup.push(() => service.close());
  await service.startProject({ projectId: project.id, mode: 'proofreading' });
  await until(async () => {
    const current = await service.getProject({ projectId: project.id });
    return current.status === 'paused';
  }, 'Skipped D2 review did not settle', 10000);
  const final = (await service.listText({ projectId: project.id })).units;
  assert.deepEqual(final.map(unit => unit.status), ['translated', 'translated']);
  assert.deepEqual(final[0].review, previous);
  assert.equal(final[1].review, undefined);
  const inspect = createStore(path.join(f.root, 'data'));
  try { assert.equal(inspect.tasks(project.id).find(task => task.reviewStage === 'scene').reviewedUnitIds.length, 1, 'The independent valid receipt remains saved for D2'); }
  finally { inspect.close(); }
  assert.deepEqual(final.map(unit => unit.translation), ['已有译文 0', '已有译文 1']);
});

for (const concurrency of [3, 20]) test(`whole translation round precedes review and fills concurrency ${concurrency}`, async t => {
  const count = concurrency * 16, finishedIds = new Set(), calls = [], active = { translation: 0, proofreading: 0 }, peak = { translation: 0, proofreading: 0 };
  const waves = Object.fromEntries(['translation', 'proofreading'].map(role => [role, { ...Promise.withResolvers(), entered: 0 }]));
  t.after(() => { for (const wave of Object.values(waves)) clearTimeout(wave.timer); });
  let earlyReview = false;
  const units = rows(count);
  for (const unit of units) unit.source += ' Complete neutral context.'.repeat(18);
  const f = await fixture(t, { units, concurrency, provider: async ({ role, wire }) => {
    const payload = wire.payload; calls.push({ role, payload }); active[role]++; peak[role] = Math.max(peak[role], active[role]);
    if (role === 'proofreading' && finishedIds.size < count) earlyReview = true;
    const wave = waves[role];
    if (++wave.entered === 1) wave.timer = setTimeout(() => wave.reject(new Error(`${role} did not fill ${concurrency} independent model lanes`)), 15000);
    if (wave.entered === concurrency) { clearTimeout(wave.timer); wave.resolve(); }
    await wave.promise;
    active[role]--;
    if (role === 'proofreading') return review(payload);
    payload.units.forEach(unit => finishedIds.add(unit.id));
    return { records: payload.units.map(unit => ({ id: unit.id, translation: `中性译文 ${unit.source}`, notes: '' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  // The first-sample gate is tested separately; this case measures an already prepared round.
  const prepared = createStore(path.join(f.root, 'data'));
  try { prepared.put('projects', { ...prepared.one('projects', project.id), sampleValidation: { nativeStructure: 'passed' } }); }
  finally { prepared.close(); }
  await f.service.startProject({ projectId: project.id });
  const done = await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(`Unexpected pause: ${current.lastError}`);
    return current.status === 'completed' && current; }, 'The complete staged round did not finish');
  assert.equal(earlyReview, false); assert.equal(finishedIds.size, count); assert.equal(done.proofread, count);
  assert.equal(peak.translation, concurrency); assert.equal(peak.proofreading, concurrency);
  const reviews = calls.filter(call => call.role === 'proofreading');
  assert.ok(reviews.every(call => call.payload.reviewScope?.stage === 'scene'), 'A conflict-free round must not buy a second full review');
  assert.equal(reviews.flatMap(call => call.payload.units).length, count);
});

for (const policy of ['continue', 'strict', 'global-api-failure']) test(`translation barrier respects ${policy} failures before review`, async t => {
  let proofCalls = 0;
  const f = await fixture(t, { units: rows(48, 16), strict: policy === 'strict', provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'proofreading') { proofCalls++; return review(payload); }
    const failing = payload.units.some(unit => unit.source === 'Neutral line 16.');
    if (failing && policy === 'global-api-failure') throw Object.assign(new Error('Neutral API authentication failure'), { statusCode: 401 });
    return { records: payload.units.filter(unit => unit.source !== 'Neutral line 16.').map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}`, notes: '' })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await f.service.startProject({ projectId: project.id });
  const terminal = await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    return ['paused', 'completed'].includes(current.status) && current; }, 'Failure policy did not reach a terminal state');
  if (policy === 'continue') {
    assert.equal(terminal.status, 'completed'); assert.ok(proofCalls > 0);
    const final = (await f.service.listText({ projectId: project.id })).units;
    assert.equal(final.filter(unit => unit.status === 'proofread').length, 47);
    const skipped = final.filter(unit => unit.status === 'skipped');
    assert.equal(skipped.length, 1); assert.equal(skipped[0].source, 'Neutral line 16.');
    assert.equal(skipped[0].translation, skipped[0].source); assert.equal(skipped[0].review, undefined);
  } else {
    assert.equal(terminal.status, 'paused'); assert.equal(proofCalls, 0);
    const accepted = (await f.service.listText({ projectId: project.id })).units.filter(unit => unit.status === 'translated');
    assert.ok(accepted.length >= 16, 'The completed native-sample batch stays saved');
  }
});

test('a 137-unit scene retains older page history and meters every reading round', async t => {
  const readPages = [], f = await fixture(t, { units: rows(137, 137), provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `中性 ${unit.source}`, notes: '' })) };
    if (payload.reviewScope?.stage === 'scene') {
      const entry = payload.story.scopes.find(scope => scope.kind === 'scene');
      const replies = payload.evidenceResults?.filter(answer => answer.query?.story?.id === entry.id) ?? [];
      const offset = replies.length ? replies.at(-1).nextOffset : 0;
      if (offset >= 48) assert.ok(payload.evidenceHistory?.some(item => item.query?.story?.id === entry.id && item.readRanges?.some(([start]) => start === 0)), 'The actual next request retains the first page receipt after its text leaves the prompt');
      if (offset !== null && offset < entry.total) { readPages.push(offset); return { readingNotes: 'Neutral cumulative scene meaning, identities and evidence remain available through the reading receipts.',
        evidenceRequests: [{ query: { story: { kind: 'scene', id: entry.id }, offset, limit: 16 }, reason: 'Read complete neutral scene' }] }; }
    }
    return review(payload);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await f.service.startProject({ projectId: project.id });
  const done = await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(`Unexpected pause: ${current.lastError}`);
    return current.status === 'completed' && current; }, 'Long-scene review did not finish');
  assert.equal(readPages[0], 0);
  const inspect = createStore(path.join(f.root, 'data'));
  try {
    const sceneTask = inspect.tasks(done.id).find(task => task.reviewStage === 'scene');
    assert.equal(sceneTask.evidenceRounds, readPages.length); assert.equal(sceneTask.readUnitIds.length, 137);
    const pages = sceneTask.storyReadingReceipts.filter(receipt => receipt.scopeKind === 'scene');
    assert.deepEqual(pages.map(receipt => receipt.offset), readPages);
    for (let index = 1; index < pages.length; index++) assert.equal(pages[index].offset, pages[index - 1].nextOffset);
    assert.equal(pages.at(-1).nextOffset, 137);
    assert.equal(new Set(pages.flatMap(receipt => receipt.unitIds)).size, 137);
  } finally { inspect.close(); }
});

test('compact terminology evidence can read beyond four pages through the normal review service', async t => {
  const offsets = [], summary = 'The named traveler evidence is being read by exact cursor.';
  const units = rows(170, 170).map((unit, index) => ({ ...unit, source: `Mina greets the traveler in room ${index}.` }));
  const f = await fixture(t, { units, capacity: { maxOutputTokens: 900 }, provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `米娜向旅人问好。${unit.source.match(/\d+/)[0]}` })) };
    if (payload.reviewScope?.stage === 'scene') {
      const replies = payload.evidenceResults?.filter(answer => answer.query?.term === 'Mina') ?? [];
      const offset = replies.length ? replies.at(-1).nextOffset : 0;
      if (offset !== null) {
        offsets.push(offset);
        return { readingNotes: summary,
          evidenceRequests: [{ query: { term: 'Mina', offset, limit: 32 }, reason: '疑问' }] };
      }
      assert.equal(payload.readingNotes, summary, 'The frozen summary arrives with the completed cursor');
    }
    return review(payload);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id });
  await until(async () => { const value = await f.service.getProject({ projectId: project.id });
    if (value.status === 'paused') throw new Error(`Unexpected term-reading pause: ${value.lastError}`);
    return value.status === 'completed'; }, 'Term evidence did not complete its full cursor');
  assert.deepEqual([...new Set(offsets)], [0, 32, 64, 96, 128, 160]);
  assert.ok(offsets.length <= 7, 'Only the sibling already in flight may ask for an earlier cursor');
  const store = createStore(path.join(f.root, 'data'));
  try {
    const scene = store.tasks(project.id).filter(task => task.reviewStage === 'scene' && task.status === 'succeeded');
    assert.equal(scene.reduce((sum, task) => sum + (task.evidenceRounds ?? 0), 0), offsets.length);
    assert.equal(new Set(scene.flatMap(task => (task.evidenceReplies ?? []).flatMap(answer => answer.returnedIds))).size, 170);
    assert.equal(store.units(project.id).every(unit => unit.status === 'proofread'), true);
  } finally { store.close(); }
});

test('duplicate evidence is a local hit with zero additional paid continuations', async t => {
  let calls = 0;
  const f = await fixture(t, { units: rows(1).map(unit => ({ ...unit, context: { ...unit.context, evidence: [{ detail: 'neutral material' }] } })),
    provider: async ({ wire }) => {
      const unitId = wire.payload.units[0].id;
      return { readingNotes: `Reworded note ${++calls}`, evidenceRequests: [
        { query: { evidence: { unitId, section: 'evidence' }, offset: 0, limit: 16 }, reason: `Changed reason ${calls}` },
      ] };
    } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await until(async () => (await f.service.getProject({ projectId: project.id })).status === 'paused', 'Duplicate did not stop locally');
  const { total } = (await f.service.completionReport({ projectId: project.id })).textUsage;
  assert.equal(calls, 2);
  assert.deepEqual([total.httpAttempts, total.evidenceRounds, total.evidenceQueries, total.localPages, total.pageHits,
    total.paidEvidenceContinuations], [2, 2, 2, 1, 1, 1]);
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  const resumed = await until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    return current.status === 'paused' && current;
  }, 'Duplicate stop did not persist');
  assert.equal(calls, 2);
  assert.equal(resumed.issues.filter(issue => issue.category === 'semantic-evidence' && issue.code === 'TEXT_READING_STOP').length, 1);
  const inspect = createStore(path.join(f.root, 'data'));
  try {
    const task = inspect.tasks(project.id).find(task => task.role === 'translation');
    assert.equal(task.evidenceReplies.length, 1);
    assert.equal(task.textStop.reason, 'no-unread-page');
    assert.equal(task.localReadingReceipts[0].cached, true);
  } finally { inspect.close(); }
});

test('one offline provider buys two fewer cross-chapter title lookups and still reads a new clue', async t => {
  const titleSource = 'The Warden speaks for the harbor.';
  const titleTranslation = '本守望者代港口发言。';
  const title = '本守望者';
  const clueSource = 'The lantern flashes twice to signal the hidden gate.';
  const clueTranslation = '灯闪两下就是开启暗门的信号。';
  const first = 'The Warden is here to welcome you at the gate by the old harbor.';
  const second = 'The Warden will return before the watch changes at the second bell.';
  const novel = 'Did you see the lantern signal while you were climbing the stairs?';
  const targets = [first, second, novel];
  const materialByTarget = new Map([
    [first, { source: titleSource, translation: titleTranslation, answer: '本守望者来旧港大门迎接你。' }],
    [second, { source: titleSource, translation: titleTranslation, answer: '第二声钟响换岗前，本守望者会回来。' }],
    [novel, { source: clueSource, translation: clueTranslation, answer: '上楼时看到开启暗门的灯光信号了吗？' }],
  ]);
  const chapter = lines => ({ events: [null, ...lines.map(source => ({ pages: [{ list: [
    { code: 101, indent: 0, parameters: ['', 0, 0, 2, '\\N[1]'] },
    { code: 401, indent: 0, parameters: [source] }, { code: 0, indent: 0, parameters: [] },
  ] }] }))] });
  const makeNativeWorker = () => makeWorker({ pythonPath: process.env.PINHAO_PYTHON ?? 'python', workerPath: path.resolve('adapters/python/worker.py'),
    toolkitPath: path.resolve('kits/workbench-tutorial/toolkit') });
  const sends = [];
  const provider = async ({ role, wire, prompt }) => {
    assert.equal(role, 'translation');
    const { units, referenceOnly, evidenceResults = [], evidenceHistory = [] } = wire.payload;
    assert.equal(units.length, 1, 'Chapter events are separate translation batches');
    const [target] = units, material = materialByTarget.get(target.source);
    assert.ok(material, `Unexpected target: ${target.source}`);
    const cards = JSON.parse(prompt.match(/【本批人物用语依据，只读】\r?\n[^\r\n]+\r?\n([^\r\n]+)/u)?.[1] ?? '[]');
    const card = cards.find(item => item.属性 === 'self-reference' && item.用语 === title && item.引文 === 'The Warden' && item.译文 === title);
    const reference = referenceOnly.find(unit => unit.source === material.source && unit.currentTranslation === material.translation);
    const page = evidenceResults.find(answer => answer.query.text === material.source);
    const query = !(material.source === titleSource && card) && !reference;
    sends.push({ targetId: target.id, card: Boolean(card), query, continuation: Boolean(page) });
    assert.equal(evidenceHistory.length, 0);
    if (page) {
      assert.equal(evidenceResults.length, 1);
      assert.deepEqual(page.returnedIds, [reference?.id]);
      assert.deepEqual(page.readRanges, [[0, 1]]);
      assert.equal(page.nextOffset, null);
    }
    if (query) return { evidenceRequests: [{ query: { text: material.source, offset: 0, limit: 1 }, reason: 'Resolve the missing chapter evidence' }] };
    return { records: [{ id: target.id, translation: material.answer }] };
  };
  const totals = ({ evidenceQueries, paidEvidenceContinuations, httpAttempts, localPages, pageHits }) =>
    [evidenceQueries, paidEvidenceContinuations, httpAttempts, localPages, pageHits];
  const runs = [];
  for (const enabled of [false, true]) {
    const before = sends.length;
    const f = await fixture(t, { concurrency: 1, strict: true, capacity: { maxOutputTokens: 320 }, worker: makeNativeWorker(), provider });
    await Promise.all(['data', 'js'].map(dir => mkdir(path.join(f.gameDir, dir))));
    await Promise.all(Object.entries({
      'js/rmmz_core.js': "var Utils = { RPGMAKER_VERSION: '1.0' };\n", 'js/plugins.js': 'var $plugins = [];\n',
      'Game.exe': 'Synthetic fixture launcher, never executed', 'data/System.json': JSON.stringify({ gameTitle: 'Neutral Lantern' }),
      'data/Actors.json': JSON.stringify([null, { id: 1, name: 'Ari' }]),
      'data/Map001.json': JSON.stringify(chapter([titleSource, clueSource, first])),
      'data/Map002.json': JSON.stringify(chapter([second])),
      'data/Map003.json': JSON.stringify(chapter([novel])),
    }).map(([file, contents]) => writeFile(path.join(f.gameDir, file), contents)));
    const { id: projectId, workspaceDir, status, lastError } = await f.service.createProject({ gameDir: f.gameDir, sourceLanguage: 'en' });
    assert.equal(status, 'ready', lastError);
    const { units } = await f.service.listText({ projectId });
    const bySource = new Map(units.map(unit => [unit.source, unit]));
    for (const unit of units.filter(unit => !targets.includes(unit.source))) {
      const translation = unit.source === titleSource ? titleTranslation : unit.source === clueSource ? clueTranslation : unit.source;
      await f.service.saveText({ projectId, unitId: unit.id, expectedRevision: unit.revision, translation, action: 'confirm' });
    }
    const { id: unitId } = bySource.get(titleSource);
    const { revision } = await f.service.readVoiceMemory({ projectId });
    const created = await f.service.changeVoiceMemory({ projectId, expectedRevision: revision, action: 'create',
      claim: { kind: 'role', facet: 'self-reference', value: title, scope: { type: 'project' },
        evidence: [{ unitId, start: 0, end: 'The Warden'.length, translationStart: 0, translationEnd: title.length }] } });
    assert.equal(created.cards.find(card => card.facet === 'self-reference').state, 'candidate');
    if (enabled) await f.service.changeVoiceMemory({ projectId, expectedRevision: created.revision, action: 'confirm',
      cardId: created.cards.find(card => card.facet === 'self-reference').id });

    await f.service.startProject({ projectId, mode: 'translation' });
    await until(async () => {
      const project = await f.service.getProject({ projectId });
      if (['paused', 'failed'].includes(project.status)) throw new Error(`Evidence comparison paused: ${project.lastError} ${JSON.stringify(sends.slice(before))}`);
      return project.status === 'completed';
    }, 'Evidence comparison did not complete');
    const accepted = (await f.service.listText({ projectId })).units;
    const live = (await f.service.completionReport({ projectId })).textUsage;
    assert.equal(live.basis, 'persistent-text-request-ledger');
    await f.service.close();

    const store = createStore(path.join(f.root, 'data'));
    try {
      assert.deepEqual(totals(store.textRequestUsage(projectId).total), totals(live.total));
      const { entries, evidenceComplete } = await loadTextRequestLedger(path.join(workspaceDir, 'requests'), { projectId });
      assert.equal(evidenceComplete, true);
      assert.equal(entries.length, sends.length - before);
      const measured = new Map();
      for (const source of targets) {
        const { id } = bySource.get(source);
        const material = materialByTarget.get(source), actual = sends.slice(before).filter(send => send.targetId === id);
        const [task, ...others] = store.tasks(projectId).filter(task => task.unitIds.includes(id));
        assert.equal(others.length, 0);
        assert.equal(task.status, 'succeeded');
        const expectedQueries = !enabled || source === novel ? 1 : 0;
        assert.deepEqual(actual.map(({ card, query, continuation }) => [card, query, continuation]),
          expectedQueries ? [[enabled, true, false], [enabled, false, true]] : [[true, false, false]]);
        assert.deepEqual(task.evidenceReplies?.map(reply => reply.query.text) ?? [], expectedQueries ? [material.source] : []);
        assert.deepEqual(task.storyReadingReceipts ?? [], [], 'Voice citation never becomes a story or relationship reading receipt');
        assert.equal(accepted.find(unit => unit.id === id).translation, material.answer);
        const durable = totals(store.textRequestUsage(projectId, task.logicalStepId).total);
        assert.deepEqual(durable, [expectedQueries, expectedQueries, actual.length, expectedQueries, 0]);
        const receipts = entries.filter(entry => entry.taskId === task.id);
        for (const entry of receipts) {
          assert.deepEqual(entry.targetUnitIds, [id]);
          assert.equal(Object.values(entry.sends).filter(send => send.dispatched || send.headers).length, 1);
        }
        assert.deepEqual(receipts.map(entry => [entry.evidenceQueries ?? 0, Number(Boolean(entry.evidenceContinuation))]).sort(),
          actual.map(send => [Number(send.query), Number(send.continuation)]).sort());
        measured.set(source, durable);
      }
      assert.deepEqual(totals(live.total), [enabled ? 1 : 3, enabled ? 1 : 3, sends.length - before, enabled ? 1 : 3, 0]);
      runs.push(measured);
    } finally { store.close(); }
  }
  const titleTotals = runs.map(run => [0, 1].map(metric => run.get(first)[metric] + run.get(second)[metric]));
  const clueTotals = runs.map(run => run.get(novel).slice(0, 2));
  assert.deepEqual(titleTotals, [[2, 2], [0, 0]]);
  assert.deepEqual(clueTotals, [[1, 1], [1, 1]]);
  t.diagnostic('Recurring title: evidenceQueries 2→0, paidEvidenceContinuations 2→0. New clue: both 1→1. Total actual sends 6→4.');
});

test('a search that changes during native validation requeues its translation without replacing the logical step', async t => {
  const units = rows(1), worker = fixtureWorker(units);
  const source = 'Captain example', observedTotals = [];
  let samples = 0, targetId;
  const f = await fixture(t, {
    units,
    worker: async (command, args) => {
      if (command === 'build' && ++samples === 1) {
        const db = createStore(path.join(f.root, 'data'));
        try {
          const added = { id: 'new-evidence', legacyId: 'new-evidence', source, sourceHash: sha256(source), translation: '船长',
            notes: '', revision: 0, status: 'translated', kind: 'dialogue', tokens: [], context: { file: 'extra.json' } };
          db.putUnit(args.projectId, added, 1); db.addRevision(args.projectId, added);
        } finally { db.close(); }
      }
      return worker(command, args);
    },
    provider: async ({ wire: { payload } }) => {
      targetId = payload.units[0].id;
      const answer = payload.evidenceResults?.at(-1);
      if (!answer) return { evidenceRequests: [{ query: { text: source } }] };
      observedTotals.push(answer.total);
      return { records: [{ id: targetId, translation: answer.total ? '新依据下的译文' : '旧依据下的译文' }],
        ...(answer.total ? { semanticDecisions: [{ id: 'captain', entity: 'Captain', sense: 'A title found in the new text',
          scope: { unitIds: [targetId] }, evidenceIds: [targetId, ...answer.returnedIds] }] } : {}) };
    },
  });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await until(async () => (await f.service.getProject({ projectId: project.id })).status === 'completed', 'Evidence refresh did not finish', 5000);
  assert.deepEqual(observedTotals, [0, 1]);
  const db = createStore(path.join(f.root, 'data'));
  try {
    const [task, ...otherTasks] = db.tasks(project.id).filter(task => task.role === 'translation');
    assert.equal(otherTasks.length, 0);
    assert.equal(db.textRequestUsage(project.id, task.logicalStepId).total.httpAttempts, 4);
    const target = db.unit(project.id, targetId);
    assert.deepEqual([target.translation, target.revision, target.status], ['新依据下的译文', 1, 'translated']);
    assert.equal(db.revision(project.id, targetId, 1).translation, target.translation);
    assert.deepEqual(db.one('projects', project.id).semanticPreparation.decisions[0].evidenceIds, [targetId, 'new-evidence']);
  } finally { db.close(); }
});

test('three no-progress readings persist stop, EOF and cursor across service restart with zero new sends', async t => {
  let calls = 0;
  const units = rows(1).map(unit => ({ ...unit, context: { ...unit.context, evidence: ['neutral material'] } }));
  const provider = async ({ connection, wire }) => {
    const unitId = wire.payload.units[0].id;
    if (connection.model === 'neutral-replacement') {
      calls++;
      assert.ok(wire.payload.evidenceHistory.some(answer => answer.query.term === 'absent-word-3' && answer.total === 0));
      assert.ok(wire.payload.evidenceResults.some(answer => answer.query.term === 'absent-word-4' && answer.total === 0));
      return { records: [{ id: unitId, translation: '沿用补查结果后的译文' }] };
    }
    const query = calls++ ? { term: `absent-word-${calls}`, offset: 0, limit: 8 } : { evidence: { unitId, section: 'evidence' } };
    return { readingNotes: `Reworded note ${calls}`, evidenceRequests: [{ query, reason: 'neutral request' }] };
  };
  const f = await fixture(t, { units, provider });
  const settings = defaultSettings();
  settings.connection.model = 'neutral-fixture';
  settings.textRequestBudget.maxActualSends = 4;
  await f.service.saveSettings(settings);
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const waitPaused = service => until(async () => (await service.getProject({ projectId: project.id })).status === 'paused', 'Reading did not stop');
  await f.service.startProject({ projectId: project.id, mode: 'translation' }); await waitPaused(f.service);
  const readTask = () => {
    const db = createStore(path.join(f.root, 'data'));
    try { return db.tasks(project.id).find(task => task.role === 'translation' && task.status === 'paused'); }
    finally { db.close(); }
  };
  const before = readTask();
  assert.equal(calls, 4);
  assert.equal(before.readNoProgress, 3);
  assert.equal(before.textStop.reason, 'no-progress-limit');
  assert.ok(Object.values(before.readingCheckpoint.scopes).some(scope => scope.eof && scope.ranges[0]?.[1] === 1));
  await f.service.close();
  const reopened = await createService({ dataDir: path.join(f.root, 'data'), worker: fixtureWorker(units), provider, scriptTools: null, secrets });
  f.beforeCleanup.push(() => reopened.close());
  await reopened.startProject({ projectId: project.id, mode: 'translation' }); await waitPaused(reopened);
  const after = readTask();
  assert.equal(calls, 4);
  assert.equal(after.logicalStepId, before.logicalStepId);
  assert.equal(after.readNoProgress, 3);
  assert.deepEqual(after.readingCheckpoint, before.readingCheckpoint);
  assert.deepEqual(after.pendingEvidencePage, before.pendingEvidencePage);

  settings.connection.model = 'neutral-replacement';
  await reopened.saveSettings(settings);
  await reopened.startProject({ projectId: project.id, mode: 'translation' }); await waitPaused(reopened);
  assert.equal(calls, 4);
  const capped = readTask();
  assert.equal(capped.logicalStepId, before.logicalStepId);
  assert.equal(capped.textStop.code, 'TEXT_REQUEST_BUDGET_STOP');
  assert.equal(capped.readNoProgress, 0);
  assert.deepEqual(capped.evidenceReplies, before.evidenceReplies);
  assert.deepEqual(capped.readingCheckpoint, before.readingCheckpoint);
  assert.deepEqual(capped.pendingEvidencePage, before.pendingEvidencePage);

  settings.textRequestBudget.maxActualSends = 5;
  await reopened.saveSettings(settings);
  await reopened.startProject({ projectId: project.id, mode: 'translation', allowTextBudgetIncrease: ['maxActualSends'] });
  await until(async () => (await reopened.getProject({ projectId: project.id })).status === 'completed', 'Replacement did not resume', 5000);
  assert.equal(calls, 5);
  const final = (await reopened.listText({ projectId: project.id })).units[0];
  assert.equal(final.translation, '沿用补查结果后的译文');
});

test('same cap restart sends zero and a larger cap delivers the staged page before reading the next range', async t => {
  const spans = [], units = rows(1).map(unit => ({ ...unit, context: { ...unit.context, evidence: ['first', 'second', 'third', 'fourth'] } }));
  let calls = 0;
  const provider = async ({ wire }) => {
    calls++;
    const unit = wire.payload.units[0], answer = wire.payload.evidenceResults?.at(-1);
    if (answer?.rawEvidence) spans.push(answer.readRanges[0]);
    if (answer?.nextOffset === null) return { records: [{ id: unit.id, translation: '已确认文字' }] };
    return { evidenceRequests: [{ query: { evidence: { unitId: unit.id, section: 'evidence' }, offset: answer?.nextOffset ?? 0, limit: 2 } }] };
  };
  const f = await fixture(t, { units, provider });
  const options = defaultSettings();
  options.connection.model = 'neutral-fixture'; options.textRequestBudget.maxActualSends = 1;
  await f.service.saveSettings(options);
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const waitStatus = (service, status) => until(async () => (await service.getProject({ projectId: project.id })).status === status, `Expected ${status}`);
  await f.service.startProject({ projectId: project.id, mode: 'translation' }); await waitStatus(f.service, 'paused');
  assert.equal(calls, 1); assert.deepEqual(spans, []);
  const inspect = createStore(path.join(f.root, 'data'));
  f.beforeCleanup.push(() => inspect.close());
  const before = inspect.tasks(project.id).find(task => task.role === 'translation');
  assert.deepEqual(before.pendingEvidencePage.answers[0].readRanges, [[0, 2]]);
  await f.service.close();
  const reopened = await createService({ dataDir: path.join(f.root, 'data'), worker: fixtureWorker(units), provider, scriptTools: null, secrets });
  f.beforeCleanup.push(() => reopened.close());
  await reopened.startProject({ projectId: project.id, mode: 'translation' }); await waitStatus(reopened, 'paused');
  assert.equal(calls, 1);
  options.connection.model = 'neutral-second-model'; options.textRequestBudget.maxActualSends = 3;
  await reopened.saveSettings(options);
  await reopened.startProject({ projectId: project.id, mode: 'translation', allowTextBudgetIncrease: ['maxActualSends'] }); await waitStatus(reopened, 'completed');
  assert.equal(calls, 3);
  assert.deepEqual(spans, [[0, 2], [2, 4]]);
  assert.equal(inspect.tasks(project.id).find(task => task.status === 'succeeded').logicalStepId, before.logicalStepId);
});

test('process termination preserves accepted A and resumes B exactly once without A in the retry prompt', async t => {
  const units = rows(2, 2);
  const f = await fixture(t, { units, configure: false });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.close();
  const dataDir = path.join(f.root, 'data');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { mkdir } from 'node:fs/promises';
    import { createService, defaultSettings } from ${JSON.stringify(import.meta.resolve('./service.mjs'))};
    ${fixtureWorker}
    const units = ${JSON.stringify(units)};
    const [dataDir, projectId] = process.argv.slice(1);
    const service = await createService({ dataDir, worker: fixtureWorker(units), scriptTools: null, provider: async ({ wire }) => {
      process.send(wire.payload.units.map(unit => unit.id));
      return { records: [{ id: wire.payload.units[0].id, translation: '唯一的已接纳文字' }] };
    } });
    const settings = defaultSettings();
    settings.connection.model = 'neutral-fixture'; settings.textRequestBudget.maxActualSends = 1;
    await service.saveSettings(settings);
    await service.startProject({ projectId, mode: 'translation' });
    const timer = setInterval(async () => {
      if ((await service.getProject({ projectId })).status === 'paused') { clearInterval(timer); process.send('ready-to-kill'); }
    }, 20);
    process.on('message', () => {});
  `, dataDir, project.id], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const stopped = once(child, 'exit');
  f.beforeCleanup.push(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await stopped; });
  const firstTargets = [];
  let readyToKill = false;
  child.on('message', message => {
    if (Array.isArray(message)) firstTargets.push(...message);
    else if (message === 'ready-to-kill') readyToKill = true;
  });
  await until(() => readyToKill, 'The child did not persist its accepted target before the cut', 15000);
  child.kill('SIGKILL'); await stopped;
  assert.equal(firstTargets.length, 2);

  const resumedCalls = [];
  const reopened = await createService({ dataDir, worker: fixtureWorker(units), scriptTools: null, provider: async ({ wire, prompt }) => {
    resumedCalls.push({ ids: wire.payload.units.map(unit => unit.id), references: wire.payload.referenceOnly.map(unit => unit.id), prompt });
    return { records: wire.payload.units.map(unit => ({ id: unit.id, translation: '续交文字' })) };
  } });
  f.beforeCleanup.push(() => reopened.close());
  const before = await reopened.listText({ projectId: project.id });
  const a = before.units.find(unit => unit.status === 'translated'), b = before.units.find(unit => unit.status === 'pending');
  assert.equal(a.translation, '唯一的已接纳文字');
  await reopened.startProject({ projectId: project.id, mode: 'translation' });
  await until(async () => (await reopened.getProject({ projectId: project.id })).status === 'paused', 'Original budget did not remain capped');
  assert.deepEqual(resumedCalls, []);
  const raised = defaultSettings();
  raised.connection.model = 'neutral-updated-model'; raised.textRequestBudget.maxActualSends = 2;
  await reopened.saveSettings(raised);
  await reopened.startProject({ projectId: project.id, mode: 'translation', allowTextBudgetIncrease: ['maxActualSends'] });
  await until(async () => (await reopened.getProject({ projectId: project.id })).status === 'completed', 'B did not finish after raising the budget');
  assert.deepEqual(resumedCalls.map(call => call.ids), [[b.id]]);
  assert.equal(resumedCalls[0].references.includes(a.id), false);
  assert.doesNotMatch(resumedCalls[0].prompt, /唯一的已接纳文字/);
  const done = await reopened.listText({ projectId: project.id });
  assert.equal(done.units.find(unit => unit.id === a.id).revision, a.revision);
  assert.equal(done.units.find(unit => unit.id === b.id).translation, '续交文字');
  assert.equal((await reopened.completionReport({ projectId: project.id })).textUsage.total.httpAttempts, 2);
});

for (const strict of [false, true]) test(`a stalled reading batch follows local failure policy with strict=${strict} without repeating the stalled request`, async t => {
  let failingCalls = 0, siblingFinished = false, enterSibling;
  const siblingEntered = new Promise(resolve => { enterSibling = resolve; });
  // Fit one neutral scene, not two, so the native sample and delayed sibling use distinct requests.
  const f = await fixture(t, { units: rows(48, 16), capacity: { maxOutputTokens: 480 }, strict, provider: async ({ wire, signal }) => {
    const payload = wire.payload;
    if (payload.units.some(unit => unit.source === 'Neutral line 16.')) {
      failingCalls++; await siblingEntered;
      throw Object.assign(new Error('Neutral reading did not discover additional material'), { code: 'READ_NO_PROGRESS' });
    }
    if (payload.units.some(unit => unit.source === 'Neutral line 32.')) {
      enterSibling(); await sleep(60); signal.throwIfAborted(); siblingFinished = true;
    }
    return { records: payload.units.map(unit => ({ id: unit.id, translation: `已保存 ${unit.source}` })) };
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  const terminal = await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    return ['paused', 'completed'].includes(current.status) && current; }, 'Reading failure policy did not settle');
  assert.equal(failingCalls, 1, 'A stalled reading batch is not bought again within this window');
  assert.equal(terminal.status, strict ? 'paused' : 'completed');
  const accepted = (await f.service.listText({ projectId: project.id })).units.filter(unit => unit.status === 'translated');
  assert.ok(accepted.some(unit => unit.source === 'Neutral line 0.'), 'Already accepted native-sample text stays saved');
  if (!strict) {
    assert.equal(siblingFinished, true, 'An independent in-flight batch is not cancelled by local reading stagnation');
    assert.ok(accepted.some(unit => unit.source === 'Neutral line 32.'));
    assert.equal(terminal.skipped, 16);
  } else assert.equal(terminal.stage, '等待重试');
});

test('model edits bind captured revisions while candidates stay provisional and a manual edit wins', async t => {
  let release, consistencyEntered = false;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, { units: rows(3, 1), provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}`, notes: '' })) };
    if (payload.reviewScope?.stage === 'consistency') { consistencyEntered = true; await gate; return review(payload); }
    const problem = payload.units.find(unit => unit.source === 'Neutral line 2.');
    const result = review(payload, payload.units.filter(unit => unit !== problem && !unit.currentTranslation.startsWith('人工')).map(unit => ({ id: unit.id,
      expectedRevision: 0, translation: `候选 ${unit.currentTranslation}`, notes: '' })));
    if (problem) result.review.issues.push({ unitId: problem.id, kind: 'needs_evidence', resolution: 'open', message: 'A specific unresolved pronoun needs checking, not a whole-game consistency pass.' });
    return result;
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await f.service.startProject({ projectId: project.id });
  await until(() => consistencyEntered, 'Consistency stage did not start');
  const before = (await f.service.listText({ projectId: project.id })).units;
  assert.ok(before.every(unit => unit.translation.startsWith('已翻译')));
  const scenePage = await f.service.listText({ projectId: project.id, filter: 'reviewed' });
  assert.equal(scenePage.total, 3);
  assert.ok(scenePage.units.filter(unit => unit.source !== 'Neutral line 2.').every(unit => unit.translation.startsWith('候选 已翻译')));
  assert.equal(scenePage.sceneReview.committed, false);
  assert.equal((await f.service.listText({ projectId: project.id, filter: 'proofread' })).total, 0);
  await f.service.saveText({ projectId: project.id, unitId: before[0].id, translation: '人工保留', notes: 'Manual fixture note', expectedRevision: before[0].revision });
  release();
  await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(`Unexpected pause: ${current.lastError}`);
    return current.status === 'completed'; }, 'Refreshed candidate round did not complete');
  const after = (await f.service.listText({ projectId: project.id })).units;
  assert.equal(after[0].translation, '人工保留'); assert.equal(after[0].notes, 'Manual fixture note');
  assert.ok(after[1].translation.startsWith('候选 已翻译'));
  const archive = await f.service.listText({ projectId: project.id, filter: 'reviewed', reviewRoundId: scenePage.sceneReview.roundId });
  assert.equal(archive.sceneReview.committed, true);
  assert.equal(archive.total, 3);
  assert.equal((await f.service.listText({ projectId: project.id, filter: 'proofread' })).total, 3);
});

test('review prompts refresh accepted reference text and historical questions after stage and manual changes', async t => {
  const consistency = [], scenes = [], issueReadsPerPage = [];
  const firstConsistency = Promise.withResolvers(), retryConsistency = Promise.withResolvers();
  t.after(() => { firstConsistency.resolve(); retryConsistency.resolve(); });
  let issueReads = 0;
  const sqliteAll = StatementSync.prototype.all;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    // Count the full issue reads in page assembly, separate from project planning and result display.
    if (this.sourceSQL === 'SELECT body FROM issues WHERE project_id=? ORDER BY rowid'
        && new Error().stack.includes('optionsForUnits')) issueReads++;
    return sqliteAll.apply(this, args);
  });
  const f = await fixture(t, { units: rows(3, 3), concurrency: 1, provider: async ({ role, wire }) => {
    const { payload } = wire;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `初稿 ${unit.source}` })) };
    issueReadsPerPage.push(issueReads);
    issueReads = 0;
    if (payload.reviewScope.stage === 'consistency') {
      const attempt = consistency.push(payload);
      if (attempt === 1) {
        await firstConsistency.promise;
        return review({ units: [] });
      }
      if (attempt === 2) await retryConsistency.promise;
      return review(payload);
    }
    scenes.push(payload);
    const question = payload.units.find(unit => unit.source === 'Neutral line 2.');
    const reference = payload.units.find(unit => unit.source === 'Neutral line 0.' && unit.currentTranslation.startsWith('初稿'));
    const result = review(payload, reference ? [{ id: reference.id, translation: '已接纳的场景参考' }] : []);
    if (question) result.review.issues.push({ unitId: question.id, kind: 'needs_evidence', resolution: 'open', message: '本轮待核对的疑点' });
    return result;
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const waitCompleted = () => until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return current.status === 'completed';
  }, 'The project did not complete');
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await waitCompleted();
  const [reference, , subject] = (await f.service.listText({ projectId: project.id })).units;
  const persisted = createStore(path.join(f.root, 'data'));
  f.beforeCleanup.push(() => persisted.close());
  const historical = { id: 'previous-question', unitId: subject.id, category: 'text-question', message: '前次留下的疑点' };
  const duplicate = { ...historical, id: 'previous-question-duplicate', category: 'review-evidence' };
  persisted.put('issues', historical, project.id);
  persisted.put('issues', duplicate, project.id);
  persisted.put('issues', { ...historical, id: 'unrelated-category', category: 'local-skip', message: '不属于校对疑点' }, project.id);

  await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
  await until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return consistency.length;
  }, 'The first consistency request did not start');
  const referenceText = payload => payload.referenceOnly.find(unit => unit.id === reference.id)?.currentTranslation;
  assert.equal(scenes[0].units.find(unit => unit.id === reference.id).currentTranslation, reference.translation);
  assert.equal(scenes[0].reviewScope.reason, historical.message);
  assert.equal(referenceText(consistency[0]), '已接纳的场景参考');
  assert.equal(consistency[0].reviewScope.reason, `本轮待核对的疑点；${historical.message}`);

  const acceptedScene = persisted.tasks(project.id).find(task => task.reviewStage === 'scene' && task.status === 'succeeded');
  const replacementText = '更新后的已接纳场景参考';
  persisted.putTask(project.id, { ...acceptedScene, candidateRecords: acceptedScene.candidateRecords.map(record => record.id === reference.id
    ? { ...record, translation: replacementText } : record) });
  const resolvedAt = new Date().toISOString();
  persisted.put('issues', { ...historical, resolvedAt }, project.id);
  persisted.put('issues', { ...duplicate, resolvedAt }, project.id);
  const replacement = { ...historical, id: 'new-question', message: '修订后仍需核对的疑点' };
  persisted.put('issues', replacement, project.id);
  firstConsistency.resolve();
  await until(() => consistency.length === 2, 'The consistency retry did not start');
  assert.equal(referenceText(consistency[1]), replacementText);
  assert.equal(consistency[1].reviewScope.reason, `本轮待核对的疑点；${replacement.message}`);

  const manual = await f.service.saveText({ projectId: project.id, unitId: reference.id,
    expectedRevision: reference.revision, translation: '手工更新后的参考' });
  await f.service.saveText({ projectId: project.id, unitId: subject.id,
    expectedRevision: subject.revision, translation: '手工更新后的核对目标' });
  retryConsistency.resolve();
  await waitCompleted();
  assert.equal(manual.revision, reference.revision + 1);
  assert.equal(consistency.length, 3);
  assert.equal(referenceText(consistency.at(-1)), manual.translation);
  assert.equal(consistency.at(-1).reviewScope.reason, `本轮待核对的疑点；${replacement.message}`);
  assert.deepEqual(issueReadsPerPage, Array(scenes.length + consistency.length).fill(1));
});

for (const invalid of ['unknown', 'duplicate']) test(`model revision binding still rejects ${invalid} edit IDs`, async t => {
  const f = await fixture(t, { units: rows(1), strict: true, provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}` })) };
    const edit = { id: invalid === 'unknown' ? 'unknown-model-id' : payload.units[0].id, expectedRevision: 0, translation: '不应接受的修改' };
    return review(payload, invalid === 'duplicate' ? [edit, { ...edit }] : [edit]);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await f.service.startProject({ projectId: project.id });
  await until(async () => (await f.service.getProject({ projectId: project.id })).status === 'paused', 'Invalid edit IDs were not rejected');
  const current = (await f.service.listText({ projectId: project.id })).units[0];
  assert.equal(current.translation, `已翻译 ${current.source}`);
  assert.equal(current.status, 'translated');
});

test('resuming an older scene round persists transport once without buying its saved candidate again', async t => {
  const units = rows(33), sceneTargets = [];
  const provider = async ({ role, wire }) => {
    assert.equal(role, 'proofreading');
    const payload = wire.payload;
    if (payload.reviewScope.stage === 'scene') sceneTargets.push(...payload.units.map(unit => unit.id));
    return review(payload);
  };
  const f = await fixture(t, { units, provider }), project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.close();
  const dataDir = path.join(f.root, 'data'), store = createStore(dataDir);
  let savedId, candidate, roundFile;
  try {
    const current = store.units(project.id).map((unit, position) => {
      const next = { ...unit, status: 'translated', translation: `已翻译 ${unit.source}` };
      store.putUnit(project.id, next, position); return next;
    });
    const original = store.one('projects', project.id);
    const round = createReviewRound({ projectId: project.id, id: 'legacy-round', units: current, targetIds: current.map(unit => unit.id),
      story: buildStoryContext(current), glossary: original.nameGlossary });
    delete round.scopeTransport;
    const scope = reviewScopes(round, 'scene')[0]; savedId = scope.unitIds[0];
    candidate = { id: savedId, translation: '已保存的场景修订', notes: '', expectedRevision: current[0].revision };
    roundFile = path.join(original.workspaceDir, 'rounds', round.id, '0.json');
    await mkdir(path.dirname(roundFile), { recursive: true }); await writeFile(roundFile, JSON.stringify(round));
    store.patchProject(project.id, { status: 'paused', runConfig: { mode: 'proofreading', targetLanguage: defaultSettings().targetLanguage, scopeUnitIds: current.map(unit => unit.id) },
      textRound: { id: round.id, path: roundFile, phase: 'scene', targetCount: 33 } });
    store.putTask(project.id, { id: 'saved-scene-task', projectId: project.id, role: 'proofreading', kind: 'review-scene',
      fingerprint: 'saved-scene-fingerprint', reviewRoundId: round.id, reviewStage: 'scene', reviewScopeId: scope.id,
      reviewScopeVersion: reviewScopeVersion(round, scope, [], 'scene'), reviewReadIds: scope.readIds, unitIds: scope.unitIds,
      input: [current[0]], status: 'succeeded', candidateRecords: [candidate], reviewChangedIds: [savedId], reviewCandidate: { issues: [] } });
  } finally { store.close(); }
  const service = await createService({ dataDir, worker: fixtureWorker(units), secrets, provider,
    technicalProvider: async () => ({ decision: 'native', selectedCandidateIds: [] }), scriptTools: null });
  f.beforeCleanup.push(() => service.close());
  await service.startProject({ projectId: project.id, mode: 'proofreading' });
  await until(async () => { const current = await service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(`Unexpected migrated pause: ${current.lastError}`);
    return current.status === 'completed'; }, 'Migrated review did not complete');
  assert.equal(sceneTargets.length, 32); assert.ok(!sceneTargets.includes(savedId));
  const final = (await service.listText({ projectId: project.id, limit: 100 })).units;
  assert.equal(final.find(unit => unit.id === savedId).translation, candidate.translation);
  assert.ok(final.every(unit => unit.status === 'proofread'));
  const inspect = createStore(dataDir);
  try {
    const pointer = inspect.one('projects', project.id).textRound;
    const persisted = JSON.parse(await readFile(pointer.path, 'utf8'));
    assert.equal(persisted.revision, 1); assert.equal(persisted.scopeTransport.pinned.scene.length, 1);
    assert.deepEqual(inspect.tasks(project.id).find(task => task.id === 'saved-scene-task').candidateRecords, [candidate]);
    assert.ok(!JSON.parse(await readFile(roundFile, 'utf8')).scopeTransport, 'The original frozen round remains unchanged');
  } finally { inspect.close(); }
});

test('continuation preserves paid partial consistency results without dispatching obsolete full-review tasks', async t => {
  const units = rows(4), f = await fixture(t, { units, provider: async () => { throw new Error('Obsolete full review must not call a model'); } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.close();
  const dataDir = path.join(f.root, 'data'), store = createStore(dataDir);
  let savedId;
  try {
    const current = store.units(project.id).map((unit, position) => {
      const row = { ...unit, status: 'translated', translation: `已翻译 ${unit.source}` };
      store.putUnit(project.id, row, position); return row;
    });
    const original = store.one('projects', project.id);
    const round = createReviewRound({ projectId: project.id, units: current, targetIds: current.map(unit => unit.id),
      story: buildStoryContext(current), glossary: { entries: [] } });
    round.stage = 'consistency'; savedId = current[0].id;
    for (const scope of reviewScopes(round, 'scene')) store.putTask(project.id, {
      id: `scene-${scope.id}`, projectId: project.id, role: 'proofreading', kind: 'review-scene', fingerprint: `scene-${scope.id}`,
      status: 'succeeded', reviewRoundId: round.id, reviewStage: 'scene', reviewScopeId: scope.id,
      reviewReadIds: scope.readIds, reviewScopeVersion: reviewScopeVersion(round, scope, [], 'scene'), unitIds: scope.unitIds,
      candidateRecords: current.filter(unit => scope.unitIds.includes(unit.id)).map(({ id, translation, notes }) => ({ id, translation, notes })), reviewChangedIds: [],
    });
    for (const [index, ids] of [current.slice(0, 2), current.slice(2)].entries()) {
      const scope = { id: `old-person-${index}`, unitIds: ids.map(unit => unit.id), readIds: ids.map(unit => unit.id) };
      store.putTask(project.id, { id: `old-${index}`, projectId: project.id, role: 'proofreading', kind: 'review-consistency',
        fingerprint: `old-${index}`, status: 'queued', attempts: index ? 0 : 1, input: ids,
        reviewRoundId: round.id, reviewStage: 'consistency', reviewScopeId: scope.id, reviewReadIds: scope.readIds,
        reviewScopeVersion: reviewScopeVersion(round, scope, [], 'consistency'), unitIds: scope.unitIds,
        candidateRecords: index ? [] : [{ id: savedId, translation: '已付费且已验证的局部修订', notes: '保留付费成果' }],
        reviewedUnitIds: index ? [] : [savedId], reviewChangedIds: index ? [] : [savedId],
      });
    }
    const file = path.join(original.workspaceDir, 'rounds', round.id, '0.json');
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(round));
    store.patchProject(project.id, { status: 'paused', runConfig: { mode: 'proofreading', targetLanguage: defaultSettings().targetLanguage, scopeUnitIds: current.map(unit => unit.id) },
      textRound: { id: round.id, path: file, phase: 'consistency', targetCount: 4 } });
  } finally { store.close(); }
  let calls = 0;
  const service = await createService({ dataDir, worker: fixtureWorker(units), secrets,
    provider: async () => { calls++; throw new Error('No additional review is needed'); },
    technicalProvider: async () => ({ decision: 'native', selectedCandidateIds: [] }), scriptTools: null });
  f.beforeCleanup.push(() => service.close());
  await service.startProject({ projectId: project.id, mode: 'proofreading' });
  await until(async () => { const detail = await service.getProject({ projectId: project.id });
    if (detail.status === 'paused') throw new Error(detail.lastError);
    return detail.status === 'completed'; }, 'Paid continuation did not finish');
  const final = (await service.listText({ projectId: project.id })).units;
  assert.equal(calls, 0); assert.ok(final.every(unit => unit.status === 'proofread'));
  assert.equal(final.find(unit => unit.id === savedId).translation, '已付费且已验证的局部修订');
  assert.equal(final.find(unit => unit.id === savedId).notes, '保留付费成果');
  const inspect = createStore(dataDir);
  try {
    assert.equal(inspect.one('tasks', 'old-0').status, 'paused');
    assert.equal(inspect.one('tasks', 'old-0').candidateRecords.length, 1);
    assert.equal(inspect.one('tasks', 'old-1').status, 'stale');
  } finally { inspect.close(); }
});

test('137-target review resumes its scene after process restart and commits both early and final page candidates', async t => {
  const units = rows(137, 137), resumedTargets = [], acceptedBeforePause = new Set();
  let gateEntered = false, resumed = false;
  const provider = async ({ role, wire, signal }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}`, notes: '' })) };
    if (payload.reviewScope?.stage === 'scene') {
      if (resumed) resumedTargets.push(...payload.units.map(unit => unit.id));
      if (!resumed && !gateEntered && !payload.units.some(unit => unit.source === 'Neutral line 0.')) {
        gateEntered = true;
        return new Promise((_resolve, reject) => { const abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort(); });
      }
      return review(payload, payload.units.map(unit => ({ id: unit.id, expectedRevision: unit.revision,
        translation: `修订 ${unit.currentTranslation}`, notes: 'Neutral page candidate' })));
    }
    return review(payload);
  };
  const f = await fixture(t, { units, provider, capacity: { maxOutputTokens: 1800 } }), project = await f.service.createProject({ gameDir: f.gameDir });
  await f.service.startProject({ projectId: project.id }); await until(() => gateEntered, 'The second transport page did not start');
  await until(async () => (await f.service.listText({ projectId: project.id, filter: 'reviewed' })).total, 'No receipt was saved before pause');
  const inspect = createStore(path.join(f.root, 'data'));
  try {
    const scene = inspect.tasks(project.id).filter(task => task.reviewStage === 'scene');
    const candidates = scene.flatMap(task => task.candidateRecords ?? []);
    assert.ok(candidates.length > 0 && candidates.length < units.length);
    candidates.forEach(record => acceptedBeforePause.add(record.id));
  } finally { inspect.close(); }
  assert.ok((await f.service.listText({ projectId: project.id })).units.every(unit => unit.translation.startsWith('已翻译')));
  await f.service.pauseProject({ projectId: project.id }); await f.service.close();
  resumed = true;
  const service = await createService({ dataDir: path.join(f.root, 'data'), worker: fixtureWorker(units), secrets, provider,
    technicalProvider: async () => ({ decision: 'native', selectedCandidateIds: [] }), scriptTools: null });
  f.beforeCleanup.push(() => service.close());
  await service.startProject({ projectId: project.id });
  await until(async () => { const current = await service.getProject({ projectId: project.id });
    if (current.status === 'paused') {
      const debug = createStore(path.join(f.root, 'data'));
      try { throw new Error(`Unexpected resumed pause: ${JSON.stringify({ error: current.lastError, tasks: debug.tasks(project.id).filter(task => task.error).map(task => ({ role: task.role, stage: task.reviewStage, error: task.error, response: task.responseSummary })) })}`); }
      finally { debug.close(); }
    }
    return current.status === 'completed'; }, 'The resumed full scope did not complete');
  assert.ok(resumedTargets.length > 0); assert.ok(resumedTargets.every(id => !acceptedBeforePause.has(id)), 'Persisted page candidates are not requested again');
  const final = (await service.listText({ projectId: project.id, limit: 200 })).units;
  assert.equal(final.length, 137); assert.equal(final[0].translation, '修订 已翻译 Neutral line 0.');
  assert.equal(final.at(-1).translation, '修订 已翻译 Neutral line 136.');
  assert.ok(final.every(unit => unit.status === 'proofread'));
});

test('review transport keeps a linked display group together and never splits a long semantic unit', async t => {
  const units = rows(40, 40), linkedLegacy = new Set(['neutral:10', 'neutral:25']);
  for (const row of units.filter(row => linkedLegacy.has(row.id))) { row.source = 'Shared neutral label'; row.context.syncGroup = 'same-display'; }
  units[39].source = 'A complete neutral paragraph. '.repeat(300);
  const requests = [];
  const f = await fixture(t, { units, capacity: { contextWindow: 65536, maxOutputTokens: 16384 }, provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `已翻译 ${unit.source}`, notes: '' })) };
    requests.push(payload);
    return review(payload, payload.units.map(unit => ({ id: unit.id, expectedRevision: unit.revision,
      translation: payload.reviewScope.stage === 'scene' ? `修订 ${unit.currentTranslation}` : unit.currentTranslation, notes: '' })));
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir }); await f.service.startProject({ projectId: project.id });
  await until(async () => { const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(`Unexpected linked-page pause: ${current.lastError}`);
    return current.status === 'completed'; }, 'Linked display review did not finish');
  for (const request of requests) {
    const linked = request.units.filter(unit => unit.source === 'Shared neutral label');
    if (linked.length) assert.equal(linked.length, 2);
    for (const row of request.units.filter(row => row.source.startsWith('A complete neutral paragraph.'))) assert.equal(row.source, units[39].source);
  }
  const current = (await f.service.listText({ projectId: project.id, limit: 100 })).units;
  const linked = current.filter(unit => linkedLegacy.has(unit.legacyId));
  assert.equal(linked.length, 2); assert.equal(new Set(linked.map(unit => unit.translation)).size, 1);
  assert.ok(linked[0].translation.startsWith('修订 已翻译'));
});

test('no product API is needed for external package handoff and neutral native standalone output', async t => {
  const worker = makeWorker({ pythonPath: 'python', workerPath: path.resolve('adapters/python/worker.py'),
    toolkitPath: path.resolve('kits/workbench-tutorial/toolkit') });
  let modelCalls = 0;
  const f = await fixture(t, { worker, configure: false, provider: async () => { modelCalls++; throw new Error('This path must not call an API'); } });
  await mkdir(path.join(f.gameDir, 'js'), { recursive: true }); await mkdir(path.join(f.gameDir, 'data'));
  await writeFile(path.join(f.gameDir, 'js/rmmz_core.js'), "var Utils = { RPGMAKER_VERSION: '1.0' };\n");
  await writeFile(path.join(f.gameDir, 'js/plugins.js'), 'var $plugins = [];\n');
  await writeFile(path.join(f.gameDir, 'Game.exe'), 'Neutral launcher fixture; not executable');
  await writeFile(path.join(f.gameDir, 'data/System.json'), JSON.stringify({ gameTitle: 'Neutral story', currencyUnit: 'Coin', elements: ['', 'Fire'], terms: { basic: ['Level'] } }));
  await writeFile(path.join(f.gameDir, 'data/Map001.json'), JSON.stringify({ displayName: 'Neutral inn', events: [null, { x: 0, y: 0, pages: [{ list: [
    { code: 101, indent: 0, parameters: ['', 0, 0, 2, 'Guide'] }, { code: 401, indent: 0, parameters: ['A complete neutral sentence.'] }, { code: 0, indent: 0, parameters: [] },
  ] }] }] }));
  const original = await readFile(path.join(f.gameDir, 'data/Map001.json'));
  const project = await f.service.createProject({ gameDir: f.gameDir }), exported = path.join(f.root, 'external.zip');
  await f.service.exportPackage({ projectId: project.id, filePath: exported });
  const outside = path.join(f.root, 'external-agent'); await worker('unzip', { filePath: exported, outputDir: outside });
  const editable = path.join(outside, 'editable/units.json'), returned = JSON.parse(await readFile(editable, 'utf8'));
  returned.forEach(record => { record.translation = `中文 ${record.translation}`; }); await writeFile(editable, JSON.stringify(returned));
  const incoming = path.join(f.root, 'returned.zip'); await worker('zip', { sourceDir: outside, filePath: incoming });
  const imported = await f.service.importPackage({ projectId: project.id, filePath: incoming });
  assert.equal(imported.accepted, returned.length); assert.equal((await f.service.importPackage({ projectId: project.id, filePath: incoming })).accepted, 0);
  const output = await f.service.buildProject({ projectId: project.id });
  const nativeMap = JSON.parse(await readFile(path.join(output.path, 'data/Map001.json'), 'utf8'));
  assert.equal(nativeMap.events[1].pages[0].list[1].parameters[0], '中文 A complete neutral sentence.');
  const reextracted = await worker('extract', { gameDir: output.path, workspaceDir: path.join(f.root, 'independent-reextract') });
  assert.ok(reextracted.units.some(unit => unit.source === '中文 A complete neutral sentence.'));
  assert.deepEqual(await readFile(path.join(f.gameDir, 'data/Map001.json')), original);
  assert.equal(modelCalls, 0); assert.ok((await readdir(output.path)).includes('Game.exe'));
});

for (const earlierPage of [false, true]) test(`resuming review revalidates a staged external reference with earlierPage=${earlierPage}`, async t => {
  const units = rows(34, 17), sentEvidence = [], resumedTargets = [];
  let externalId, targetId, scopeId, edited = false, checkedEarlierPage = false;
  const provider = async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `原先译文 ${unit.source}` })) };
    if (payload.units.some(unit => unit.id === targetId)) scopeId ??= payload.reviewScope.id;
    if (payload.reviewScope.id === scopeId) {
      if (earlierPage && !checkedEarlierPage) {
        checkedEarlierPage = true;
        return review({ units: payload.units.filter(unit => unit.id === targetId) }, [{ id: targetId, translation: '已接纳的早先校对' }]);
      }
      if (edited) resumedTargets.push(...payload.units.map(unit => unit.id));
      if (!payload.evidenceResults?.some(answer => answer.query?.ids?.includes(externalId))) {
        return { evidenceRequests: [{ query: { ids: [externalId] } }] };
      }
      if (edited) sentEvidence.push(payload.referenceOnly.find(unit => unit.id === externalId)?.currentTranslation);
    }
    return review(payload);
  };
  const f = await fixture(t, { units, provider, concurrency: 1 });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const waitStatus = status => until(async () => (await f.service.getProject({ projectId: project.id })).status === status, `Expected ${status}`);
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await waitStatus('completed');
  const translated = (await f.service.listText({ projectId: project.id, limit: 100 })).units;
  targetId = translated.find(unit => unit.source === 'Neutral line 0.').id;
  const external = translated.find(unit => unit.source === 'Neutral line 33.');
  externalId = external.id;
  const settings = defaultSettings();
  settings.connection.model = 'neutral-fixture'; settings.concurrency = 1;
  settings.textRequestBudget.maxActualSends = earlierPage ? 2 : 1;
  await f.service.saveSettings(settings);
  await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
  await waitStatus('paused');
  const inspect = createStore(path.join(f.root, 'data'));
  f.beforeCleanup.push(() => inspect.close());
  const paused = inspect.tasks(project.id).find(task => task.reviewStage === 'scene' && task.unitIds.includes(targetId));
  assert.equal(paused.reviewReadIds.includes(externalId), false);
  assert.equal(paused.pendingEvidencePage.units.find(unit => unit.id === externalId).translation, external.translation);
  if (earlierPage) assert.deepEqual(paused.reviewedUnitIds, [targetId]);

  const newTranslation = '人工改过的外部证据';
  await f.service.saveText({ projectId: project.id, unitId: externalId, expectedRevision: external.revision, translation: newTranslation });
  edited = true;
  settings.textRequestBudget.maxActualSends = earlierPage ? 4 : 3;
  await f.service.saveSettings(settings);
  await f.service.startProject({ projectId: project.id, mode: 'proofreading', allowTextBudgetIncrease: ['maxActualSends'] });
  await waitStatus('completed');
  assert.deepEqual(sentEvidence, [newTranslation]);
  if (earlierPage) {
    assert.ok(resumedTargets.length);
    assert.equal(resumedTargets.includes(targetId), false);
    const final = (await f.service.listText({ projectId: project.id, limit: 100 })).units.find(unit => unit.id === targetId);
    assert.equal(final.translation, '已接纳的早先校对');
  }
});

test('a completed review page cannot commit after external evidence changes during a sibling review', async t => {
  const units = rows(34, 17), release = Promise.withResolvers(), reads = [];
  t.after(() => release.resolve());
  let externalId, targetId, siblingStarted = false, edited = false;
  const f = await fixture(t, { units, concurrency: 1, provider: async ({ role, wire }) => {
    const payload = wire.payload;
    if (role === 'translation') return { records: payload.units.map(unit => ({ id: unit.id, translation: `初稿 ${unit.source}` })) };
    if (payload.units.some(unit => unit.id === targetId)) {
      const hasReply = payload.evidenceResults?.some(answer => answer.query?.ids?.includes(externalId));
      const evidence = hasReply && payload.referenceOnly.find(unit => unit.id === externalId)?.currentTranslation;
      if (!evidence) return { evidenceRequests: [{ query: { ids: [externalId] } }] };
      reads.push(evidence);
      return review(payload, [{ id: targetId, translation: edited ? '读取新证据后的校对' : '读取旧证据后的校对' }]);
    }
    if (payload.units.some(unit => unit.id === externalId) && !siblingStarted) {
      siblingStarted = true;
      await release.promise;
    }
    return review(payload);
  } });
  const project = await f.service.createProject({ gameDir: f.gameDir });
  const waitCompleted = () => until(async () => {
    const current = await f.service.getProject({ projectId: project.id });
    if (current.status === 'paused') throw new Error(current.lastError);
    return current.status === 'completed';
  }, 'Expected a completed project');
  await f.service.startProject({ projectId: project.id, mode: 'translation' });
  await waitCompleted();
  const translated = (await f.service.listText({ projectId: project.id, limit: 100 })).units;
  targetId = translated.find(unit => unit.source === 'Neutral line 0.').id;
  const external = translated.find(unit => unit.source === 'Neutral line 33.');
  externalId = external.id;

  await f.service.startProject({ projectId: project.id, mode: 'proofreading' });
  await until(() => siblingStarted, 'The sibling review did not start');
  const inspect = createStore(path.join(f.root, 'data'));
  f.beforeCleanup.push(() => inspect.close());
  const complete = inspect.tasks(project.id).find(task => task.reviewStage === 'scene' && task.unitIds.includes(targetId));
  assert.equal(complete.status, 'succeeded');
  assert.equal(complete.reviewReadIds.includes(externalId), false);
  assert.ok(Object.values(complete.candidateReadBindings).some(binding => binding.evidence.some(receipt => receipt.id === externalId)));
  const next = '人工改过的新外部证据';
  await f.service.saveText({ projectId: project.id, unitId: externalId, expectedRevision: external.revision, translation: next });
  edited = true;
  release.resolve();
  await waitCompleted();
  const final = (await f.service.listText({ projectId: project.id, limit: 100 })).units.find(unit => unit.id === targetId);
  assert.equal(final.translation, '读取新证据后的校对');
  assert.deepEqual(reads, [external.translation, next]);
});
