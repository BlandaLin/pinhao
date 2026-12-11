import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../exchange/index.mjs';
import { buildStoryContext } from '../exchange/story.mjs';
import { createReviewRound, prepareReviewTransport, refreshReviewRound, reviewScopes, reviewView, reviewScopeVersion, currentReviewTasks,
  reviewStageComplete, reviewRoundProgress, savedSceneReviewUnits, reviewConflicts, reviewResolutionScopes, reviewOutcome, paidConsistencyTasks, reviewGlossary,
  currentReviewCoverage, isReviewCovered, reviewVoiceScopeVersion, planTaskRecovery, textRecoveryFailure, textRecoveryExhausted, clearTextRecovery,
  inheritTextRecovery, bindReviewPage, mergeReviewPage, parkedReviewPage, inheritTextRepair, settleTextRepair } from './review-round.mjs';
import { createVoiceBinding, voiceBindingFresh } from './semantic-state.mjs';
import { REQUEST_BATCH_LIMITS } from './provider.mjs';
import { glossaryHash, scanTerminology } from './glossary.mjs';
import { shrinkTextPage, textRetryPage, textPageCapacityFailure } from './unit-grouping.mjs';

const unit = (id, event, extra = {}) => ({ id, revision: 1, sourceHash: `source-${id}`, source: `Source ${id}`,
  translation: `Current ${id}`, notes: '', kind: 'dialogue', context: { file: 'neutral.json', event, page: 0 }, ...extra });
const roundFor = (units, options = {}) => createReviewRound({ projectId: 'neutral', units, targetIds: units.map(unit => unit.id),
  story: buildStoryContext(units), glossary: { entries: [] }, id: 'round-1', ...options });
const separateBatches = (first = unit('a', 1), second = unit('b', 2)) => [first,
  ...Array.from({ length: REQUEST_BATCH_LIMITS.maxUnits - 1 }, (_, index) => unit(`padding-${index}`, 1)), second];
function task(round, scope, stage, tasks = [], edits = [], patch = {}) {
  return { id: `task-${stage}-${scope.id}-${tasks.length}`, reviewRoundId: round.id, reviewStage: stage,
    reviewScopeId: scope.id, reviewScopeVersion: reviewScopeVersion(round, scope, tasks, stage), unitIds: scope.unitIds,
    candidateRecords: edits, reviewChangedIds: edits.map(record => record.id), status: 'succeeded', ...patch };
}

test('rotating page IDs and alternating recovery categories cannot revive a failed target', () => {
  const alpha = unit('a', 1), beta = unit('b', 1);
  const base = { projectId: 'neutral', role: 'proofreading', reviewRoundId: 'round-1', reviewStage: 'scene',
    targetLanguage: 'zh-Hans', textRecoveryWindowId: 'first', input: [alpha] };
  let page = { ...base, id: 'page-0' };
  for (const [index, category] of ['format', 'network', 'format', 'network', 'format'].entries()) {
    const next = inheritTextRecovery({ ...base, id: `page-${index + 1}` }, [page]);
    page = textRecoveryFailure(next, [alpha], category).task;
  }
  assert.equal(textRecoveryExhausted(page, [alpha]), 'format');
  assert.equal(textRecoveryFailure(page, [alpha], 'format').allowed, false);
  assert.equal(textRecoveryExhausted(clearTextRecovery(page, [beta.id]), [alpha]), 'format');
  assert.equal(textRecoveryExhausted(clearTextRecovery(page, [alpha.id]), [alpha]), undefined);
  assert.equal(textRecoveryExhausted(inheritTextRecovery({ ...base, id: 'second', textRecoveryWindowId: 'second' }, [page]), [alpha]), undefined);
  assert.equal(textRecoveryExhausted(page, [{ ...alpha, revision: alpha.revision + 1 }]), undefined);

  const fallback = textRecoveryFailure(page, [alpha], 'compatibility:stream', 1);
  assert.equal(fallback.allowed, true);
  assert.equal(textRecoveryFailure(fallback.task, [alpha], 'compatibility:stream', 1).allowed, false);
  assert.equal(textRecoveryFailure(fallback.task, [alpha], 'compatibility:ceiling', 1).allowed, true);
  const evidenceStopped = { ...page, readNoProgress: 3, textStop: { code: 'TEXT_READING_STOP' } };
  assert.equal(clearTextRecovery(evidenceStopped).readNoProgress, 3);

  const gamma = unit('c', 1);
  const overlapping = { ...base, textRecovery: [{ targets: [gamma], attempts: { format: 3 } },
    { targets: [beta, gamma], attempts: { network: 2 } }] };
  const bridged = textRecoveryFailure(overlapping, [alpha, beta], 'compatibility:stream', 1).task;
  assert.equal(textRecoveryExhausted(bridged, [alpha]), 'format');
});

test('retry accounting follows only the outstanding frozen revisions after a partial transport response', () => {
  const input = [unit('a', 1), unit('b', 2)], task = { input, transportWindowAttempts: 1 };
  const facts = { code: 'ECONNRESET', transient: true, global: true };
  const plan = planTaskRecovery(task, facts, 'translation', input, new Set(['a']), 1000);
  assert.deepEqual(plan.remainingIds, ['b']);
  assert.deepEqual(plan.task.textRecovery[0].targets, [{ id: 'b', revision: input[1].revision, sourceHash: input[1].sourceHash }]);
  assert.equal(plan.task.transportWindowAttempts, 2);
  assert.equal(plan.deadline, 2000);
  const accepted = planTaskRecovery(task, facts, 'translation', input, new Set(['a', 'b']), 1000);
  assert.deepEqual(accepted.remainingIds, []);
  assert.equal(accepted.task, task);
});

test('a replanned page inherits only unresolved repair for frozen inputs still owned by its predecessor', () => {
  const a = unit('a', 1), b = unit('b', 1), c = unit('c', 1);
  const failure = { code: 'INVALID_RESPONSE', message: 'Write the required markers.' };
  const prior = { input: [a, b, c], ...settleTextRepair({}, [a, b, c], new Set(), { status: 'failed' }, failure) };
  const saved = settleTextRepair(prior, [a, b], new Set([a.id, b.id]), { status: 'received' });
  const next = { input: [a, b, c] };
  assert.deepEqual(inheritTextRepair(next, { ...prior, ...saved }).textRepair.flatMap(repair => repair.targets.map(target => target.id)), [c.id]);
  assert.equal(inheritTextRepair(next, { ...prior, ...saved, input: [a, b] }), next);
  assert.equal(inheritTextRepair({ input: [{ ...c, revision: 2 }] }, { ...prior, ...saved }).textRepair, undefined);
});

test('a valid novel receipt renews its own failed target, while replay and parking leave allowances spent', () => {
  const input = [unit('a', 1), unit('b', 1)];
  const [alpha, beta] = input;
  const [a, b] = input.map(({ id, revision, sourceHash }) => ({ id, sourceHash, revision }));
  const round = roundFor(input), [scope] = reviewScopes(round, 'scene');
  const initial = task(round, scope, 'scene', [], [], { input: [a, b], status: 'running' });
  const alphaFailed = textRecoveryFailure(initial, [alpha], 'network', 1).task;
  const exhausted = textRecoveryFailure(alphaFailed, [beta], 'format', 1).task;
  const next = { ...exhausted, candidateReadBindings: { first: { targets: [a], evidence: [] } },
    candidateRecords: [{ id: a.id, requestId: 'first', translation: 'Valid alpha' }] };
  const receipt = bindReviewPage(next, [alpha], 'first', { reviewedIds: [a.id] });
  const committed = mergeReviewPage(exhausted, next, receipt);
  assert.equal(textRecoveryExhausted(committed, [alpha], 1), undefined);
  assert.equal(textRecoveryExhausted(committed, [beta], 1), 'format');
  assert.equal(mergeReviewPage(committed, next, receipt), committed);
  const parked = { ...parkedReviewPage(committed, input, new Set([a.id]), new Map([[a.id, next.candidateRecords[0]]])), status: 'skipped' };
  assert.deepEqual(parked.parkedUnitIds, [b.id]);
  assert.deepEqual(reviewRoundProgress(round, [parked]), { total: 2, reviewed: 1, skipped: 1 });
  assert.equal(textRecoveryExhausted(parked, [beta], 1), 'format');
});

test('truncation stays on a strictly smaller complete subset of the actual failed page', () => {
  const sync = ['a', 'b', 'c'].map(id => unit(id, 1, { context: { syncGroup: 'same-display' } }));
  const failed = [...sync, unit('d', 1), unit('e', 1)];
  const next = shrinkTextPage({}, failed, new Map());
  assert.deepEqual(next.retryPageUnitIds, ['a', 'b', 'c']);
  assert.equal(next.retryMaxUnits, 3);
  assert.deepEqual(textRetryPage(next, [...failed, unit('sibling', 2)]), sync);
  const original = { id: 'failed-page', input: failed, ...next };
  const requeued = inheritTextRecovery({ id: 'replacement-page', input: failed }, [original]);
  assert.deepEqual(textRetryPage(requeued, failed), sync);
  const attempted = [...sync, failed[3]];
  const candidates = new Map(sync.map(unit => [unit.id, { id: unit.id }]));
  const accepted = clearTextRecovery({ retryPageUnitIds: attempted.map(unit => unit.id) }, candidates.keys());
  assert.deepEqual(shrinkTextPage(accepted, attempted, candidates), { retryMaxUnits: 1, retryPageUnitIds: ['d'] });
  assert.equal(shrinkTextPage(next, [...failed, unit('expanded', 1)], new Map()), undefined);
  assert.equal(shrinkTextPage(next, sync, new Map()), undefined);
  assert.throws(() => textRetryPage(next, [...failed, unit('new-member', 1, { context: { syncGroup: 'same-display' } })]),
    { code: 'TEXT_GROUP_CAPACITY_EXCEEDED' });
  const truncated = Object.assign(new Error('truncated'), { code: 'MODEL_OUTPUT_TRUNCATED' });
  const stopped = textPageCapacityFailure(truncated, sync, new Map());
  assert.equal(stopped.cause, truncated);
  assert.equal(stopped.stopReason, 'indivisible-group-capacity');
  assert.deepEqual(stopped.unitIds, ['a', 'b', 'c']);
});

test('review page scope versions bind paid cards without charging again for unrelated pages', () => {
  const round = roundFor([unit('a', 1), unit('b', 1)]), [scope] = reviewScopes(round, 'scene');
  const version = reviewScopeVersion(round, scope, [], 'scene');
  const plan = { targetRefs: [['a', 'u1'], ['b', 'u2']], maxCharacters: 1024 };
  const a = { id: 'a-card', revision: 1, evidenceHash: 'proof-a', targetIds: ['a'] };
  const b = { id: 'b-card', revision: 3, evidenceHash: 'proof-b', targetIds: ['b'] };
  const empty = createVoiceBinding(['a', 'b'], [], plan);
  const paid = JSON.parse(JSON.stringify(createVoiceBinding(['a', 'b'], [a, b], plan)));
  assert.equal(reviewVoiceScopeVersion(version, empty), version);
  assert.notEqual(reviewVoiceScopeVersion(version, paid), version);
  assert.equal(reviewScopeVersion(round, scope, [], 'scene', undefined, paid), reviewVoiceScopeVersion(version, paid));
  const revise = { ...a, revision: 2 };
  const current = (ids, actualPlan) => {
    assert.deepEqual(ids, scope.unitIds);
    assert.deepEqual(actualPlan, plan);
    return [revise, b];
  };
  const requeuedUnits = scope.unitIds.filter(id => !voiceBindingFresh(paid, current, [id]));
  assert.deepEqual(requeuedUnits, ['a']);
  assert.equal(requeuedUnits.filter(id => id === 'b').length, 0);
  assert.notEqual(reviewVoiceScopeVersion(version, createVoiceBinding(['a', 'b'], [revise, b], plan)), reviewVoiceScopeVersion(version, paid));
  const currentB = () => [b];
  const unaffected = createVoiceBinding(['b'], [b], { targetRefs: [['b', 'u1']], maxCharacters: 1024 });
  assert.equal(voiceBindingFresh(unaffected, currentB), true);
  assert.equal(reviewVoiceScopeVersion(version, unaffected), reviewVoiceScopeVersion(version, createVoiceBinding(['b'], currentB())));
});

test('review progress counts saved target text once and rejects old rounds, stale scopes and read-only context', () => {
  const round = roundFor(separateBatches()), scopes = reviewScopes(round, 'scene');
  const completed = task(round, scopes[0], 'scene');
  const partial = task(round, scopes[1], 'scene', [], [{ id: 'b', translation: 'Saved candidate' }],
    { status: 'paused', reviewCandidate: { reviewedIds: ['b', 'a', 'unknown'] } });
  const oldRound = { ...partial, reviewRoundId: 'old-round', status: 'skipped' };
  const oldScope = { ...partial, reviewScopeVersion: 'old-version', status: 'skipped' };
  const cancelled = { ...partial, status: 'cancelled' };
  assert.deepEqual(reviewRoundProgress(round, [completed, completed, partial, oldRound, oldScope, cancelled]),
    { total: 17, reviewed: 17, skipped: 0 });
  const refreshed = refreshReviewRound(round, round.units.map(row => row.id === 'a' ? { ...row, revision: 2, translation: 'Manual' } : row)).round;
  assert.deepEqual(reviewRoundProgress(refreshed, [completed, partial]), { total: 17, reviewed: 1, skipped: 0 });
});

test('review progress preserves reconciled pages but not streamed checkpoints and reports skipped text separately', () => {
  const round = roundFor(Array.from({ length: 24 }, (_, index) => unit(`long-${index}`, 1)));
  const [scope] = reviewScopes(round, 'scene');
  const partial = task(round, scope, 'scene', [], scope.unitIds.slice(0, 20).map(id => ({ id, translation: 'Saved value' })),
    { status: 'queued', reviewedUnitIds: scope.unitIds.slice(0, 16), reviewCandidate: { reviewedIds: scope.unitIds.slice(16, 20) } });
  assert.deepEqual(reviewRoundProgress(round, [partial, partial]), { total: 24, reviewed: 16, skipped: 0 });
  assert.deepEqual(reviewRoundProgress(round, [{ ...partial, status: 'skipped' }]), { total: 24, reviewed: 16, skipped: 8 });
  const outcome = reviewOutcome(round, [{ ...partial, status: 'skipped' }]);
  assert.deepEqual(outcome.skippedIds, scope.unitIds.slice(16));
  assert.ok(outcome.units.slice(0, 16).every(unit => unit.translation === 'Saved value'));
  assert.deepEqual(outcome.units.slice(16), round.units.slice(16), 'Unvalidated failed-page records are not promoted');
  assert.deepEqual(reviewRoundProgress(round, [{ ...partial, status: 'running', reviewedUnitIds: [], reviewCandidate: undefined }]),
    { total: 24, reviewed: 0, skipped: 0 });
});

test('saved scene rows include unchanged text and only validated owned receipts regardless of the later stage', () => {
  const round = roundFor(Array.from({ length: 24 }, (_, index) => unit(`line-${index}`, 1)));
  const [scope] = reviewScopes(round, 'scene');
  const records = [
    { id: 'line-0', translation: round.units[0].translation, notes: '' },
    { id: 'line-1', translation: 'Saved correction', notes: 'Reviewer note' },
    { id: 'line-2', translation: 'Unvalidated stream' },
    { id: 'outside', translation: 'Not owned' },
  ];
  const partial = task(round, scope, 'scene', [], records,
    { status: 'paused', reviewedUnitIds: ['line-0', 'line-1', 'outside'], reviewChangedIds: ['line-1'] });
  const excluded = [
    { ...partial, reviewRoundId: 'old-round' }, { ...partial, reviewScopeVersion: 'old-scope' },
    ...['stale', 'cancelled'].map(status => ({ ...partial, status })),
  ];
  const before = structuredClone({ round, partial, excluded });
  for (const stage of ['scene', 'consistency', 'resolve', 'committed']) {
    const actual = savedSceneReviewUnits({ ...round, stage }, [partial, ...excluded]);
    assert.deepEqual(actual.map(unit => unit.id), ['line-0', 'line-1']);
    assert.equal(actual[0].translation, round.units[0].translation);
    assert.equal(actual[1].translation, 'Saved correction');
    assert.equal(actual[1].notes, 'Reviewer note');
  }
  assert.deepEqual({ round, partial, excluded }, before);
  assert.deepEqual(savedSceneReviewUnits(round, [{ ...partial, status: 'skipped' }]), savedSceneReviewUnits(round, [partial]),
    'A later failed page does not hide earlier reconciled scene receipts');
  const refreshed = refreshReviewRound(round, round.units.map(unit => unit.id === 'line-0' ? { ...unit, revision: 2, translation: 'Manual change' } : unit)).round;
  assert.deepEqual(savedSceneReviewUnits(refreshed, [partial]), []);
  const completed = savedSceneReviewUnits(round, [{ ...partial, status: 'succeeded' }]);
  assert.equal(completed.length, 24); assert.equal(completed[2].translation, 'Unvalidated stream');
  assert.deepEqual(savedSceneReviewUnits(round, [{ ...partial, status: 'succeeded', candidateRecords: [] }]), round.units,
    'A completed no-change review keeps the frozen scene text instead of disappearing');
});

test('consistency progress counts actual issue targets once and resolution keeps its separate scope', () => {
  const units = [unit('a', 1), unit('b', 1), unit('c', 2), unit('reference', 3)];
  const round = roundFor(units, { targetIds: ['a', 'b', 'c'], glossary: { entries: [{ id: 'term', unitIds: ['a', 'b', 'reference'] }] } });
  round.story.characters = [{ id: 'person', scope: { unitIds: ['a', 'b', 'reference'], targetUnitIds: ['a', 'b'] } }];
  const scenes = reviewScopes(round, 'scene').map(scope => task(round, scope, 'scene', [], [],
    { reviewCandidate: { issues: ['a', 'b'].map(unitId => ({ unitId, resolution: 'open', message: `Check ${unitId}` })) } }));
  const [scope] = reviewScopes(round, 'consistency', scenes);
  assert.deepEqual(new Set(scope.unitIds), new Set(['a', 'b']));
  const partial = task(round, scope, 'consistency', scenes, [{ id: 'a', translation: 'One' }], { status: 'paused', reviewedUnitIds: ['a'] });
  assert.deepEqual(reviewRoundProgress(round, [...scenes, partial, partial], 'consistency'), { total: 2, reviewed: 1, skipped: 0 });
  const one = { ...partial, status: 'succeeded' }, two = { ...one, id: 'second-valid-result', candidateRecords: [{ id: 'a', translation: 'Two' }] };
  const tasks = [...scenes, one, two];
  assert.deepEqual(reviewRoundProgress(round, tasks, 'consistency'), { total: 2, reviewed: 2, skipped: 0 });
  assert.deepEqual(reviewRoundProgress(round, [...scenes, { ...partial, status: 'skipped' }], 'consistency'), { total: 2, reviewed: 1, skipped: 1 });
  assert.deepEqual(reviewOutcome(round, [...scenes, { ...partial, status: 'skipped' }]).skippedIds, ['b'],
    'A saved scene review does not settle an unfinished consistency target');
  const [resolution] = reviewResolutionScopes(round, tasks);
  assert.deepEqual(reviewRoundProgress(round, tasks, 'resolve'), { total: 1, reviewed: 0, skipped: 0 });
  const settled = task(round, resolution, 'resolve', tasks, [{ id: 'a', translation: 'Settled' }]);
  assert.deepEqual(reviewRoundProgress(round, [...tasks, settled], 'resolve'), { total: 1, reviewed: 1, skipped: 0 });
  assert.equal(reviewRoundProgress({ ...round, stage: 'committed' }, tasks), undefined);
});

test('scene edits stay candidates and consistency receives only matching round/version results', () => {
  const units = separateBatches(), round = roundFor(units), scenes = reviewScopes(round, 'scene');
  const good = task(round, scenes[0], 'scene', [], [{ id: 'a', translation: 'Valid candidate', notes: '' }]);
  const wrongRound = { ...good, reviewRoundId: 'old-round', candidateRecords: [{ id: 'a', translation: 'Wrong round' }] };
  const stale = { ...good, reviewScopeVersion: 'stale', candidateRecords: [{ id: 'a', translation: 'Stale candidate' }] };
  assert.equal(reviewView(round, [good], 'scene').units[0].translation, 'Current a');
  assert.equal(reviewView(round, [wrongRound, stale], 'consistency').units[0].translation, 'Current a');
  assert.equal(reviewView(round, [good, wrongRound, stale], 'consistency').units[0].translation, 'Valid candidate');
  assert.equal(round.units[0].translation, 'Current a');
  assert.equal(reviewStageComplete(round, [good], 'scene'), false);
  const zeroChange = task(round, scenes[1], 'scene', [good]);
  assert.equal(reviewStageComplete(round, [good, zeroChange], 'scene'), true);
});

test('manual change invalidates only related frozen scopes and does not mix old candidates into views', () => {
  const units = separateBatches(), round = roundFor(units), scopes = reviewScopes(round, 'scene');
  const tasks = scopes.map(scope => task(round, scope, 'scene', [], [{ id: scope.unitIds[0], translation: 'Candidate', notes: '' }]));
  const changedUnits = units.map(unit => unit.id === 'a' ? { ...unit, translation: 'Manual value', revision: 2, locked: true } : unit);
  const refreshed = refreshReviewRound(round, changedUnits, buildStoryContext(changedUnits));
  assert.deepEqual(refreshed.changedIds, ['a']);
  assert.deepEqual(currentReviewTasks(refreshed.round, tasks, 'scene').map(task => task.reviewScopeId), [scopes[1].id]);
  const view = reviewView(refreshed.round, tasks, 'consistency').units;
  assert.equal(view[0].translation, 'Manual value'); assert.equal(view.find(unit => unit.id === 'b').translation, 'Candidate');
  assert.equal(refreshed.round.units[0].locked, true);
});

test('sync groups share one scene owner and expanding consistency reads never mutates story or glossary', () => {
  const units = [unit('a', 1, { context: { file: 'a.json', event: 1, syncGroup: 'linked' } }),
    unit('b', 2, { context: { file: 'b.json', event: 2, syncGroup: 'linked' } })];
  const round = roundFor(units, { glossary: { entries: [{ id: 'shared', unitIds: ['a', 'b'] }] } });
  round.story.characters = [{ id: 'person', scope: { unitIds: ['a'], targetUnitIds: ['a'] } }];
  const before = structuredClone(round);
  assert.equal(reviewScopes(round, 'scene').length, 1);
  assert.deepEqual(new Set(reviewScopes(round, 'scene')[0].unitIds), new Set(['a', 'b']));
  const consistency = reviewScopes(round, 'consistency');
  assert.deepEqual(new Set(consistency[0].readIds), new Set(['a', 'b']));
  assert.deepEqual(round, before);
});

test('conflicting consistency candidates require a versioned resolution and stale resolution issues stay out', () => {
  const units = [unit('a', 1), unit('b', 1)], round = roundFor(units,
    { glossary: { entries: [{ id: 'term', unitIds: ['a', 'b'] }] } });
  round.story.characters = [{ id: 'person', scope: { unitIds: ['a', 'b'], targetUnitIds: ['a', 'b'] } }];
  const scene = task(round, reviewScopes(round, 'scene')[0], 'scene', [], [],
    { reviewCandidate: { issues: [{ unitId: 'a', resolution: 'open', message: 'Check conflicting wording' }] } });
  const scopes = reviewScopes(round, 'consistency', [scene]);
  const one = task(round, scopes[0], 'consistency', [scene], [{ id: 'a', translation: 'First proposal', notes: '' }]);
  const two = task(round, scopes[0], 'consistency', [scene, one], [{ id: 'a', translation: 'Second proposal', notes: '' }]);
  const tasks = [scene, one, two];
  assert.equal(reviewConflicts(round, tasks).length, 1);
  const resolveScope = reviewResolutionScopes(round, tasks)[0];
  const resolution = task(round, resolveScope, 'resolve', tasks, [{ id: 'a', translation: 'Settled proposal', notes: '' }],
    { reviewCandidate: { issues: [{ id: 'valid-resolution-issue', unitId: 'a' }] } });
  const stale = { ...resolution, reviewScopeVersion: 'stale', reviewCandidate: { issues: [{ id: 'stale-issue', unitId: 'a' }] } };
  const outcome = reviewOutcome(round, [...tasks, resolution, stale]);
  assert.equal(outcome.units[0].translation, 'Settled proposal'); assert.equal(outcome.unresolved.length, 0);
  assert.deepEqual(outcome.issues.map(issue => issue.id), ['valid-resolution-issue']);
  const updatedTasks = [scene, one, { ...two, candidateRecords: [{ id: 'a', translation: 'Updated second proposal', notes: '' }] }];
  const pending = reviewOutcome(round, [...updatedTasks, resolution]);
  assert.equal(pending.units[0].translation, 'Current a'); assert.equal(pending.unresolved.length, 1);
  assert.equal(currentReviewTasks(round, [...updatedTasks, resolution], 'resolve').length, 0);
});

test('candidate records outside their assigned target IDs never enter the prospective view', () => {
  const round = roundFor(separateBatches()), scope = reviewScopes(round, 'scene')[0];
  const invalid = task(round, scope, 'scene', [], [{ id: 'b', translation: 'Out of scope', notes: '' }]);
  assert.equal(reviewView(round, [invalid], 'consistency').units.find(unit => unit.id === 'b').translation, 'Current b');
});

test('canonical glossary refresh invalidates only scopes that use the actual changed term', () => {
  const units = separateBatches(unit('a', 1, { source: 'Alpha returns.' }), unit('b', 2, { source: 'A quiet morning.' }));
  const glossary = { entries: [{ id: 'alpha', source: 'Alpha', translation: '甲', status: 'confirmed', revision: 1, unitIds: ['a'] },
    { id: 'unused', source: 'Unused', translation: '旧', status: 'confirmed', revision: 1, unitIds: [] }] };
  const round = roundFor(units, { glossary }), scopes = reviewScopes(round, 'scene');
  const tasks = scopes.map(scope => task(round, scope, 'scene'));
  const unusedChanged = { entries: glossary.entries.map(entry => entry.id === 'unused' ? { ...entry, translation: '新', revision: 2 } : entry) };
  const unchanged = refreshReviewRound(round, units, round.story, unusedChanged);
  assert.equal(unchanged.round, round); assert.equal(unchanged.glossaryChanged, false);
  const usedChanged = { entries: glossary.entries.map(entry => entry.id === 'alpha' ? { ...entry, translation: '人工名', revision: 2 } : entry) };
  const refreshed = refreshReviewRound(round, units, round.story, usedChanged);
  assert.equal(refreshed.glossaryChanged, true); assert.deepEqual(refreshed.changedIds, []);
  assert.equal(refreshed.round.glossary.entries[0].translation, '人工名');
  assert.deepEqual(currentReviewTasks(refreshed.round, tasks, 'scene').map(task => task.reviewScopeId), [scopes[1].id]);
});

test('refreshed occurrence translations do not invalidate already paid review candidates', () => {
  const units = separateBatches(unit('a', 1, { source: 'Alpha returns.' }));
  const entry = { id: 'alpha', source: 'Alpha', translation: '甲', status: 'confirmed', revision: 1, evidenceHash: 'basis-a', unitIds: ['a'],
    evidence: [{ unitId: 'a', source: units[0].source, translationState: 'untranslated' }] };
  const glossary = { entries: [entry], hash: glossaryHash([entry]) }, round = roundFor(units, { glossary });
  const tasks = reviewScopes(round, 'scene').map(scope => task(round, scope, 'scene', [],
    [{ id: scope.unitIds[0], translation: 'Saved paid candidate', notes: '' }]));
  const entries = [{ ...entry, evidence: [{ ...entry.evidence[0], translationState: 'accepted', currentTranslation: units[0].translation }] }];
  const refreshed = refreshReviewRound(round, units, round.story, { entries, hash: glossaryHash(entries) });
  assert.equal(refreshed.round, round); assert.equal(refreshed.glossaryChanged, false);
  assert.deepEqual(currentReviewTasks(refreshed.round, tasks, 'scene'), tasks);
  assert.deepEqual(round.glossary.entries[0].evidence, entry.evidence);
});

test('a genuine glossary update does not refresh unrelated frozen occurrence evidence', () => {
  const units = separateBatches(unit('a', 1, { source: 'Alpha returns.' }), unit('b', 2, { source: 'Beta returns.' }));
  const entries = ['Alpha', 'Beta'].map((source, index) => ({ id: source, source, translation: index ? '乙' : '甲', status: 'confirmed', revision: 1,
    evidenceHash: `basis-${source}`, unitIds: [index ? 'b' : 'a'], evidence: [{ unitId: index ? 'b' : 'a', translationState: 'untranslated' }] }));
  const glossary = { entries, hash: glossaryHash(entries) }, round = roundFor(units, { glossary });
  const scopes = reviewScopes(round, 'scene'), tasks = scopes.map(scope => task(round, scope, 'scene'));
  const next = entries.map((entry, index) => ({ ...entry, ...(index ? {} : { translation: '阿尔法', revision: 2 }),
    evidence: entry.evidence.map(item => ({ ...item, translationState: 'accepted', currentTranslation: 'Refreshed occurrence' })) }));
  const refreshed = refreshReviewRound(round, units, round.story, { entries: next, hash: glossaryHash(next) });
  assert.equal(refreshed.glossaryChanged, true);
  assert.deepEqual(refreshed.round.glossary.entries[1], entries[1]);
  assert.equal(refreshed.round.glossary.hash, glossaryHash(refreshed.round.glossary.entries));
  assert.deepEqual(currentReviewTasks(refreshed.round, tasks, 'scene').map(task => task.reviewScopeId), [scopes[1].id]);
});

test('visible glossary decisions, source revisions and target associations still refresh the review material', () => {
  const units = separateBatches(unit('a', 1, { source: 'Alpha returns.' }));
  const entry = { id: 'alpha', source: 'Alpha', translation: '甲', category: 'name', status: 'confirmed', revision: 1, evidenceHash: 'basis-a',
    unitIds: ['a'], aliases: [], notes: '', scope: {}, evidence: [{ unitId: 'a', source: units[0].source }] };
  const glossary = { entries: [entry], hash: glossaryHash([entry]) }, round = roundFor(units, { glossary });
  for (const patch of [{ translation: '新的译名' }, { aliases: ['另一个译名'] }, { scope: { semanticScope: 'another-sense' } },
    { notes: 'A corrected meaning.' }, { status: 'pending' }, { revision: 2 },
    { evidenceHash: 'new-source-basis', revision: 2, evidence: [{ ...entry.evidence[0], source: 'Changed source basis.' }] }, { unitIds: ['a', 'b'] }]) {
    const entries = [{ ...entry, ...patch }], refreshed = refreshReviewRound(round, units, round.story, { entries, hash: glossaryHash(entries) });
    assert.equal(refreshed.glossaryChanged, true, `A semantic change must remain visible: ${Object.keys(patch)}`);
    assert.deepEqual(refreshed.round.glossary.entries[0], entries[0]);
    if (patch.unitIds) { assert.deepEqual(refreshed.round.glossary.entries[0].unitIds, ['a', 'b']); assert.deepEqual(reviewScopes(refreshed.round, 'consistency'), []); }
    else assert.equal(currentReviewTasks(refreshed.round, [task(round, reviewScopes(round, 'scene')[0], 'scene')], 'scene').length, 0);
  }
});

test('host-only context changes do not invalidate review material but protected control meanings do', () => {
  const units = [unit('a', 1, { context: { file: 'neutral.json', event: 1, adaptationLocator: { path: 'old-host-path' },
    controlBindings: { '{{CTRL1}}': '\\N[1]' } } })], round = roundFor(units);
  const technicalChange = [{ ...units[0], context: { ...units[0].context, adaptationLocator: { path: 'new-host-path' } } }];
  assert.equal(refreshReviewRound(round, technicalChange).round, round);
  const controlChange = [{ ...units[0], context: { ...units[0].context, controlBindings: { '{{CTRL1}}': '\\N[2]' } } }];
  assert.deepEqual(refreshReviewRound(round, controlChange).changedIds, ['a']);
});

test('independent complete scenes share transport batches without rewriting their story', () => {
  const units = Array.from({ length: 544 }, (_, index) => unit(`ui-${index}`, index));
  const round = roundFor(units), original = structuredClone(round);
  const scenes = reviewScopes(round, 'scene'), consistency = reviewScopes(round, 'consistency');
  assert.equal(round.story.scenes.length, 544);
  assert.equal(scenes.length, 34); assert.equal(consistency.length, 0);
  for (const scopes of [scenes]) {
    assert.ok(scopes.every(scope => scope.unitIds.length === REQUEST_BATCH_LIMITS.maxUnits));
    assert.deepEqual(scopes.flatMap(scope => scope.unitIds), units.map(unit => unit.id));
    assert.ok(scopes.every(scope => new Set(scope.readIds).size === scope.readIds.length));
  }
  assert.deepEqual(reviewScopes(round, 'scene'), scenes); assert.deepEqual(round, original);
});

test('oversized scopes remain whole and sync ownership is merged before transport packing', () => {
  const oversized = roundFor([...Array.from({ length: 17 }, (_, index) => unit(`large-${index}`, 1)), unit('b', 2), unit('c', 3)]);
  const scopes = reviewScopes(oversized, 'scene');
  assert.equal(scopes.length, 2); assert.equal(scopes[0].unitIds.length, 17);
  assert.equal(scopes[0].id, oversized.story.scenes[0].id); assert.equal(scopes[1].unitIds.length, 2);
  const units = Array.from({ length: 33 }, (_, index) => unit(`linked-${index}`, index,
    [0, 16].includes(index) ? { context: { file: 'neutral.json', event: index, syncGroup: 'linked' } } : {}));
  const round = roundFor(units);
  round.story.scenes[1].scope.unitIds.push(units[0].id);
  const before = structuredClone(round), linked = reviewScopes(round, 'scene');
  assert.ok(linked.some(scope => scope.unitIds.includes('linked-0') && scope.unitIds.includes('linked-16')));
  const ids = linked.flatMap(scope => scope.unitIds);
  assert.equal(ids.length, 33); assert.equal(new Set(ids).size, 33);
  assert.ok(linked.every(scope => scope.unitIds.length <= 16 && new Set(scope.readIds).size === scope.readIds.length));
  assert.deepEqual(round, before);
});

test('enabling transport preserves 94 completed candidates and paid partial scopes without pinning the next stage', () => {
  const units = Array.from({ length: 160 }, (_, index) => unit(`saved-${index}`, index)), round = roundFor(units);
  delete round.scopeTransport;
  const scopes = reviewScopes(round, 'scene');
  const tasks = scopes.slice(0, 94).map((scope, index) => task(round, scope, 'scene', [],
    [{ id: units[index].id, translation: index < 3 ? `Edited ${index}` : units[index].translation, notes: '' }],
    { reviewChangedIds: index < 3 ? [units[index].id] : [] }));
  tasks.push(task(round, scopes[94], 'scene', [], [{ id: units[94].id, translation: 'Partial candidate', notes: '' }], { status: 'paused' }));
  tasks.push(task(round, scopes[95], 'scene', [], [], { status: 'paused', requestHistory: [{ transportRequests: 1 }] }));
  tasks.push(task(round, scopes[96], 'scene', [], [], { status: 'paused', evidenceReplies: [{ returnedIds: [units[96].id] }] }));
  const unstarted = task(round, scopes[97], 'scene', [], [], { status: 'queued', requestCount: 1,
    requestHistory: [{ status: 'failed', code: 'PRESEND_STALE', transportRequests: 0 }] });
  tasks.push(unstarted);
  const before = structuredClone({ round, tasks }), next = prepareReviewTransport(round, tasks);
  assert.equal(next.revision, 1); assert.equal(next.scopeTransport.pinned.scene.length, 97);
  assert.deepEqual(next.scopeTransport.pinned.consistency, []);
  assert.deepEqual(currentReviewTasks(next, tasks, 'scene').map(task => task.id), tasks.slice(0, 97).map(task => task.id));
  const nextScopes = reviewScopes(next, 'scene');
  assert.equal(nextScopes.length, 101);
  for (const saved of tasks.slice(0, 97)) {
    const scope = nextScopes.find(scope => scope.id === saved.reviewScopeId);
    assert.equal(reviewScopeVersion(next, scope, tasks, 'scene'), saved.reviewScopeVersion);
  }
  const view = reviewView(next, tasks, 'consistency');
  assert.equal(view.units[0].translation, 'Edited 0'); assert.equal(view.units[94].translation, units[94].translation);
  assert.equal(reviewScopes(next, 'consistency', tasks).length, 0);
  assert.equal(prepareReviewTransport(next, tasks), next);
  assert.deepEqual({ round, tasks }, before);
});

test('existing paid consistency receipts survive without reviving the old all-character scheduler', () => {
  const units = Array.from({ length: 33 }, (_, index) => unit(`consistency-${index}`, index)), round = roundFor(units);
  delete round.scopeTransport;
  const scope = index => ({ id: `old-person-${index}`, unitIds: [units[index].id], readIds: [units[index].id] });
  const done = task(round, scope(0), 'consistency', [], [{ id: units[0].id, translation: 'Saved consistency', notes: '' }]);
  const reading = task(round, scope(1), 'consistency', [], [{ id: units[1].id, translation: 'Saved partial', notes: '' }],
    { status: 'paused', reviewedUnitIds: [units[1].id] });
  const unverified = task(round, scope(2), 'consistency', [], [{ id: units[2].id, translation: 'Streamed only', notes: '' }], { status: 'paused' });
  const tasks = [done, reading, unverified], next = prepareReviewTransport(round, tasks);
  assert.deepEqual(next.scopeTransport.pinned.scene, []);
  assert.deepEqual(next.scopeTransport.pinned.consistency, [scope(0).id, scope(1).id]);
  assert.equal(reviewScopes(next, 'scene').length, 3); assert.equal(reviewScopes(next, 'consistency', tasks).length, 0);
  assert.deepEqual(paidConsistencyTasks(next, tasks).map(task => task.id), [done.id, reading.id]);
  assert.deepEqual(currentReviewTasks(next, tasks, 'consistency').map(task => task.id), [done.id, reading.id]);
  const outcome = reviewOutcome(next, tasks);
  assert.equal(outcome.units[0].translation, 'Saved consistency'); assert.equal(outcome.units[1].translation, 'Saved partial');
  assert.equal(outcome.units[2].translation, units[2].translation);
  const refreshed = refreshReviewRound(next, units.map((value, index) => index === 1 ? { ...value, revision: 2 } : value)).round;
  assert.deepEqual(paidConsistencyTasks(refreshed, tasks).map(task => task.id), [done.id]);
});

const nameVote = (id, translation, extra = {}) => unit(id, id, { status: 'translated', source: `Mina speaks ${id}.`, translation: `${translation}说话。`,
  termChoices: [{ source: 'Mina', translation }], context: { actorId: 1, speaker: 'Mina', file: 'neutral.json', event: id }, ...extra });

test('local independent votes normalize only a proven complete name field and target only remaining minority wording', () => {
  const units = [unit('name', 0, { status: 'translated', kind: 'character_name', source: 'Mina', translation: '美娜', context: { actorId: 1 } }),
    ...Array.from({ length: 9 }, (_, index) => nameVote(`majority-${index}`, '米娜')), nameVote('minority', '美娜'), unit('unrelated', 90)];
  const round = roundFor(units), before = structuredClone(round);
  const scenes = reviewScopes(round, 'scene').map(scope => task(round, scope, 'scene'));
  const view = reviewView(round, scenes, 'consistency');
  assert.equal(view.units[0].translation, '米娜');
  assert.equal(view.units.find(row => row.id === 'minority').translation, '美娜说话。', 'Dialogue is never globally replaced');
  const scopes = reviewScopes(round, 'consistency', scenes);
  assert.deepEqual(scopes.flatMap(scope => scope.unitIds), ['minority']);
  assert.match(scopes[0].reason, /Mina/);
  assert.equal(reviewGlossary(round, scenes).entries[0].recommended, '米娜');
  assert.deepEqual(round, before, 'Host voting must not mutate the frozen round or formal text');
  const owner = reviewScopes(round, 'scene').find(scope => scope.unitIds.includes('minority'));
  const corrected = scenes.map(value => value.reviewScopeId === owner.id ? { ...value,
    candidateRecords: [{ id: 'minority', translation: '米娜说话。', notes: '' }], reviewChangedIds: ['minority'] } : value);
  assert.deepEqual(reviewScopes(round, 'consistency', corrected), [], 'Already corrected scene wording must not be purchased again');
});

test('ties and unclear identities stay confined to evidenced term occurrences rather than every character line', () => {
  const units = [nameVote('left', '米娜', { context: { file: 'neutral.json', event: 1 } }),
    nameVote('right', '美娜', { context: { file: 'neutral.json', event: 2 } }), ...Array.from({ length: 40 }, (_, index) => unit(`healthy-${index}`, index))];
  const round = roundFor(units); round.story.characters = [{ id: 'broad-person', unitIds: units.map(row => row.id) }];
  const scopes = reviewScopes(round, 'consistency');
  assert.deepEqual(new Set(scopes.flatMap(scope => scope.unitIds)), new Set(['left', 'right']));
  assert.equal(reviewRoundProgress(round, [], 'consistency').total, 2);
});

test('open scene questions get one stable targeted owner and later saved review closes the old open issue', () => {
  const round = roundFor([unit('question', 1), unit('retained', 2), unit('healthy', 3)]);
  const scene = task(round, reviewScopes(round, 'scene')[0], 'scene', [], [], { reviewCandidate: { issues: [
    { unitId: 'question', kind: 'needs_evidence', resolution: 'open', message: 'Which room?' },
    { unitId: 'retained', kind: 'source_ambiguity', resolution: 'retained', message: 'Original deliberately ambiguous.' },
  ] } });
  const [scope] = reviewScopes(round, 'consistency', [scene]);
  assert.deepEqual(scope.unitIds, ['question']);
  const resolved = task(round, scope, 'consistency', [scene], [], { reviewCandidate: { issues: [] } });
  assert.deepEqual(reviewScopes(round, 'consistency', [scene, resolved]), [scope], 'A saved new scope must not invalidate itself');
  assert.equal(reviewStageComplete(round, [scene, resolved], 'consistency'), true);
  assert.deepEqual(reviewOutcome(round, [scene, resolved]).issues.map(issue => issue.unitId), ['retained']);
});

test('old paid hashes are checked against their original material before new local name normalization', () => {
  const units = [unit('name', 0, { status: 'translated', kind: 'character_name', source: 'Mina', translation: '美娜', context: { actorId: 1 },
    terminologyNormalization: { sourceHash: 'obsolete-source', originalTranslation: '过期译名', appliedTranslation: '美娜' } }),
    ...Array.from({ length: 3 }, (_, index) => nameVote(`majority-${index}`, '米娜'))];
  const round = roundFor(units), scope = { id: 'legacy-person', unitIds: ['name'], readIds: units.map(value => value.id) };
  const paid = task(round, scope, 'consistency', [], [{ id: 'name', translation: '已付费核定名', notes: '' }]);
  paid.reviewReadIds = scope.readIds;
  paid.reviewScopeVersion = reviewScopeVersion(round, scope, [], 'consistency', new Map(round.units.map(value => [value.id, value])));
  assert.equal(reviewView(round, [], 'consistency').units[0].translation, '米娜');
  assert.equal(reviewView(round, [], 'consistency').units[0].terminologyNormalization.originalTranslation, '美娜');
  assert.deepEqual(paidConsistencyTasks(round, [paid]), [paid]);
  assert.equal(reviewOutcome(round, [paid]).units[0].translation, '已付费核定名');
});

test('overlapping term disagreements and explicit questions share one target without rereviewing unrelated text', () => {
  const round = roundFor([nameVote('majority-a', '米娜'), nameVote('majority-b', '米娜'), nameVote('minority', '美娜'), unit('healthy', 3)]);
  const scene = task(round, reviewScopes(round, 'scene')[0], 'scene', [], [], { reviewCandidate: {
    issues: [{ unitId: 'minority', resolution: 'open', message: 'Verify this name in context.' }] } });
  const scopes = reviewScopes(round, 'consistency', [scene]);
  assert.equal(scopes.length, 1); assert.deepEqual(scopes[0].unitIds, ['minority']);
  assert.match(scopes[0].reason, /Mina/); assert.match(scopes[0].reason, /Verify this name/);
});

test('an unfinished round without optional glossary data can finish healthy scene work locally', () => {
  const round = roundFor([unit('healthy', 1)]);
  delete round.glossary;
  const scene = task(round, reviewScopes(round, 'scene')[0], 'scene');
  assert.deepEqual(reviewScopes(round, 'consistency', [scene]), []);
  assert.equal(reviewStageComplete(round, [scene], 'consistency'), true);
  assert.deepEqual(reviewGlossary(round, [scene]).entries, []);
  assert.deepEqual(reviewOutcome(round, [scene]).units, round.units);
});

test('retained paid partial work contributes only reconciled text and issues, not the latest streamed page', () => {
  const round = roundFor([unit('saved', 1), unit('streamed', 2)]);
  const scope = { id: 'old-character', unitIds: ['saved', 'streamed'], readIds: ['saved', 'streamed'] };
  const paid = task(round, scope, 'consistency', [], [{ id: 'saved', translation: 'Paid validated value' }, { id: 'streamed', translation: 'Unvalidated value' }],
    { status: 'paused', reviewedUnitIds: ['saved'], reviewReadIds: scope.readIds,
      reviewCandidate: { issues: [{ unitId: 'saved', kind: 'correction', resolution: 'fixed', message: 'Validated change' },
        { unitId: 'streamed', kind: 'needs_evidence', resolution: 'open', message: 'Not reconciled yet' }] } });
  const outcome = reviewOutcome(round, [paid]);
  assert.equal(outcome.units[0].translation, 'Paid validated value');
  assert.equal(outcome.units[1].translation, 'Current streamed');
  assert.deepEqual(outcome.issues.map(issue => issue.unitId), ['saved']);
});

const menuOptions = { projectId: 'neutral', sourceLanguage: 'en', targetLanguage: 'zh-Hans' };
function menuUnit(group, member, { source = 'Cancel', translation = '取消', context = {}, proof = {}, ...extra } = {}) {
  const id = `${group}-${member}`, file = `${id}.tscn`;
  return unit(id, 0, { status: 'translated', kind: 'ui_text', source, sourceHash: sha256(source), translation, tokens: [],
    context: { file, protectedControlSyntax: 'rpgmaker-v1', ...context }, nativeButtonProof: {
      version: 'godot-confirmation-cancel-1', controlClass: 'ConfirmationDialog', action: 'cancel', semanticScope: 'confirmation-dialog',
      locator: { file, target: { start: 10, end: 30, render: 'quoted' } }, constraints: { presentation: group }, ...proof,
    }, ...extra });
}
function checkScene(round, { editedId, issueId } = {}) {
  const byId = new Map(round.units.map(unit => [unit.id, unit]));
  return reviewScopes(round, 'scene').map(scope => {
    const records = scope.unitIds.map(id => ({ id, translation: id === editedId ? '放弃' : byId.get(id).translation, notes: byId.get(id).notes }));
    return task(round, scope, 'scene', [], records, { reviewedUnitIds: scope.unitIds, reviewChangedIds: scope.unitIds.includes(editedId) ? [editedId] : [],
      reviewCandidate: { issues: scope.unitIds.includes(issueId) ? [{ unitId: issueId, kind: 'needs_evidence', resolution: 'open', message: '菜单动作需要证据' }] : [] } });
  });
}
const coverageCounts = coverage => Object.fromEntries(Object.entries(Object.groupBy(Object.values(coverage), stamp => stamp.kind))
  .map(([kind, stamps]) => [kind, stamps.length]));

test('freezes 20 equivalent pairs at ten percent, sends four physical targets including two high-risk menus, and keeps coverage fresh on reopen', () => {
  const menus = Array.from({ length: 20 }, (_, group) => ['a', 'b'].map(member => menuUnit(group, member))).flat();
  const risky = [menuUnit('risk', 'condition', { context: { condition: 'Door is unlocked.' } }),
    menuUnit('risk', 'unproven', { nativeButtonProof: undefined })];
  const units = [...menus, ...risky];
  assert.equal(checkScene(roundFor(units, { buttonOptions: menuOptions })).flatMap(value => value.unitIds).length, 42);
  const round = roundFor(units, { lowRiskMenuReviewPercent: 10, buttonOptions: menuOptions });
  assert.equal(round.menuReview.groups.length, 20);
  assert.equal(round.menuReview.groups.filter(group => group.selected).length, 2);
  const sceneTasks = checkScene(round), reviewed = sceneTasks.flatMap(value => value.unitIds);
  assert.equal(reviewed.length, 4);
  assert.ok(risky.every(unit => reviewed.includes(unit.id)));
  assert.deepEqual(reviewScopes(round, 'consistency', sceneTasks), []);
  const outcome = reviewOutcome(round, sceneTasks);
  assert.deepEqual(coverageCounts(outcome.coverage), { reviewed: 4, representative: 2, exempt: 36 });
  assert.deepEqual(coverageCounts(Object.fromEntries(menus.map(unit => [unit.id, outcome.coverage[unit.id]]))), { reviewed: 2, representative: 2, exempt: 36 });
  const reopened = JSON.parse(JSON.stringify({ round, sceneTasks }));
  assert.equal(reviewStageComplete(reopened.round, reopened.sceneTasks, 'scene'), true);
  assert.deepEqual(reviewScopes(reopened.round, 'consistency', reopened.sceneTasks), []);
  const finished = menus.map(unit => ({ ...unit, status: outcome.coverage[unit.id].kind === 'reviewed' ? 'proofread' : 'translated', reviewCoverage: outcome.coverage[unit.id] }));
  assert.equal(finished.filter(unit => !isReviewCovered(unit, 'all', menuOptions)).length, 0);
  assert.ok(finished.every(unit => currentReviewCoverage(unit)?.roundId === round.id));
  const full = roundFor(finished, { mode: 'proofreading', lowRiskMenuReviewPercent: 10, buttonOptions: menuOptions });
  assert.equal(full.menuReview, undefined);
  assert.equal(finished.filter(unit => !isReviewCovered(unit, 'proofreading')).length, 40);
  assert.equal(checkScene(full).flatMap(value => value.unitIds).length, 40);
});

test('a representative correction or open evidence question requires independent review of its peer', () => {
  const units = [menuUnit('single', 'a'), menuUnit('single', 'b')];
  const round = roundFor(units, { lowRiskMenuReviewPercent: 100, buttonOptions: menuOptions });
  const [group] = round.menuReview.groups;
  const peer = units.find(unit => unit.id !== group.representativeId);
  for (const change of [{ editedId: group.representativeId }, { issueId: group.representativeId }]) {
    const sceneTasks = checkScene(round, change);
    const scopes = reviewScopes(round, 'consistency', sceneTasks);
    assert.ok(scopes.flatMap(scope => scope.unitIds).includes(peer.id));
    assert.notEqual(reviewOutcome(round, sceneTasks).coverage[peer.id]?.kind, 'representative');
    const consistency = scopes.map(scope => task(round, scope, 'consistency', sceneTasks,
      scope.unitIds.map(id => ({ id, translation: '取消', notes: '' })), { reviewedUnitIds: scope.unitIds }));
    assert.equal(reviewOutcome(round, [...sceneTasks, ...consistency]).coverage[peer.id].kind, 'reviewed');
  }
  const terminalOnly = checkScene(round).map(task => ({ ...task, reviewedUnitIds: [] }));
  assert.equal(reviewOutcome(round, terminalOnly).coverage[group.representativeId].kind, 'needs_evidence');
  assert.ok(reviewScopes(round, 'consistency', terminalOnly).flatMap(scope => scope.unitIds).includes(peer.id));
});

test('host-only button proof leaves an existing unsampled paid scope reusable', () => {
  const menu = menuUnit('no-sampling', 'a');
  const round = roundFor([{ ...menu, nativeButtonProof: undefined }]);
  const [paid] = checkScene(round);
  const reopened = refreshReviewRound(round, [menu]).round;
  assert.deepEqual(currentReviewTasks(reopened, [paid], 'scene'), [paid]);
});

test('sampling peels per-position doubts, refuses weak equivalence and takes a ceiling within each register', () => {
  const safe = [menuUnit('formal-a', 'a', { proof: { constraints: { register: 'formal', presentation: 'a' } } }),
    menuUnit('formal-a', 'b', { proof: { constraints: { register: 'formal', presentation: 'a' } }, notes: '人工备注', notesOrigin: 'human' }),
    menuUnit('formal-b', 'a', { proof: { constraints: { register: 'formal', presentation: 'b' } } }), menuUnit('plain-a', 'a'), menuUnit('plain-b', 'a')];
  const risky = [menuUnit('diff', 'a'), menuUnit('diff', 'b', { translation: '放弃' }), menuUnit('marked', 'a', { context: { itemAmbiguity: true } }),
    menuUnit('long', 'a', { translation: '一'.repeat(17) }), menuUnit('lines', 'a', { translation: '取\n消' }),
    menuUnit('custom', 'a', { source: 'The prince' }), menuUnit('translated-plot', 'a', { translation: '前往下一章' }),
    menuUnit('controlled', 'a', { source: 'Cancel{{LINE1}}', tokens: ['{{LINE1}}'], controls: { '{{LINE1}}': '\n' } })];
  const round = roundFor([...safe, ...risky], { lowRiskMenuReviewPercent: 1, buttonOptions: menuOptions });
  assert.equal(round.menuReview.groups.length, 4);
  assert.equal(round.menuReview.groups.filter(group => group.selected).length, 2);
  const reviewed = new Set(checkScene(round).flatMap(value => value.unitIds));
  assert.ok(risky.every(unit => reviewed.has(unit.id)));
  assert.ok(reviewed.has('formal-a-b'));
  const unchecked = round.menuReview.groups.find(group => !group.selected).members[0].id;
  const refreshed = refreshReviewRound(round, round.units, undefined, undefined, { reviewIssueUnitIds: [unchecked] }).round;
  assert.deepEqual(refreshed.menuReview, round.menuReview);
  assert.ok(reviewScopes(refreshed, 'consistency', checkScene(refreshed)).flatMap(scope => scope.unitIds).includes(unchecked));
});

test('consistency routes an omitted term choice only if the current scene candidate still misses the locked name', () => {
  const locked = unit('locked', 0, { status: 'proofread', kind: 'character_name', source: 'Rin', translation: '凛',
    confirmation: { source: 'human' }, context: { actorId: 1 } });
  const line = unit('line', 0, { status: 'translated', source: 'Rin speaks.', translation: '铃开口。' });
  const units = [locked, line];
  const glossary = scanTerminology(units, undefined, 'zh-Hans');
  const round = roundFor(units, { glossary });
  const [scene] = reviewScopes(round, 'scene');
  assert.deepEqual(scene.unitIds, ['line']);
  const [scope] = reviewScopes(round, 'consistency', [task(round, scene, 'scene')]);
  assert.deepEqual(scope.unitIds, ['line']);
  assert.equal(scope.lockedNameChecks[0].canonical, '凛');
  assert.equal(scope.lockedNameChecks[0].sourceSegment, 'Rin');
  const corrected = task(round, scene, 'scene', [], [{ id: 'line', translation: '「凛」开口。', notes: '' }]);
  assert.deepEqual(reviewScopes(round, 'consistency', [corrected]), []);
  const adjudicatedUnits = [locked, { ...line, lockedNameReviews: [{ stamp: scope.lockedNameChecks[0].stamp, outcome: 'retain_pronoun' }] }];
  assert.deepEqual(reviewScopes(roundFor(adjudicatedUnits, { glossary }), 'consistency'), []);
});

test('a directed name check reads linked display siblings without adding unsolicited targets', () => {
  const canon = unit('canon', 0, { status: 'proofread', kind: 'character_name', source: 'Rin', translation: '凛', manualLock: true, context: { actorId: 1 } });
  const line = unit('question', 0, { status: 'translated', source: 'Rin speaks.', translation: '铃开口。', context: { file: 'a.json', syncGroup: 'linked' } });
  const sibling = unit('sibling', 0, { status: 'translated', source: 'She speaks.', translation: line.translation, context: { file: 'b.json', syncGroup: 'linked' } });
  const units = [canon, line, sibling];
  const round = roundFor(units, { glossary: scanTerminology(units, undefined, 'zh-Hans') });
  const [scope] = reviewScopes(round, 'consistency', checkScene(round));
  assert.deepEqual(scope.unitIds, [line.id]);
  assert.deepEqual(new Set(scope.readIds), new Set([line.id, sibling.id]));
  const issueRound = roundFor(units, { mode: 'review-issues', targetIds: [line.id] });
  const [scene] = reviewScopes(issueRound, 'scene');
  assert.deepEqual(scene.unitIds, [line.id]);
  assert.ok(scene.readIds.includes(sibling.id));
});
