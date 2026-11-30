import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { bindReviewPage, carryReviewCandidates, createReviewRound, currentReviewTasks, refreshReviewRound,
  reviewPageFreshness, reviewScopes, reviewScopeVersion } from './review-round.mjs';
import { PROMPT_VERSION } from './provider.mjs';
import { buildNativeSourceContext } from '../exchange/source-context.mjs';
import { sha256 } from '../exchange/index.mjs';
import { buildStoryContext } from '../exchange/story.mjs';
import { assertProjectDidNotStop } from './service-test-status.mjs';

const file = 'dialogue.json';
const original = 'Immutable synthetic scene';
const draft = '灯灭雨停后，谁也没有穿过空站台。';
const dialogue = (count, extra = () => ({})) => Array.from({ length: count }, (_, index) => {
  const { context, ...fields } = extra(index);
  return { id: `line-${index}`, kind: 'dialogue', tokens: [],
    source: `Nobody crossed the empty platform after the lanterns went out and the rain stopped ${String(index).padStart(3, '0')}.`,
    context: { file, event: 1, page: 0, command: index, ...context }, ...fields };
});
const review = (units, edits = [], nameReviews = []) => ({ review: { protocol: 'pinhao-review-1',
  reviewedIds: units.map(unit => unit.id), edits, nameReviews,
  issues: edits.map(edit => ({ unitId: edit.id, kind: 'correction', resolution: 'fixed', message: '复核原句后调整措辞。' })) } });
const amend = unit => ({ id: unit.id, translation: '雨停灯灭，空站台上无人经过。', notes: '本句已核对。' });

test('a new cross-scene syncGroup keeps the frozen page owner and all linked targets together', () => {
  const units = dialogue(24, index => ({ context: { event: index < 4 ? 1 : 2 } })).map(unit =>
    ({ ...unit, revision: 1, sourceHash: sha256(unit.source), translation: draft }));
  const round = createReviewRound({ projectId: 'fixture', units, targetIds: units.map(unit => unit.id), story: buildStoryContext(units) });
  const scene = reviewScopes(round, 'scene').find(scope => scope.unitIds.length === 20);
  const layout = { reviewRoundId: round.id, reviewScopeId: scene.id, logicalStepId: 'original-budget', textBudgetVersion: 1,
    reviewScenePages: [scene.unitIds.slice(0, 10), scene.unitIds.slice(10)].map(unitIds => ({ unitIds, readIds: [] })) };
  const linked = ['line-0', 'line-4', 'line-23'];
  const current = units.map(unit => linked.includes(unit.id) ? { ...unit, revision: 2, context: { ...unit.context, syncGroup: 'new-link' } } : unit);
  const refreshed = refreshReviewRound(round, current).round;
  const pages = reviewScopes(refreshed, 'scene', [layout]);
  assert.equal(pages.length, 2);
  assert.equal(new Set(pages.flatMap(page => page.unitIds)).size, units.length);
  assert.equal(pages.flatMap(page => page.unitIds).length, units.length);
  assert.ok(pages.every(page => page.reviewPage.logicalStepId === 'original-budget'));
  assert.ok(pages[0].unitIds.filter(id => linked.includes(id)).length === linked.length);
});

test('a second edit to a protected linked reference invalidates the sibling page receipt and transactional check', () => {
  const units = dialogue(6, index => index < 2 ? { context: { syncGroup: 'linked-btn' } } : {}).map(unit =>
    ({ ...unit, revision: 1, sourceHash: sha256(unit.source), translation: draft, status: 'translated' }));
  const initial = createReviewRound({ projectId: 'fixture', units, targetIds: units.map(unit => unit.id), story: buildStoryContext(units) });
  const [scene] = reviewScopes(initial, 'scene');
  const layout = { reviewRoundId: initial.id, reviewScopeId: scene.id, logicalStepId: 'original-budget', textBudgetVersion: 1,
    reviewScenePages: [scene.unitIds.slice(0, 3), scene.unitIds.slice(3)].map(unitIds => ({ unitIds, readIds: [] })) };
  const confirmed = { ...units[0], revision: 2, status: 'proofread', notes: '第一次定稿。', confirmation: { source: 'human' } };
  let live = [confirmed, ...units.slice(1)];
  const round = refreshReviewRound(initial, live).round;
  const scope = reviewScopes(round, 'scene', [layout])[0];
  assert.deepEqual(scope.readIds, []);
  assert.deepEqual(scope.protectedTargetIds, [confirmed.id]);
  assert.ok(scope.unitIds.includes(units[1].id) && !scope.unitIds.includes(confirmed.id));
  const version = reviewScopeVersion(round, scope, [], 'scene');
  const chosen = { id: units[1].id, revision: units[1].revision, sourceHash: units[1].sourceHash };
  const record = { id: chosen.id, translation: draft, notes: '旧根据。', requestId: 'sent', terminalValidated: true };
  const task = { id: 'child', reviewRoundId: round.id, reviewStage: 'scene', reviewScopeId: scope.id, reviewScopeVersion: version,
    promptVersion: PROMPT_VERSION, status: 'succeeded', unitIds: scope.unitIds, input: [chosen], candidateRecords: [record], reviewedUnitIds: [chosen.id],
    candidateReadBindings: { sent: { targets: [chosen], evidence: [] } } };
  task.reviewPageReceipts = [bindReviewPage(task, [units[1]], 'sent', { reviewedIds: [chosen.id] }, {
    allUnits: round.units, referenceIds: [confirmed.id], glossary: [], promptOptions: { terminologyHints: [] },
  })];
  const store = {
    one: () => ({ textRound: { id: round.id, phase: 'scene' } }),
    all: () => [],
    unit: (_, id) => live.find(unit => unit.id === id),
    unitsInSyncGroup: (_, group) => live.filter(unit => unit.context?.syncGroup === group),
  };
  const assertFresh = reviewPageFreshness(round, scope, new Map(round.units.map(unit => [unit.id, unit])), store);
  assert.doesNotThrow(assertFresh);
  assert.ok(currentReviewTasks(round, [layout, task], 'scene').includes(task));

  const human = { ...confirmed, revision: 3, notes: '第二次人工定稿。' };
  live = [human, ...units.slice(1)];
  const refreshed = refreshReviewRound(round, live).round;
  const [planned] = reviewScopes(refreshed, 'scene', [layout, task]);
  const refreshedVersion = reviewScopeVersion(refreshed, planned, [], 'scene');
  assert.notEqual(refreshedVersion, version);
  assert.throws(assertFresh, { code: 'PRESEND_STALE' });
  assert.ok(!currentReviewTasks(refreshed, [layout, task], 'scene').includes(task));
  const carried = carryReviewCandidates(refreshed, planned, task, live, refreshedVersion, { units: refreshed.units },
    prior => prior.candidateRecords, () => {}, round);
  assert.deepEqual(carried.candidateRecords, []);
  assert.deepEqual(refreshed.units.find(unit => unit.id === human.id), human);
  assert.ok(!planned.unitIds.includes(human.id));
});

async function until(read, label, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(10);
  }
  assert.fail(label);
}

async function fixture(t, { units, provider, concurrency = 8, seed, maxOutputTokens = 1400 }) {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-review-concurrency-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'data');
  const originalPath = path.join(gameDir, file), requests = [], arrivals = [], returns = [];
  let service, active = 0, peak = 0;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await mkdir(gameDir);
  await writeFile(originalPath, original);
  service = await createService({ dataDir, scriptTools: null, worker: async (command, args) => {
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
  }, provider: async ({ role, wire: { payload }, material, signal }) => {
    assert.equal(role, 'proofreading');
    if (payload.reviewScope.stage !== 'scene') return provider({ payload, units: payload.units, material, signal });
    const index = requests.push(payload) - 1, startedAt = performance.now();
    arrivals.push(startedAt);
    peak = Math.max(peak, ++active);
    try { return await provider({ payload, units: payload.units, material, index, signal }); }
    finally { active--; returns.push({ index, startedAt, finishedAt: performance.now() }); }
  } });
  await service.saveSettings({ ...defaultSettings(), concurrency,
    connection: { baseUrl: 'http://localhost:1/v1', model: 'local-review-concurrency', maxOutputTokens } });
  const { id: projectId } = await service.beginProject({ gameDir, sourceLanguage: 'en' });
  const getProject = () => service.getProject({ projectId });
  const reached = status => until(async () => {
    const project = await getProject();
    await assertProjectDidNotStop(service, project, `Synthetic project did not reach ${status}`);
    return project.status === status && !project.runtime.active && project;
  }, `Synthetic project did not reach ${status}`, 30_000);
  await reached('ready');
  const inspect = read => {
    const store = createStore(dataDir);
    try { return read(store); } finally { store.close(); }
  };
  inspect(store => store.transaction(projectId, () => {
    for (const [index, unit] of store.units(projectId).entries()) {
      const next = { ...unit, status: 'translated', revision: unit.revision + 1, translation: draft,
        translationLanguage: 'zh-Hans', ...seed?.(unit, index) };
      store.putUnit(projectId, next, index);
      store.addRevision(projectId, next);
    }
  }));
  return { service, projectId, requests, arrivals, returns, get peak() { return peak; }, getProject, inspect,
    start: () => service.startProject({ projectId, mode: 'proofreading' }),
    complete: async () => {
      const completed = await reached('completed');
      assert.equal(await readFile(originalPath, 'utf8'), original);
      return completed;
    },
    texts: () => inspect(store => store.units(projectId)),
    sceneTasks: () => inspect(store => store.tasks(projectId).filter(task => task.reviewStage === 'scene')),
    project: () => inspect(store => store.one('projects', projectId)) };
}

test('two paid shard layouts reconnect with both candidates and the combined hard cap', async t => {
  let initialConsistency = false;
  const f = await fixture(t, { units: dialogue(96, index => ({ context: { event: index < 48 ? 1 : 2 } })),
    provider: async ({ units, index, signal }) => {
      if (index === undefined) {
        initialConsistency = true;
        await new Promise((resolve, reject) => {
          const abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      const response = review(units, units.filter(unit => !unit.source.endsWith('000.')).map(amend));
      if (units.some(unit => unit.source.endsWith('000.'))) response.review.issues.push({
        unitId: units.find(unit => unit.source.endsWith('000.')).id, kind: 'needs_evidence', resolution: 'open', message: '暂留疑点。',
      });
      return response;
    } });
  await f.start();
  await until(() => initialConsistency, 'Both parents must settle their scene receipts first');
  await f.service.pauseProject({ projectId: f.projectId });
  await until(async () => (await f.getProject()).runtime.active === 0, 'Consistency pause did not drain');
  const layouts = f.sceneTasks().filter(task => task.reviewScenePages);
  assert.equal(layouts.length, 2);
  assert.ok(layouts.every(layout => layout.reviewScenePages.length >= 2));
  const owners = layouts.map(layout => layout.logicalStepId);
  const usage = () => f.inspect(store => owners.map(id => store.textRequestUsage(f.projectId, id).total.httpAttempts));
  const before = usage();
  assert.ok(before.every(attempts => attempts >= 2));
  const bridge = layouts.map(layout => layout.reviewScenePages.at(-1).unitIds.at(-1));
  const oldRequests = f.requests.length;
  const retained = owners.map(owner => {
    const paid = f.sceneTasks().filter(task => task.reviewPage?.logicalStepId === owner && task.status === 'succeeded');
    return paid.flatMap(task => task.reviewPageReceipts.filter(receipt => {
      const binding = task.candidateReadBindings[receipt.requestId];
      return ![...binding.targets.map(target => target.id), ...receipt.context.referenceIds].some(id => bridge.includes(id));
    }).flatMap(receipt => receipt.targets.map(target => target.id)));
  });
  assert.ok(retained.every(ids => ids.length > 0));
  f.inspect(store => store.transaction(f.projectId, () => {
    for (const id of bridge) {
      const unit = store.unit(f.projectId, id), revised = { ...unit, context: { ...unit.context, syncGroup: 'reconnected' }, revision: unit.revision + 1 };
      store.putUnit(f.projectId, revised);
      store.addRevision(f.projectId, revised);
    }
    const project = store.one('projects', f.projectId);
    // Each old parent alone would still admit another send.
    store.patchProject(f.projectId, { runConfig: { ...project.runConfig, textRequestBudget: { maxActualSends: Math.max(...before) + 1 } } });
  }));
  await f.start();
  await until(async () => {
    const project = await f.getProject();
    return project.status === 'paused' && !project.runtime.active;
  }, 'Merged scope did not stop at the combined cap');
  const stopped = f.sceneTasks().find(task => task.textStop?.reason === 'text-send-limit');
  assert.deepEqual(new Set(stopped?.parentLogicalStepIds), new Set(owners));
  assert.ok(bridge.every(id => stopped.unitIds.includes(id)));
  const reviewed = new Set((await f.service.listText({ projectId: f.projectId, filter: 'reviewed', limit: 200 })).units.map(unit => unit.id));
  assert.ok(retained.flat().every(id => reviewed.has(id)));
  assert.ok(bridge.every(id => !reviewed.has(id)));
  assert.deepEqual(usage(), before);
  assert.equal(f.requests.length, oldRequests);
});

function projection(f) {
  const sources = new Map(f.texts().map(unit => [unit.id, unit.source]));
  const tasks = f.sceneTasks().filter(task => task.status === 'succeeded');
  return {
    pages: tasks.flatMap(task => task.reviewPageReceipts.map(page => page.targets.map(target => sources.get(target.id)))),
    candidates: tasks.flatMap(task => task.candidateRecords.map(({ id, translation, notes }) => [sources.get(id), translation, notes])),
    issues: tasks.flatMap(task => task.reviewIssues.map(({ unitId, kind, resolution, message }) => [sources.get(unitId), kind, resolution, message])),
    reviewed: tasks.flatMap(task => task.reviewedUnitIds.map(id => sources.get(id))),
    finalized: f.texts().map(({ source, translation, notes, status }) => [source, translation, notes, status]),
  };
}

test('711-target tail overlaps exactly two pages and reverse returns merge in serial order', async t => {
  const linked = new Set([0, 37]), makeUnits = () => dialogue(711, index => linked.has(index)
    ? { context: { syncGroup: 'linked-display' } } : {});
  const secondReturned = Promise.withResolvers();
  const output = [];
  for (const concurrency of [1, 8]) {
    const f = await fixture(t, { units: makeUnits(), concurrency, provider: async ({ units }) => {
      const first = output[0]?.pages[0][0], second = output[0]?.pages[1][0];
      if (units.some(unit => unit.source === first)) await Promise.race([secondReturned.promise, delay(2_000)]);
      await delay(5);
      if (units.some(unit => unit.source === second)) secondReturned.resolve();
      return review(units, units.map(amend));
    } });
    await f.start();
    const completed = await f.complete();
    assert.equal(completed.proofread, 711);
    assert.deepEqual(completed.reviewRound.sceneProgress, { total: 711, reviewed: 711, skipped: 0 });
    assert.ok(f.requests.length > 32, 'Tail should be larger than the former fixed send cap');
    assert.equal(f.peak, Math.min(concurrency, 2));
    if (concurrency === 8) {
      assert.deepEqual(f.returns.slice(0, 2).map(({ index }) => f.requests[index].units.map(unit => unit.source)),
        [output[0].pages[1], output[0].pages[0]]);
      assert.ok(f.returns[1].startedAt < f.returns[0].finishedAt);
    }
    const linkedIds = new Set(f.texts().filter(unit => unit.context.syncGroup).map(unit => unit.id));
    assert.equal(linkedIds.size, 2);
    assert.deepEqual(f.requests.map(({ units }) => units.filter(unit => linkedIds.has(unit.id)).length).filter(Boolean), [2]);
    const requested = f.requests.flatMap(({ units }) => units.map(unit => unit.id));
    assert.equal(requested.length, 711);
    assert.equal(new Set(requested).size, 711);
    const result = projection(f);
    assert.deepEqual(Object.values(result).slice(1).map(rows => rows.length), [711, 711, 711, 711]);
    output.push(result);
  }
  for (const [field, rows] of Object.entries(output[0])) {
    assert.equal(output[1][field].length, rows.length, field);
    rows.forEach((row, index) => assert.deepEqual(output[1][field][index], row, `${field} row ${index + 1}`));
  }
  t.diagnostic('711 targets. Local provider return order starts 2, 1. Scene peak is 2 at concurrency=8 and 1 at concurrency=1.');
});

test('concurrent saveText invalidates the changed page and preserves the independent receipt and human final', async t => {
  const release = Promise.withResolvers(), finishTail = Promise.withResolvers();
  const f = await fixture(t, { units: dialogue(65), provider: async ({ units, index }) => {
    if (index < 2) await release.promise;
    if (index === 2) await finishTail.promise;
    return review(units, units.filter(unit => unit.currentTranslation === draft).map(amend));
  } });
  let manual, changed, retained;
  try {
    await f.start();
    await until(() => f.requests.length === 2, 'Two pages did not enter the provider together');
    const [left, right] = f.requests;
    const references = new Set((right.referenceOnly ?? []).map(unit => unit.id));
    const [toConfirm, toSave] = left.units.filter(unit => !references.has(unit.id));
    assert.ok(toConfirm && toSave, 'Choose inputs independent of the sibling page');
    const edit = (unit, action, translation) => f.service.saveText({ projectId: f.projectId, unitId: unit.id,
      expectedRevision: f.texts().find(row => row.id === unit.id).revision, action, translation, notes: '人工备注' });
    manual = await edit(toConfirm, 'confirm', '人工定稿保留。');
    changed = await edit(toSave, 'save', '人工插改后的译文。');
    retained = right.units.map(unit => unit.id);
    release.resolve();
    await until(async () => {
      const { units } = await f.service.listText({ projectId: f.projectId, filter: 'reviewed' });
      return retained.every(id => units.some(unit => unit.id === id && unit.translation === amend(unit).translation));
    }, 'Accepted sibling must appear in the reviewed view while the scene remains active');
  } finally { release.resolve(); finishTail.resolve(); }
  assert.equal((await f.complete()).proofread, 65);
  const sends = f.requests.flatMap(({ units }) => units);
  assert.equal(sends.filter(unit => unit.id === manual.id).length, 1);
  assert.deepEqual(sends.filter(unit => unit.id === changed.id).map(unit => unit.currentTranslation), [draft, changed.translation]);
  assert.ok(retained.every(id => sends.filter(unit => unit.id === id).length === 1), 'No repeat purchase of the unaffected sibling');
  assert.deepEqual(f.texts().find(unit => unit.id === manual.id), manual);
  assert.deepEqual(f.texts().filter(unit => unit.id === changed.id).map(({ translation, notes }) => [translation, notes]),
    [[changed.translation, changed.notes]]);
  assert.ok(f.texts().filter(unit => retained.includes(unit.id)).every(unit => unit.translation === amend(unit).translation));
  assert.ok(f.sceneTasks().filter(task => task.status === 'succeeded').some(task => task.reviewPageReceipts?.some(page =>
    retained.every(id => page.targets.some(target => target.id === id)))));
});

test('voice-memory change stays on a single lane and late wording cannot overwrite the new decision', async t => {
  const position = { basis: 'rpgmaker-event-command', locator: { file } };
  const voice = unit => buildNativeSourceContext({ origin: { engine: 'rpgmaker', carrier: file, member: file, objectKey: 'tail' },
    blockKey: 'tail', recordKey: unit.legacyId,
    speaker: { namespace: 'rpgmaker.explicit-speaker', key: 'Keeper', label: 'Keeper', scope: 'block' },
    facts: { origin: position, blockKey: position, recordKey: position,
      speaker: { basis: 'rpgmaker-explicit-speaker', locator: { file, slot: 'speaker' } } } }, sha256(original));
  const release = Promise.withResolvers(), cardReads = [];
  const obsolete = '不能采用的旧人物卡措辞。';
  const f = await fixture(t, { units: dialogue(39), seed: unit => ({ voiceSourceContext: voice(unit) }),
    provider: async ({ units, material, index }) => {
      if (index === undefined) return review(units);
      cardReads.push(material.voiceCards?.map(card => card.id) ?? []);
      if (index === 0) await release.promise;
      else await delay(5);
      return review(units, units.map(unit => index === 0 ? { id: unit.id, translation: obsolete } : amend(unit)));
    } });
  const [evidence] = f.texts();
  const human = await f.service.saveText({ projectId: f.projectId, unitId: evidence.id, expectedRevision: evidence.revision,
    action: 'confirm', translation: '人工确认的人物卡依据。' });
  const read = () => f.service.readVoiceMemory({ projectId: f.projectId });
  const mutate = async (action, input) => f.service.changeVoiceMemory({ projectId: f.projectId, expectedRevision: (await read()).revision,
    action, ...input });
  const { cards: [card] } = await mutate('create', { claim: { kind: 'voice', facet: 'register', value: '礼貌', scope: { type: 'block' },
    evidence: [{ unitId: evidence.id, start: 0, end: evidence.source.length }] } });
  await mutate('lock', { cardId: card.id });
  try {
    await f.start();
    await until(() => f.requests.length, 'Voice-memory scene never reached the provider');
    await mutate('revoke', { cardId: card.id });
  } finally { release.resolve(); }
  assert.equal((await f.complete()).proofread, 39);
  assert.equal(f.peak, 1);
  assert.deepEqual(cardReads[0], [card.id]);
  assert.ok(cardReads.slice(1).every(cards => cards.length === 0));
  assert.equal((await read()).cards.find(item => item.id === card.id).state, 'revoked');
  assert.deepEqual(f.texts().find(unit => unit.id === evidence.id), human);
  assert.ok(f.texts().filter(unit => unit.id !== evidence.id).every(unit => unit.translation === amend(unit).translation));
  assert.ok(!f.sceneTasks().filter(task => task.status === 'succeeded').some(task => task.candidateRecords.some(row => row.translation === obsolete)));
});

test('locked-name and terminology write-conflict scenes each keep one active page', async t => {
  await t.test('locked name', async t => {
    const rows = dialogue(37, index => ({ source: `Alden kept the lantern lit after the rain stopped near the empty platform ${index}.` }));
    rows.push({ id: 'Actors:1:name', kind: 'character_name', source: 'Alden', context: { file: 'data/Actors.json', actorId: 1 } });
    const corrected = '「奥登」继续守着灯。';
    const f = await fixture(t, { units: rows, seed: unit => ({ translation: unit.kind === 'character_name' ? '奥登' : '阿尔登守着灯。' }),
      provider: async ({ payload, units }) => {
        await delay(5);
        const checks = payload.lockedNameChecks ?? [];
        return review(units, checks.map(check => ({ id: check.unitId, translation: corrected })),
          checks.map(check => ({ unitId: check.unitId, termId: check.termId, outcome: 'correction', reason: '恢复已经锁定的名字。' })));
      } });
    const anchor = f.texts().find(unit => unit.kind === 'character_name');
    const human = await f.service.saveText({ projectId: f.projectId, unitId: anchor.id, expectedRevision: anchor.revision,
      action: 'confirm', translation: anchor.translation });
    await f.start();
    assert.equal((await f.complete()).proofread, rows.length);
    assert.ok(f.requests.length > 1);
    assert.equal(f.peak, 1);
    assert.deepEqual(f.texts().find(unit => unit.id === anchor.id), human);
    assert.ok(f.texts().filter(unit => unit.kind === 'dialogue').every(unit => unit.translation === corrected
      && unit.lockedNameReviews?.some(item => item.outcome === 'correction')));
  });

  await t.test('terminology decision', async t => {
    const source = 'Lantern Beacon';
    const f = await fixture(t, { units: dialogue(37, index => ({
      source: `The ${source} lit the rain-soaked platform while the ferryman walked back down the stairs ${index}.`,
    })), seed: (_unit, index) => {
      const translation = index % 3 ? '灯塔' : '信标';
      return { translation: `${translation}照亮了站台。`, termChoices: [{ source, translation }] };
    }, provider: async ({ payload, units }) => {
      await delay(5);
      const edits = units.filter(unit => unit.currentTranslation.includes('信标')).map(unit => ({ id: unit.id, translation: '灯塔照亮了站台。' }));
      if (payload.reviewScope.stage === 'scene') assert.ok(payload.terminologyHints?.some(hint => hint.source === source));
      return review(units, edits);
    } });
    await f.start();
    assert.equal((await f.complete()).proofread, 37);
    assert.ok(f.requests.length > 1);
    assert.equal(f.peak, 1);
    assert.ok(f.texts().every(unit => unit.translation === '灯塔照亮了站台。'));
    assert.equal(f.project().nameGlossary.entries.find(entry => entry.source === source)?.needsReview, false);
  });
});

test('an intervening terminology write page drains earlier work before later pages overlap', async t => {
  const release = Promise.withResolvers(), laterPages = Promise.withResolvers(), source = 'Moonstone Beacon';
  const writer = `The ${source} lit the empty platform while nobody crossed it after the rain stopped.`;
  const f = await fixture(t, { units: dialogue(75, index => index === 17 ? { source: writer } : {}), maxOutputTokens: 1000,
    seed: unit => unit.source === writer ? { translation: '月石灯塔照亮站台。', termChoices: [{ source, translation: '月石灯塔' }] } : {},
    provider: async ({ units, index }) => {
      if (index === 0) await release.promise;
      if (index === 3) laterPages.resolve(true);
      if (index === 2) assert.equal(await Promise.race([laterPages.promise, delay(5000, false, { ref: false })]), true,
        'Two later independent pages must enter the provider together');
      return review(units);
    } });
  try {
    await f.start();
    await until(() => f.requests.length, 'First independent page never started');
    await delay(60);
    assert.equal(f.requests.length, 1, 'The write page and later independent pages must wait for the first active page');
  } finally { release.resolve(); }
  assert.equal((await f.complete()).proofread, 75);
  const writeIndex = f.requests.findIndex(({ units }) => units.some(unit => unit.source === writer));
  assert.equal(writeIndex, 1);
  const barrier = f.returns.find(result => result.index === writeIndex);
  assert.ok(f.returns.find(result => result.index === 0).finishedAt <= barrier.startedAt);
  assert.ok(f.returns.filter(result => result.index > writeIndex).every(result => result.startedAt >= barrier.finishedAt));
  assert.equal(f.peak, 2);
});

test('a confirmed read-only glossary decision changing in flight invalidates only the page that used it', async t => {
  const term = 'Moonstone Beacon', before = '月石灯塔', after = '月光灯标';
  const rows = dialogue(58, index => index < 3
    ? { source: `The ${term} lit the empty platform after the rain stopped and nobody crossed it ${index}.` } : {});
  rows.push({ id: 'beacon-name', kind: 'database_name', source: term, context: { file: 'data/Items.json', record: 1 } });
  const release = Promise.withResolvers();
  const f = await fixture(t, { units: rows, maxOutputTokens: 1000,
    seed: unit => unit.source === term ? { translation: before } : {},
    provider: async ({ payload, units, index }) => {
      if (index < 2) await release.promise;
      const name = payload.glossary.find(entry => entry.source === term)?.translation;
      return review(units, units.map(unit => unit.source.includes(term) ? { id: unit.id, translation: `${name}照亮了空站台。` } : amend(unit)));
    } });
  const anchor = f.texts().find(unit => unit.source === term);
  const setTerm = (unit, translation) => f.service.saveText({ projectId: f.projectId, expectedRevision: unit.revision,
    unitId: unit.id, action: 'confirm', translation });
  const initial = await setTerm(anchor, before);
  let manual, retained;
  try {
    await f.start();
    await until(() => f.requests.length === 2, 'Read-only glossary page did not overlap the independent sibling');
    const [left, right] = f.requests;
    assert.equal(left.glossary.find(entry => entry.source === term)?.translation, before);
    assert.ok(!right.glossary.some(entry => entry.source === term));
    retained = right.units.map(unit => unit.id);
    manual = await setTerm(initial, after);
  } finally { release.resolve(); }
  assert.equal((await f.complete()).proofread, rows.length);
  assert.equal(f.peak, 2);
  const usedDecisions = f.requests.filter(({ units }) => units.some(unit => unit.source.includes(term)))
    .map(({ glossary }) => glossary.find(entry => entry.source === term)?.translation);
  assert.deepEqual(usedDecisions, [before, after]);
  const sent = f.requests.flatMap(({ units }) => units.map(unit => unit.id));
  assert.ok(retained.every(id => sent.filter(target => target === id).length === 1));
  assert.deepEqual(f.texts().find(unit => unit.id === anchor.id), manual);
  assert.ok(f.texts().filter(unit => unit.id !== anchor.id && unit.source.includes(term))
    .every(unit => unit.translation === `${after}照亮了空站台。`));
});
