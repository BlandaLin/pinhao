import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sha256 } from '../exchange/index.mjs';
import { createDependencySnapshot, dependencyHash, dependenciesFresh, createReadReceipt, createQueryReceipt,
  createSemanticState, createSemanticContext, publishSemanticDecisions, freshSemanticPreparation, retainDependencySnapshot,
  createVoiceBinding, voiceBindingFresh, provenButtonEquivalence, buttonReuseInput, buttonReuseInputMatches } from './semantic-state.mjs';

const row = (id, patch = {}) => ({ id, source: 'Rose', sourceHash: `source-${id}`, translation: 'Rose', notes: '',
  context: { file: 'scene.json', speaker: id }, tokens: [], revision: 0, status: 'pending', ...patch });
const base = () => [row('actor'), row('item', { kind: 'database_name', context: { file: 'Items.json' } })];
const decide = (units, extra = {}) => ({ id: 'rose-person', entity: 'actor:Rose', sense: 'person name',
  scope: { unitIds: [units[0].id] }, translation: '萝丝', evidenceIds: [units[0].id], expectedRevision: 0, ...extra });
const publish = (units, extra, state, options) => publishSemanticDecisions(state, [decide(units, extra)],
  { units, receipts: units.map(unit => createReadReceipt(unit, { translation: false })), ...options });

test('dependency snapshots survive JSON persistence and preserve unrelated work', () => {
  const units = base(), snapshot = createDependencySnapshot({ units: [units[0]], promptVersion: 'v1', targetLanguage: 'zh-Hans' });
  const restored = JSON.parse(JSON.stringify(snapshot));
  assert.equal(dependencyHash(restored), dependencyHash(snapshot));
  assert.equal(dependenciesFresh(restored, { units, promptVersion: 'v1', targetLanguage: 'zh-Hans' }), true);
  assert.equal(dependenciesFresh(restored, { units: [units[0], row('item', { source: 'changed' })] }), true);
  assert.equal(dependenciesFresh(restored, { units, promptVersion: 'v2' }), false);
  assert.equal(dependenciesFresh(restored, { units, targetLanguage: 'en' }), false);
});

test('empty voice selections retain legacy hashes and detect newly applicable cards', () => {
  const units = base(), targetIds = ['actor', 'item'];
  const plan = { targetRefs: [['actor', 'u1'], ['item', 'u2']], maxCharacters: 1024 };
  const legacy = createDependencySnapshot({ units }), empty = createDependencySnapshot({ units, voiceBinding: createVoiceBinding(targetIds, [], plan) });
  assert.equal(dependencyHash(empty), dependencyHash(legacy));
  const card = { id: 'voice-1', revision: 1, evidenceHash: 'evidence-1', targetIds: ['actor'] };
  assert.equal(dependenciesFresh(empty, { units, selectVoice: (ids, actualPlan) => {
    assert.deepEqual(ids, targetIds);
    assert.deepEqual(actualPlan, plan);
    return [card];
  } }), false);
  const retained = retainDependencySnapshot(empty, ['item']);
  assert.equal(dependencyHash(retained), dependencyHash(retainDependencySnapshot(legacy, ['item'])));
  assert.equal(dependenciesFresh(retained, { units, selectVoice: () => [card] }), true);
});

test('ordinary receipts replay the recorded batch and invalidate only targets of selected changed cards', () => {
  const units = base(), targetIds = ['actor', 'item'];
  const plan = { targetRefs: [['actor', 'u1'], ['item', 'u2']], maxCharacters: 700 };
  const cards = [{ id: 'actor-voice', revision: 1, evidenceHash: 'source-1', targetIds: ['actor'], value: 'display only' },
    { id: 'item-voice', revision: 2, evidenceHash: 'source-0', targetIds: ['item'] }];
  const snapshot = JSON.parse(JSON.stringify(createDependencySnapshot({ units, voiceBinding: createVoiceBinding(targetIds, cards, plan) })));
  assert.deepEqual(snapshot.voice.cards, cards.map(({ id, revision, evidenceHash, targetIds }) => ({ id, revision, evidenceHash, targetIds })));
  assert.equal(dependenciesFresh(snapshot, { units, selectVoice: () => cards }), true);
  assert.equal(dependenciesFresh(snapshot, { units }), false);
  for (const patch of [{ revision: 2 }, { evidenceHash: 'another-evidence' }, { targetIds: ['item'] }]) {
    const changed = [{ ...cards[0], ...patch }, cards[1]];
    assert.equal(dependenciesFresh(snapshot, { units, selectVoice: () => changed }), false);
  }
  const affected = { ...cards[0], revision: 2 };
  const item = retainDependencySnapshot(snapshot, ['item']);
  assert.equal(dependenciesFresh(item, { units, selectVoice: (ids, actualPlan) => {
    assert.deepEqual(ids, targetIds, 'capacity and ordering are recalculated for the original batch');
    assert.deepEqual(actualPlan, plan);
    return [affected, cards[1]];
  } }), true);
  assert.equal(voiceBindingFresh(snapshot.voice, () => [affected, cards[1]], ['actor']), false);
  assert.equal(voiceBindingFresh(snapshot.voice, () => [affected, cards[1]], ['item']), true);
});

for (const patch of [{ context: { speaker: 'changed' } }, { controls: { '{{C}}': '\\N[2]' } },
  { source: 'changed' }, { translation: '人工译文' }, { revision: 1 }, { notes: '人工备注' }, { locked: true }]) {
  test(`target dependency changes invalidate results: ${Object.keys(patch)}`, () => {
    const units = base(), snapshot = createDependencySnapshot({ units: [units[0]] });
    assert.equal(dependenciesFresh(snapshot, { units: [{ ...units[0], ...patch }, units[1]] }), false);
  });
}

test('source-only references allow independent translations while actual consumed translations remain bound', () => {
  const units = base(), snapshot = createDependencySnapshot({ units: [units[0]], referenceUnits: [units[1]] });
  const changed = [units[0], { ...units[1], translation: '玫瑰', revision: 1 }];
  assert.equal(dependenciesFresh(snapshot, { units: changed }), true);
  const consumed = createDependencySnapshot({ units: [units[0]], referenceUnits: [changed[1]] });
  assert.equal(dependenciesFresh(consumed, { units }), false);
  assert.equal(dependenciesFresh(snapshot, { units: [units[0], { ...units[1], notes: 'new generated note' }] }), true, 'Empty reference notes were not sent to the model');
  const noted = { ...units[1], notes: 'existing meaning evidence' };
  const noteSnapshot = createDependencySnapshot({ units: [units[0]], referenceUnits: [noted] });
  assert.equal(dependenciesFresh(noteSnapshot, { units: [units[0], { ...noted, notes: 'changed evidence' }] }), false);
});

test('supplementary reads invalidate the target even without a published decision', () => {
  const units = base(), snapshot = createDependencySnapshot({ units: [units[0]], receipts: [createReadReceipt(units[1])] });
  assert.equal(dependenciesFresh(snapshot, { units: [units[0], { ...units[1], source: 'changed' }] }), false);
});

test('selective CAS recovery retains unrelated candidates while keeping explicit evidence dependencies', () => {
  const units = base(), snapshot = createDependencySnapshot({ units });
  const changed = [{ ...units[0], notes: 'manual notes', revision: 1 }, units[1]];
  assert.equal(dependenciesFresh(snapshot, { units: changed }), false);
  const retained = retainDependencySnapshot(snapshot, ['item']);
  assert.equal(dependenciesFresh(retained, { units: changed }), true);
  const explicitRead = createDependencySnapshot({ units, receipts: [createReadReceipt(units[0])] });
  assert.equal(dependenciesFresh(retainDependencySnapshot(explicitRead, ['item']), { units: changed }), false);
  assert.equal(snapshot.targetIds.length, 2);
});

test('negative query receipts detect new hits, removals and changed existing evidence', () => {
  const units = base(), negative = createQueryReceipt(units, { text: 'Captain' });
  const snapshot = createDependencySnapshot({ units: [units[0]], receipts: [negative] });
  assert.equal(dependenciesFresh(snapshot, { units }), true);
  assert.equal(dependenciesFresh(snapshot, { units: [...units, row('late', { source: 'Captain Rose' })] }), false);
  const positive = createDependencySnapshot({ units: [units[0]], receipts: [createQueryReceipt(units, { ids: ['item'] })] });
  assert.equal(dependenciesFresh(positive, { units: [units[0]] }), false);
});

test('glossary dependencies bind the terms actually relevant to the request', () => {
  const units = base(), glossary = { entries: [{ source: 'Rose', translation: '萝丝', status: 'confirmed' }, { source: 'Moon', translation: '月亮', status: 'confirmed' }] };
  const snapshot = createDependencySnapshot({ units: [units[0]], glossary });
  assert.equal(dependenciesFresh(snapshot, { units, glossary: { entries: [glossary.entries[0], { source: 'Moon', translation: '月球' }] } }), true);
  assert.equal(dependenciesFresh(snapshot, { units, glossary: { entries: [{ source: 'Rose', translation: '玫瑰', status: 'confirmed' }] } }), false);
});

test('snapshot contexts share indexes and receipt hashes across preparation and dependency checks', () => {
  const units = base(), state = publish(units);
  const snapshot = createDependencySnapshot({ units: [units[0]], preparation: state,
    receipts: [createQueryReceipt(units, { text: 'Rose' })] });
  let sourceReads = 0;
  for (const unit of units) {
    const source = unit.source;
    Object.defineProperty(unit, 'source', { enumerable: true, get() { sourceReads++; return source; } });
  }
  const context = createSemanticContext(units);
  const preparation = freshSemanticPreparation(state, { units, context });
  assert.equal(dependenciesFresh(snapshot, { units, preparation, context }), true);
  const initialReads = sourceReads;
  assert.ok(initialReads > 0);
  assert.equal(dependenciesFresh(snapshot, { units, preparation: freshSemanticPreparation(state, { units, context }), context }), true);
  assert.equal(sourceReads, initialReads, 'the same snapshot validates cached receipts without re-reading unit content');
  assert.deepEqual(preparation, freshSemanticPreparation(state, { units }));
});

test('empty semantic preparation skips project indexing', () => {
  const units = new Proxy([], { get(target, key) {
    if (key === Symbol.iterator) throw new Error('project scan');
    return Reflect.get(target, key);
  } });
  assert.deepEqual(freshSemanticPreparation(undefined, { units }), createSemanticState());
});

test('new snapshot contexts recheck source, manual changes, query membership and relevant glossary', () => {
  const units = base(), context = createSemanticContext(units), glossary = { entries: [{ source: 'Rose', translation: '萝丝', status: 'confirmed' }] };
  const snapshot = createDependencySnapshot({ units: [units[0]], glossary, receipts: [createQueryReceipt(units, { text: 'Captain' })] });
  assert.equal(dependenciesFresh(snapshot, { units, glossary, context }), true);
  for (const patch of [{ source: 'Changed' }, { translation: '用户译文', revision: 1 }, { notes: '用户备注' }, { manualLock: true }]) {
    const changed = [{ ...units[0], ...patch }, units[1]];
    assert.equal(dependenciesFresh(snapshot, { units: changed, glossary, context: createSemanticContext(changed) }), false);
    assert.equal(dependenciesFresh(snapshot, { units: changed, glossary, context }), false, 'a context from another snapshot is replaced');
  }
  const added = [...units, row('late', { source: 'Captain Rose' })];
  assert.equal(dependenciesFresh(snapshot, { units: added, glossary, context: createSemanticContext(added) }), false);
  assert.equal(dependenciesFresh(snapshot, { units, glossary: { entries: [{ source: 'Rose', translation: '玫瑰', status: 'confirmed' }] }, context }), false);
  units[0].source = 'Updated in-place';
  assert.equal(dependenciesFresh(snapshot, { units, glossary, context: createSemanticContext(units) }), false);
});

test('decisions remain scoped, revisioned and revocable with preserved history', () => {
  const units = base(), state = publish(units);
  const snapshot = createDependencySnapshot({ units: [units[0]], preparation: state });
  assert.equal(dependenciesFresh(snapshot, { units, preparation: state }), true);
  const revised = publish(units, { expectedRevision: 1, translation: '罗丝' }, state);
  assert.equal(revised.decisions[0].revision, 2); assert.equal(revised.history.length, 1);
  assert.equal(dependenciesFresh(snapshot, { units, preparation: revised }), false);
  const revoked = publish(units, { expectedRevision: 2, status: 'revoked' }, revised);
  assert.equal(freshSemanticPreparation(revoked, { units }).decisions.length, 0);
  assert.equal(state.decisions[0].revision, 1, 'publication does not mutate stored state before transaction');
  const itemSnapshot = createDependencySnapshot({ units: [units[1]], preparation: state });
  assert.equal(dependenciesFresh(itemSnapshot, { units, preparation: revised }), true);
});

test('new decisions affect matching in-flight targets while expired decisions leave future work runnable', () => {
  const units = base(), snapshot = createDependencySnapshot({ units: [units[0]] }), state = publish(units);
  assert.equal(dependenciesFresh(snapshot, { units, preparation: state }), false);
  const changed = [{ ...units[0], context: { speaker: 'another actor' } }, units[1]];
  const fresh = freshSemanticPreparation(state, { units: changed });
  assert.equal(fresh.decisions.length, 0); assert.equal(state.decisions.length, 1);
  assert.equal(dependenciesFresh(createDependencySnapshot({ units: [changed[0]], preparation: fresh }), { units: changed, preparation: fresh }), true);
});

test('source-scoped preparation survives its own subsequent translation and notes updates', () => {
  const units = base(), state = publish(units);
  const changed = [{ ...units[0], translation: '萝丝', notes: '确认人物名字', revision: 1 }, units[1]];
  assert.equal(freshSemanticPreparation(state, { units: changed }).decisions.length, 1);
});

for (const extra of [{ scope: { unitIds: ['unknown'] } }, { evidenceIds: ['unknown'] }, { sense: '' }, { expectedRevision: 9 }]) {
  test(`invalid semantic publication remains atomic: ${Object.keys(extra)}`, () => {
    const units = base(), state = createSemanticState();
    assert.throws(() => publish(units, extra, state), { code: 'SEMANTIC_CONFLICT' });
    assert.equal(state.revision, 0); assert.deepEqual(state.decisions, []);
  });
}

test('manual decisions are locked by host actor identity', () => {
  const units = base(), receipts = units.map(unit => createReadReceipt(unit));
  const state = publishSemanticDecisions(undefined, [decide(units, { locked: true })], { units, receipts, actor: 'manual' });
  assert.throws(() => publish(units, { expectedRevision: 1 }, state), /锁定/);
});

const languages = { projectId: 'project-1', sourceLanguage: 'en', targetLanguage: 'zh-Hans' };
function button(id, { source = 'Cancel', file = `${id}.tscn`, controlBindings = {}, context, proof, ...patch } = {}) {
  return row(id, { kind: 'ui_text', source, sourceHash: sha256(source), translation: source,
    tokens: source.match(/\{\{[^{}]+\}\}/g) ?? [],
    context: { file, property: 'cancel_button_text', controlBindings, ...context },
    nativeButtonProof: { version: 'godot-confirmation-cancel-1', controlClass: 'ConfirmationDialog',
      action: 'cancel', semanticScope: 'confirmation-dialog', locator: { file, target: { start: 10, end: 20, render: 'quoted' } },
      constraints: { title: 'Confirm', modal: true }, ...proof }, ...patch });
}
const group = (unit, options) => provenButtonEquivalence(unit, { ...languages, ...options });

test('button keys are versioned, portable across physical files and scoped to the exact source and languages', () => {
  const units = [button('info'), button('settings'), button('exit')], proofs = units.map(unit => group(unit));
  assert.equal(proofs.filter(Boolean).length, 3);
  assert.equal(new Set(proofs.map(proof => proof.groupKey)).size, 1);
  assert.equal(new Set(proofs.map(proof => proof.locator.file)).size, 3);
  assert.equal(proofs[0].ruleVersion, 'button-equivalence-1');
  assert.equal(proofs[0].evidenceVersion, 'godot-confirmation-cancel-1');
  assert.equal(proofs[0].sourceHash, units[0].sourceHash);
  assert.equal(group(JSON.parse(JSON.stringify(units[0]))).groupKey, proofs[0].groupKey);
  assert.equal(group(button('dialog', { proof: { constraints: { modal: true, title: 'Confirm' } } })).groupKey, proofs[0].groupKey);
  for (const options of [{ projectId: 'project-2' }, { sourceLanguage: 'fr' }, { targetLanguage: 'ja' }]) {
    assert.notEqual(group(units[0], options).groupKey, proofs[0].groupKey);
  }
  assert.ok(group(units[0], { targetLanguage: '简体中文' }));
  assert.notEqual(group(button('settings', { source: 'Cancel ' })).groupKey, proofs[0].groupKey);
  assert.notEqual(group(button('settings', { proof: { constraints: { title: 'Delete', modal: true } } })).groupKey, proofs[0].groupKey);
  assert.equal(group(button('native', { proof: { sourceLanguage: 'en' } }), { sourceLanguage: undefined }).groupKey, proofs[0].groupKey);
  assert.equal(group(button('native', { proof: { sourceLanguage: 'fr' } })), undefined);
});

test('same spelling is ineligible without source language and independent native action proof', () => {
  const base = button('reference'), same = { source: base.source, sourceHash: base.sourceHash };
  const variants = [
    row('dialogue', { ...same, kind: 'dialogue' }), row('item', { ...same, kind: 'database_name' }),
    row('direction', { ...same, kind: 'direction' }), row('menu', { ...same, kind: 'ui_text', context: { file: 'menu.tscn' } }),
    button('branch', { context: { choice: 'story branch' } }), button('linked', { context: { syncGroup: 'same native write' } }),
    button('shared', { shared_value: true }), button('control', { proof: { controlClass: 'Button' } }),
    button('action', { proof: { action: 'confirm' } }), button('scope', { proof: { semanticScope: 'navigation' } }),
    button('locator', { proof: { locator: { file: 'other.tscn' } } }), button('version', { proof: { version: 'unrecognized' } }),
    button('item-site', { context: { siteKind: 'item-caption' } }),
    { ...base, nativeButtonProof: undefined, context: { ...base.context, nativeButtonProof: base.nativeButtonProof } },
  ];
  assert.equal(variants.filter(unit => group(unit)).length, 0);
  for (const sourceLanguage of [undefined, '', 'und', 'unknown', 'not a locale']) assert.equal(group(base, { sourceLanguage }), undefined);
  assert.equal(group(row('short', { kind: 'ui_text', source: 'No', sourceHash: sha256('No') })), undefined);
});

test('ordered real controls, proven parameter identities, and applicable glossary decisions bind button keys', () => {
  const source = 'Cancel{{CTRL0001}}{{CTRL0002}}';
  const a = button('info', { source, controlBindings: { '{{CTRL0001}}': '\n', '{{CTRL0002}}': '\t' } });
  const b = button('exit', { source, controlBindings: { '{{CTRL0001}}': '\t', '{{CTRL0002}}': '\n' } });
  assert.notEqual(group(a).groupKey, group(b).groupKey);
  assert.equal(group(button('unbound', { source })), undefined);
  const formatted = (id, parameterIdentities) => button(id, { source: 'Cancel {{CTRL0001}}',
    controlBindings: { '{{CTRL0001}}': '{0}' }, context: { siteKind: 'format-template' },
    proof: { template: { type: 'format-template', parameterIdentities } } });
  assert.notEqual(group(formatted('room', { '0': 'room name' })).groupKey, group(formatted('item', { '0': 'item name' })).groupKey);
  assert.equal(group(formatted('missing', {})), undefined);
  assert.equal(group(formatted('unknown', { '1': 'item name' })), undefined);
  for (const source of ['Cancel {0}', 'Cancel $name', 'Cancel %x']) assert.equal(group(button('interpolated', { source })), undefined);
  const dynamic = formatted('dynamic', { '0': 'room name' }), mixedSource = 'Cancel %s {{CTRL0001}}';
  assert.equal(group({ ...dynamic, source: mixedSource, sourceHash: sha256(mixedSource) }), undefined);
  const left = button('left-term', { context: { semanticScope: 'one' } });
  const right = button('right-term', { context: { semanticScope: 'two' } });
  const term = { id: 'cancel', source: 'Cancel', translation: '取消', category: 'term', status: 'confirmed',
    scope: { semanticScope: 'one' }, locked: true, revision: 1 };
  assert.notEqual(group(left, { glossary: [term] }).groupKey, group(left).groupKey);
  assert.notEqual(group(left, { glossary: [term] }).groupKey, group(left, { glossary: [{ ...term, revision: 2 }] }).groupKey);
  assert.equal(group(right, { glossary: [term] }).groupKey, group(right).groupKey);
  const lock = { id: 'name', revision: 1, entity: 'name', sense: 'name', translation: '名',
    scope: { unitIds: [a.id] }, status: 'active', locked: true };
  assert.notEqual(group(a, { preparation: { decisions: [lock] } }).groupKey, group(a).groupKey);
  assert.equal(group(b, { preparation: { decisions: [lock] } }).groupKey, group(b).groupKey);
});

test('button destination snapshots reject source, text, notes, revisions, locks and confirmation changes', () => {
  const unit = button('target'), input = buttonReuseInput(unit);
  assert.equal(buttonReuseInputMatches(unit, JSON.parse(JSON.stringify(input))), true);
  const changed = [
    { id: 'other' }, { sourceHash: sha256('Stop') }, { translation: '人工译文' }, { notes: '人工备注' }, { revision: 1 },
    { locked: true }, { manualLock: true }, { confirmation: { source: 'human' } }, { status: 'proofread' }, { buttonEquivalence: { detached: true } },
  ];
  assert.equal(changed.filter(patch => buttonReuseInputMatches({ ...unit, ...patch }, input)).length, 0);
});

test('model equivalence is only a suggestion until every destination passes the host proof gate', () => {
  const decisionFor = units => {
    const [fromUnitId, ...toUnitIds] = units.map(unit => unit.id);
    return publish(units, { scope: { unitIds: [fromUnitId, ...toUnitIds] }, evidenceIds: [fromUnitId, ...toUnitIds],
      equivalence: { fromUnitId, toUnitIds, groupKey: 'claimed-by-model' } }, undefined, languages).decisions[0];
  };
  const from = button('from'), to = button('to');
  const valid = decisionFor([from, to]);
  assert.deepEqual(valid.equivalence, { fromUnitId: from.id, toUnitIds: [to.id], groupKey: group(from).groupKey });
  assert.deepEqual(valid.reuseInputs, [buttonReuseInput(to)]);
  const unsupported = [row('no-proof', { kind: 'ui_text', source: from.source, sourceHash: from.sourceHash }),
    button('wrong-action', { proof: { action: 'confirm' } }), button('same-file', { file: from.context.file })];
  for (const target of unsupported) {
    const suggestion = decisionFor([from, target]);
    assert.equal(suggestion.equivalence, undefined);
    assert.equal(suggestion.reuseInputs, undefined);
    assert.equal(suggestion.equivalenceSuggestion.fromUnitId, from.id);
  }
});

test('serialized semantic decisions and receipts remain valid in a fresh process', () => {
  const units = base(), state = publish(units);
  const input = { units, state, snapshot: createDependencySnapshot({ units: [units[0]], preparation: state }) };
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readFileSync } from 'node:fs'; import { dependenciesFresh } from './packages/core/semantic-state.mjs'; const x=JSON.parse(readFileSync(0,'utf8')); process.stdout.write(JSON.stringify(dependenciesFresh(x.snapshot,{units:x.units,preparation:x.state})));`], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout, 'true');
});
