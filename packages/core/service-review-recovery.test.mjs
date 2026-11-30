import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';
import { buildNativeSourceContext } from '../exchange/source-context.mjs';
import { glossaryHash, scanTerminology, terminologyReviewStamp } from './glossary.mjs';
import { assertProjectDidNotStop } from './service-test-status.mjs';

const dialogue = (index, extra = {}) => ({ id: `line-${index}`, kind: 'dialogue', tokens: [],
  source: `The lantern stayed lit after the rain stopped, and nobody crossed the empty platform ${index}.`,
  context: { file: 'dialogue.json', event: 1, page: 0 }, ...extra });
const caption = { id: 'cancel', source: 'Cancel', kind: 'ui_text', tokens: [], context: { file: 'confirm.tscn' } };
const originalSource = 'Immutable synthetic source';
const captionTarget = { start: 100, end: 108, render: 'quoted' };
const nativeCaption = { ...caption, file: caption.context.file, targets: [captionTarget], controls: {},
  button_equivalence_proof: { version: 'godot-confirmation-cancel-1', controlClass: 'ConfirmationDialog', action: 'cancel',
    semanticScope: 'confirmation-dialog', constraints: {}, locator: { file: caption.context.file, target: captionTarget } } };

const review = (units, edits = [], issues = []) => ({ review: { protocol: 'pinhao-review-1',
  reviewedIds: units.map(unit => unit.id), edits, issues: [...issues, ...edits.map(edit => ({ unitId: edit.id,
    kind: 'correction', resolution: 'fixed', message: '调整本句标点。' }))] } });
const editCaption = units => review(units, units.map(unit => ({ id: unit.id, translation: '取消。' })));
const awaitAbort = signal => new Promise((_, reject) => {
  const abort = () => reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
});
async function until(read, message) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(typeof message === 'function' ? await message() : message);
}

async function fixture(t, { units, provider, translate, native = false, maxOutputTokens = 325 }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-review-recovery-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'data');
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), originalSource);
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: native ? 'Godot' : 'MZ' };
    if (command === 'extract') {
      await mkdir(args.workspaceDir, { recursive: true });
      if (native) await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: { cancel: nativeCaption } }));
      return { units, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(units) };
    }
    if (command === 'roundtrip' || command === 'validate') return { ok: true };
    if (command === 'build' || command === 'assemble') {
      await mkdir(args.outputDir, { recursive: true });
      return { buildDir: args.outputDir, outputDir: args.outputDir };
    }
    throw new Error(`Unexpected fixture worker command ${command}`);
  };
  const requests = [];
  const open = () => createService({ dataDir, worker, scriptTools: null, provider: async args => {
    const { role, wire } = args;
    const { units, reviewScope } = wire.payload;
    if (role === 'translation') return { records: units.map(unit => ({ id: unit.id,
      translation: unit.source === 'Cancel' ? '取消' : '原先保存的译文。', ...translate?.(unit) })) };
    requests.push({ stage: reviewScope.stage, units, referenceOnly: wire.payload.referenceOnly });
    return provider({ ...args, units, stage: reviewScope.stage, index: requests.length });
  } });
  service = await open();
  await service.saveSettings({ ...defaultSettings(), concurrency: 1,
    connection: { baseUrl: 'http://localhost:1/v1', model: 'local-review-fixture', maxOutputTokens } });
  const project = await service.createProject({ gameDir, sourceLanguage: 'en' });
  const projectId = project.id;
  const getProject = () => service.getProject({ projectId });
  const complete = () => until(async () => {
    const current = await getProject();
    await assertProjectDidNotStop(service, current, 'Synthetic review did not complete');
    return current.status === 'completed' && current;
  }, async () => {
    const { status, stage, reviewRound, tasks } = await getProject();
    return `Synthetic review did not complete: ${JSON.stringify({ status, stage, reviewRound, reviewRequests: requests.length,
      tasks: tasks.map(task => ({ kind: task.kind, status: task.status, error: task.error })) })}`;
  });
  await service.startProject({ projectId, mode: 'translation' });
  await complete();
  return { projectId, requests, get service() { return service; }, getProject, complete,
    start: () => service.startProject({ projectId, mode: 'proofreading' }),
    list: filter => service.listText({ projectId, filter }),
    async pause() {
      await service.pauseProject({ projectId });
      await until(async () => (await getProject()).runtime.active === 0, 'Synthetic review did not pause');
    },
    async reopen(afterClose) { await service.close(); await afterClose?.(); service = await open(); },
    inspect(read) {
      const store = createStore(dataDir);
      try { return read(store); } finally { store.close(); }
    } };
}

test('a paused page recovers scene progress and only requests missing targets after reopen', async t => {
  let resuming = false, blocked = false;
  const f = await fixture(t, { units: [dialogue(0), dialogue(1), dialogue(2)], provider: async ({ units, index, signal }) => {
    if (!resuming && index > 1) { blocked = true; await awaitAbort(signal); }
    return review(units, index === 1 ? [{ id: units[0].id, translation: '保留已审页的修订。' }] : []);
  } });
  const original = (await f.list()).units;
  await f.start();
  await until(() => blocked, 'Second scene page never entered');
  await f.pause();
  const savedId = f.requests[0].units[0].id;
  assert.deepEqual(f.requests[0].units.map(unit => unit.id), [savedId]);
  const pointer = f.inspect(store => store.one('projects', f.projectId).textRound);
  const task = f.inspect(store => store.tasks(f.projectId).find(task => task.reviewRoundId === pointer.id));
  const [receipt] = task.reviewPageReceipts;
  assert.equal(task.reviewPageReceipts.length, 1);
  assert.equal(receipt.roundId, pointer.id);
  assert.equal(typeof receipt.pageKey, 'string');
  assert.equal(typeof receipt.dependencyVersion, 'string');
  assert.deepEqual(receipt.targets, original.filter(unit => unit.id === savedId)
    .map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision })));
  assert.deepEqual(task.reviewedUnitIds, [savedId]);
  assert.equal(task.candidateRecords.find(record => record.id === savedId).translation, '保留已审页的修订。');
  assert.equal(task.reviewIssues.find(issue => issue.unitId === savedId).resolution, 'fixed');

  const beforeResume = f.requests.length;
  resuming = true;
  await f.reopen(() => f.inspect(store => {
    // Emulate the persisted state after power loss with the accepted page durable and the display cache behind it.
    const stale = { total: 3, reviewed: 0, skipped: 0 };
    store.patchProject(f.projectId, { status: 'running', textRound: { ...pointer, progress: stale, sceneProgress: stale } });
    store.putTask(f.projectId, { ...task, status: 'running' });
  }));
  const reopened = await f.getProject();
  assert.equal(reopened.status, 'paused');
  assert.deepEqual(reopened.reviewRound.sceneProgress, { total: 3, reviewed: 1, skipped: 0 });
  assert.equal(reopened.proofread, 0);
  assert.deepEqual((await f.list('reviewed')).units.map(unit => unit.id), [savedId]);
  await f.start();
  const finished = await f.complete();
  assert.equal(finished.proofread, 3);
  assert.deepEqual(f.requests.slice(beforeResume).filter(request => request.stage === 'scene')
    .flatMap(request => request.units.map(unit => unit.id)).sort(), original.map(unit => unit.id).filter(id => id !== savedId).sort());
  assert.equal((await f.list()).units.find(unit => unit.id === savedId).translation, '保留已审页的修订。');
});

test('an edit and a human confirmation after a saved page prevent its old candidate from returning', async t => {
  let resuming = false, blocked = false;
  const f = await fixture(t, { units: [dialogue(0), dialogue(1), dialogue(2)], provider: async ({ units, index, signal }) => {
    if (!resuming && index > 2) { blocked = true; await awaitAbort(signal); }
    return review(units, resuming ? [] : units.map(unit => ({ id: unit.id, translation: '模型的旧改文。' })));
  } });
  await f.start();
  await until(() => blocked, 'Third scene page never entered');
  await f.pause();
  const saved = (await f.list('reviewed')).units;
  assert.equal(saved.length, 2);
  const manual = await Promise.all(saved.map((unit, index) => f.service.saveText({ projectId: f.projectId,
    action: index ? 'confirm' : 'save', unitId: unit.id, expectedRevision: unit.revision,
    translation: index ? '保留这笔人工定稿。' : '保留这行人工改文。', notes: '人工备注' })));
  assert.equal((await f.list('reviewed')).total, 0);
  const beforeResume = f.requests.length;
  resuming = true;
  await f.reopen();
  await f.start();
  await f.complete();
  const accepted = (await f.list()).units;
  const resumedTargets = f.requests.slice(beforeResume).flatMap(request => request.units);
  assert.ok(resumedTargets.some(unit => unit.id === manual[0].id && unit.currentTranslation === manual[0].translation));
  assert.ok(resumedTargets.every(unit => unit.id !== manual[1].id && unit.currentTranslation !== '模型的旧改文。'));
  const revised = accepted.find(unit => unit.id === manual[0].id);
  assert.deepEqual([revised.translation, revised.notes, revised.revision], [manual[0].translation, manual[0].notes, manual[0].revision]);
  assert.deepEqual(accepted.find(unit => unit.id === manual[1].id), manual[1]);
});

for (const legacy of [false, true]) test(`a local revision reuses an independent ${legacy ? 'legacy' : 'ordinary'} paid receipt after the scene scope changes`, async t => {
  let resuming = false, blocked = false;
  const f = await fixture(t, { units: [dialogue(0), dialogue(1), dialogue(2)], provider: async ({ units, index, signal }) => {
    if (!resuming && index > 2) { blocked = true; await awaitAbort(signal); }
    return review(units, resuming ? [] : units.map(unit => ({ id: unit.id, translation: '保留这条已复核的候选。' })));
  } });
  await f.start();
  await until(() => blocked, 'Both ordinary receipts must settle before editing');
  await f.pause();
  const [[changed], [retained]] = f.requests.slice(0, 2).map(request => request.units);
  assert.ok(changed && retained);
  assert.ok(!f.requests[1].referenceOnly?.some(unit => unit.id === changed.id));
  const taskFor = status => f.inspect(store => store.tasks(f.projectId).findLast(task => task.reviewStage === 'scene' && task.status === status));
  const before = taskFor('paused');
  const ordinary = before.reviewPageReceipts.find(receipt => receipt.targets.some(target => target.id === retained.id));
  assert.ok(ordinary?.context);
  const original = (await f.list()).units.find(unit => unit.id === changed.id);
  const manual = await f.service.saveText({ projectId: f.projectId, action: 'save', unitId: original.id,
    expectedRevision: original.revision, translation: '人工调整的是另外一行。' });

  const beforeResume = f.requests.length;
  resuming = true;
  await f.reopen(() => {
    if (!legacy) return;
    f.inspect(store => store.putTask(f.projectId, { ...before, reviewPageReceipts: before.reviewPageReceipts.map(({ context, ...receipt }) => ({
      ...receipt, dependencyVersion: sha256([before.reviewScopeVersion, before.promptVersion, before.targetLanguage,
        before.candidateReadBindings[receipt.requestId]]),
    })) }));
  });
  await f.start();
  assert.equal((await f.complete()).proofread, 3);
  const resumed = f.requests.slice(beforeResume).flatMap(request => request.units);
  assert.deepEqual(resumed.find(unit => unit.id === changed.id)?.currentTranslation, manual.translation);
  assert.ok(resumed.every(unit => unit.id !== retained.id));
  const after = taskFor('succeeded');
  assert.notEqual(after.reviewScopeVersion, before.reviewScopeVersion);
  assert.ok(after.reviewPageReceipts.some(receipt => receipt.requestId === ordinary.requestId
    && receipt.scopeVersion === after.reviewScopeVersion && receipt.targets.some(target => target.id === retained.id)));
  assert.equal((await f.list()).units.find(unit => unit.id === retained.id).translation, '保留这条已复核的候选。');
});

test('replaying the same durable page leaves the task and its reviewed count unchanged', async t => {
  let blocked = false;
  const f = await fixture(t, { units: [dialogue(0), dialogue(1)], provider: async ({ units, index, signal }) => {
    if (index > 1) { blocked = true; await awaitAbort(signal); }
    return review(units, units.map(unit => ({ id: unit.id, translation: '首次校对的修改。' })));
  } });
  await f.start();
  await until(() => blocked, 'Second page never entered before replay');
  await f.pause();
  f.inspect(store => {
    const task = store.tasks(f.projectId).find(task => task.reviewPageReceipts?.length);
    const [receipt] = task.reviewPageReceipts;
    const replay = { ...task, status: 'queued', error: 'stale retry metadata',
      candidateRecords: task.candidateRecords.map(record => ({ ...record, translation: '重复送回的竞争改文。' })) };
    store.putReviewPage(f.projectId, replay, receipt);
    store.putReviewPage(f.projectId, replay, receipt);
    assert.throws(() => store.putReviewPage(f.projectId, replay, { ...receipt, dependencyVersion: 'obsolete' }),
      /校对页回执与已验证结果不匹配/);
    const { textRound } = store.one('projects', f.projectId);
    store.patchProject(f.projectId, { textRound: { ...textRound, phase: 'consistency' } });
    store.putReviewPage(f.projectId, replay, receipt);
    store.patchProject(f.projectId, { textRound });
    assert.deepEqual(store.one('tasks', task.id), task);
  });
  await f.reopen();
  assert.deepEqual((await f.getProject()).reviewRound.sceneProgress, { total: 2, reviewed: 1, skipped: 0 });
  assert.deepEqual((await f.list('reviewed')).units.map(unit => unit.translation), ['首次校对的修改。']);
});

test('a stale terminal page still records local cancellation and can retry its untouched target', async t => {
  let resumed = false, terminal = false;
  const f = await fixture(t, { units: [dialogue(0), dialogue(1)], maxOutputTokens: 512,
    provider: async ({ units, signal, reserveSend, onDispatched, onTransport }) => {
      if (resumed) return review(units);
      assert.equal(reserveSend({ index: 1 }).ok, true);
      onDispatched({ index: 1 });
      await onTransport({ type: 'send', index: 1, dispatched: true });
      await onTransport({ type: 'send-terminal', index: 1, terminal: 'response' });
      terminal = true;
      await awaitAbort(signal).catch(() => {
        const { review: partialReview } = review(units, units.map(unit => ({ id: unit.id, translation: '迟到的候选改文。' })));
        throw Object.assign(new Error('Synthetic receive interrupted'), {
          name: 'AbortError', category: 'cancelled', partialReview, transportRequests: 1, fetchStarted: true,
        });
      });
    } });
  const [before, untouched] = (await f.list()).units;
  await f.start();
  await until(() => terminal, 'Review page did not receive a terminal transport');
  assert.equal(f.requests[0].units.length, 2);
  const manual = await f.service.saveText({ projectId: f.projectId, unitId: before.id,
    expectedRevision: before.revision, translation: '人工定稿始终保留。', action: 'confirm' });
  await f.pause();
  f.inspect(store => {
    const task = store.tasks(f.projectId).find(task => task.reviewStage === 'scene');
    const [request] = task.requestHistory;
    assert.equal(request.status, 'cancelled');
    assert.ok(request.artifact.files.includes('result.json'));
    assert.deepEqual(store.textRequestAwaiting(f.projectId, task.logicalStepId), []);
    assert.equal(task.reviewPageReceipts?.length ?? 0, 0);
  });
  resumed = true;
  await f.reopen();
  await f.start();
  assert.equal((await f.complete()).proofread, 2);
  assert.deepEqual(f.requests.slice(1).flatMap(request => request.units.map(unit => unit.id)), [untouched.id]);
  assert.deepEqual((await f.list('proofread')).units.find(unit => unit.id === manual.id), manual);
});

test('a proven independent caption rolls a new formal revision while another scene is still awaiting review', async t => {
  let resuming = false, blocked = false;
  const f = await fixture(t, { units: [caption, dialogue(1)], native: true, provider: async ({ units, signal }) => {
    if (units.some(unit => unit.source !== caption.source)) {
      if (!resuming) { blocked = true; await awaitAbort(signal); }
      return review(units);
    }
    return editCaption(units);
  } });
  const initial = (await f.list()).units.find(unit => unit.source === caption.source);
  assert.equal(initial.nativeButtonProof.action, 'cancel');
  await f.start();
  await until(() => blocked, 'Independent scene page never entered');
  await f.pause();
  const { proofread, reviewRound } = await f.getProject();
  assert.equal(proofread, 1);
  assert.deepEqual(reviewRound.sceneProgress, { total: 2, reviewed: 1, skipped: 0 });
  assert.equal(reviewRound.stage, 'scene');
  const [rolled] = (await f.list('proofread')).units;
  assert.equal(rolled.id, initial.id);
  assert.equal(rolled.translation, '取消。');
  assert.equal(rolled.revision, initial.revision + 1);
  assert.equal(rolled.review?.roundId, reviewRound.id);
  const selfCommit = rolled.review.selfCommit;
  assert.equal(selfCommit.roundId, reviewRound.id);
  assert.equal(selfCommit.sourceRevision, initial.revision);
  assert.equal(selfCommit.revision, rolled.revision);
  assert.equal(selfCommit.pageKey, f.inspect(store => store.tasks(f.projectId).filter(task => task.reviewRoundId === reviewRound.id)
    .flatMap(task => task.reviewPageReceipts ?? []).find(receipt => receipt.targets.some(target => target.id === rolled.id)).pageKey));
  assert.equal(f.inspect(store => store.revision(f.projectId, rolled.id, rolled.revision)).translation, rolled.translation);

  const waiting = (await f.list()).units.find(unit => unit.id !== initial.id);
  await f.service.saveText({ projectId: f.projectId, action: 'save', unitId: waiting.id,
    expectedRevision: waiting.revision, translation: '保留待审位置的新稿。' });
  const beforeResume = f.requests.length;
  resuming = true;
  await f.reopen();
  assert.deepEqual((await f.list('proofread')).units, [rolled]);
  await f.start();
  assert.equal((await f.complete()).proofread, 2);
  assert.ok(f.requests.slice(beforeResume).every(request => request.units.every(unit => unit.id !== rolled.id)));
  assert.deepEqual((await f.list('proofread')).units.find(unit => unit.id === rolled.id), rolled);
});

test('legacy blocks put a cross-file caption and dialogue in the same early-finalization scope', async t => {
  let seeded = false, blocked = false;
  const f = await fixture(t, { units: [caption, dialogue(1)], native: true, provider: async ({ units, signal }) => {
    if (!seeded || units.some(unit => unit.source !== caption.source)) { blocked = true; await awaitAbort(signal); }
    return review(units);
  } });
  const [button, companion] = (await f.list()).units;
  assert.notEqual(button.context.file, companion.context.file);
  await f.start();
  await until(() => blocked, 'The initial round did not begin');
  await f.pause();
  await f.reopen(async () => {
    const pointer = f.inspect(store => store.one('projects', f.projectId).textRound);
    const round = JSON.parse(await readFile(pointer.path, 'utf8'));
    round.story.scenes = [{ id: 'legacy-cross-file', blockIds: round.story.blocks.map(block => block.id) }];
    await writeFile(pointer.path, JSON.stringify(round));
  });
  const beforeResume = f.requests.length;
  seeded = true;
  blocked = false;
  await f.start();
  await until(async () => {
    const project = await f.getProject();
    if (project.status === 'paused') assert.fail(JSON.stringify(f.inspect(store => store.tasks(f.projectId).map(task =>
      [task.reviewScopeId, task.status, task.error, task.requestHistory?.map(request => request.error)]))));
    await assertProjectDidNotStop(f.service, project, 'Legacy scene stopped');
    return blocked;
  }, () => `The second legacy member did not enter review: ${JSON.stringify(f.requests.slice(beforeResume))}`);
  await f.pause();
  assert.deepEqual(f.requests.slice(beforeResume).map(request => request.units.map(unit => unit.id)), [[button.id], [companion.id]]);
  assert.deepEqual((await f.list('proofread')).units, []);
  assert.deepEqual((await f.list('reviewed')).units.map(unit => unit.id), [button.id]);
});

for (const [dependency, changed] of Object.entries({ terminology: 'a new terminology entry', lockedName: 'a new locked name',
  voiceCard: 'a new voice card', receipt: 'an obsolete paid page', question: 'a new review question' })) {
  test(`${changed} invalidates an unchanged machine early result and preserves a human confirmation`, async t => {
    let resuming = false, blocked = false, reviewedQuestion = false;
    const question = '核对按钮作用。';
    const evidence = dialogue(1);
    if (dependency === 'voiceCard') {
      const file = 'original.txt', position = { basis: 'rpgmaker-event-command', locator: { file } };
      evidence.voiceSourceContext = buildNativeSourceContext({ origin: { engine: 'rpgmaker', carrier: file, member: file, objectKey: 'scene' },
        blockKey: 'scene', recordKey: 'speaker-line',
        speaker: { namespace: 'rpgmaker.explicit-speaker', key: 'Keeper', label: 'Keeper', scope: 'block' },
        facts: { origin: position, blockKey: position, recordKey: position,
          speaker: { basis: 'rpgmaker-explicit-speaker', locator: { file, slot: 'speaker' } } } }, sha256(originalSource));
    }
    const f = await fixture(t, { units: [caption, evidence], native: true, provider: async ({ units, wire, signal }) => {
      if (!resuming && units.some(unit => unit.source !== caption.source)) { blocked = true; await awaitAbort(signal); }
      if (wire.payload.reviewScope.reason?.includes(question)) reviewedQuestion = true;
      const response = review(units);
      if (wire.payload.lockedNameChecks?.length) response.review.nameReviews = wire.payload.lockedNameChecks.map(({ unitId, termId }) =>
        ({ unitId, termId, outcome: 'retain_pronoun', reason: '所指已由前文交代。' }));
      return response;
    } });
    if (dependency === 'voiceCard') await f.reopen(() => f.inspect(store => {
      const unit = store.units(f.projectId).find(unit => unit.source === evidence.source);
      store.putUnit(f.projectId, { ...unit, voiceSourceContext: evidence.voiceSourceContext });
    }));
    // The early result and its replacement report identical text, notes, and reviews of wording.
    const original = (await f.list()).units.find(unit => unit.source === caption.source);
    await f.start();
    await until(() => blocked, 'The waiting scene did not enter review');
    await f.pause();
    const [rolled] = (await f.list('proofread')).units;
    assert.equal(rolled.id, original.id);
    assert.equal(rolled.revision, original.revision);
    assert.ok(rolled.review.selfCommit.dependencyVersion);
    const waiting = (await f.list()).units.find(unit => unit.id !== original.id);
    const human = await f.service.saveText({ projectId: f.projectId, unitId: waiting.id,
      expectedRevision: waiting.revision, translation: '保留人工定稿。', notes: '人工备注', action: 'confirm' });
    if (dependency === 'voiceCard') {
      const { cards: [card], revision } = await f.service.changeVoiceMemory({ projectId: f.projectId, expectedRevision: 0,
        action: 'create', claim: { kind: 'voice', facet: 'register', value: '礼貌', scope: { type: 'block' },
          evidence: [{ unitId: human.id, start: 0, end: human.source.length }] } });
      const locked = await f.service.changeVoiceMemory({ projectId: f.projectId, expectedRevision: revision, action: 'lock', cardId: card.id });
      assert.equal(locked.cards[0].state, 'locked');
    }
    let entry;
    const beforeResume = f.requests.length;
    await f.reopen(() => f.inspect(store => {
      const project = store.one('projects', f.projectId), glossary = project.nameGlossary;
      if (dependency === 'terminology') {
        const unit = store.unit(f.projectId, original.id);
        store.putUnit(f.projectId, { ...unit, termChoices: [{ source: caption.source, translation: '取消' }] });
        const next = scanTerminology(store.units(f.projectId), glossary, project.targetLanguage);
        [entry] = next.entries;
        store.patchProject(f.projectId, { nameGlossary: next });
      }
      if (dependency === 'lockedName') {
        entry = { id: 'locked-cancel', source: caption.source, translation: '卡塞尔', category: 'name', status: 'confirmed',
          locked: true, lockSource: { kind: 'glossary' }, lockRevision: 1, revision: 1,
          scope: { category: 'name', identity: 'actor:cancel' }, identityProven: true, unitIds: [original.id] };
        const entries = [...glossary.entries, entry];
        store.patchProject(f.projectId, { nameGlossary: { ...glossary, entries, hash: glossaryHash(entries) } });
      }
      if (dependency === 'receipt') {
        const { taskId, requestId } = rolled.review.selfCommit, task = store.one('tasks', taskId);
        store.putTask(f.projectId, { ...task, reviewPageReceipts: task.reviewPageReceipts.map(page => page.requestId === requestId
          ? { ...page, dependencyVersion: 'obsolete-dependency' } : page) });
      }
      if (dependency === 'question') store.put('issues', { id: 'new-caption-question', unitId: rolled.id, category: 'text-question',
        message: question, severity: 'warning', createdAt: new Date().toISOString() }, f.projectId);
    }));
    assert.equal((await f.getProject()).reviewRound.sceneProgress.reviewed, 0);
    assert.equal((await f.list('reviewed')).total, 0);
    assert.equal(f.requests.length, beforeResume);
    resuming = true;
    await f.start();
    assert.equal((await f.complete()).proofread, 2);
    const units = (await f.list()).units, checked = units.find(unit => unit.id === rolled.id);
    assert.deepEqual(units.find(unit => unit.id === human.id), human);
    assert.deepEqual([checked.translation, checked.notes, checked.revision], [rolled.translation, rolled.notes, rolled.revision]);
    assert.notEqual(checked.review.reviewId, rolled.review.reviewId);
    assert.equal(checked.review.selfCommit, undefined);
    if (entry) assert.ok(checked.terminologyReview.decisions.includes(terminologyReviewStamp(entry)));
    if (dependency === 'lockedName') assert.ok(checked.lockedNameReviews.some(receipt => receipt.outcome === 'retain_pronoun'));
    if (dependency === 'question') assert.equal(reviewedQuestion, true);
    const resumed = f.requests.slice(beforeResume);
    assert.deepEqual(resumed.filter(request => request.stage === 'scene').flatMap(request => request.units.map(unit => unit.id)), [rolled.id]);
    assert.ok(resumed.every(request => request.units.every(unit => unit.id !== human.id)));
  });
}

test('a caption with a term conflict on a second page is staged until the normal consistency pass', async t => {
  let validating = false, blocked = false;
  const f = await fixture(t, { units: [caption, dialogue(1, {
    source: 'Cancel was the order on the paper after the rain stopped, beside the empty platform.',
  })], native: true, translate: unit => unit.source === caption.source
    ? { translation: '取消', termChoices: [{ source: 'Cancel', translation: '取消' }] }
    : { translation: '站台旁的纸留下了作废命令。', termChoices: [{ source: 'Cancel', translation: '作废' }] },
  provider: async ({ units, stage, signal }) => {
    if (stage === 'consistency' && !validating) { blocked = true; await awaitAbort(signal); }
    return stage === 'scene' && units.every(unit => unit.source === caption.source) ? editCaption(units) : review(units);
  } });
  await f.start();
  await until(() => blocked, 'Cross-page term conflict did not enter the consistency pass');
  await f.pause();
  const { proofread, reviewRound } = await f.getProject();
  assert.equal(proofread, 0);
  assert.equal(reviewRound.stage, 'consistency');
  assert.deepEqual(reviewRound.sceneProgress, { total: 2, reviewed: 2, skipped: 0 });
  assert.equal((await f.list('reviewed')).units.find(unit => unit.source === caption.source).translation, '取消。');
  assert.equal((await f.list()).units.find(unit => unit.source === caption.source).translation, '取消');
  assert.equal(f.requests.filter(request => request.stage === 'scene').length, 2);
  validating = true;
  await f.start();
  assert.equal((await f.complete()).proofread, 2);
});

test('an open evidence issue blocks rolling even on the proven unique caption', async t => {
  let blocked = false;
  const f = await fixture(t, { units: [caption, dialogue(1)], native: true, provider: async ({ units, stage, signal }) => {
    if (stage === 'consistency') { blocked = true; await awaitAbort(signal); }
    return review(units, [], units.filter(unit => unit.source === caption.source).map(unit => ({ unitId: unit.id,
      kind: 'needs_evidence', resolution: 'open', message: '需要核对按钮仍可取消这一操作。' })));
  } });
  await f.start();
  await until(() => blocked, 'Open caption issue never reached consistency');
  await f.pause();
  assert.equal((await f.getProject()).proofread, 0);
  assert.equal((await f.list('reviewed')).total, 2);
  assert.equal((await f.list()).units.find(unit => unit.source === caption.source).status, 'translated');
});
