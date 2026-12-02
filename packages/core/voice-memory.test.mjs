// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildNativeSourceContext } from '../exchange/source-context.mjs';
import { changeVoiceMemory, readVoiceMemory, recordVoiceCandidates, refreshVoiceMemory, voiceEvidenceFresh, voiceMemoryChoices } from './voice-memory.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const project = { id: 'project-1', targetLanguage: 'zh-Hans' };
const actor = (key, label = 'Ari') => ({ namespace: 'rpgmaker.actor', key: String(key), label, scope: 'project' });
const local = (key, label = 'Ari') => ({ namespace: 'native.character', key, label, scope: 'record' });
const ari = actor(7), ren = actor(9, 'Ren');

function dialogue(id, { speaker = ari, addressee, block = 'chapter-one', branch, kind = 'dialogue',
  source = 'We should go, Ren.', translation = '师父，我们走吧。', revision = 1 } = {}) {
  const origin = { engine: 'MZ', carrier: `${block}.json`, member: `${block}.json`, objectKey: block };
  const proof = (basis, locator) => ({ basis, locator });
  const role = (slot, binding) => binding.scope === 'project'
    ? proof('rpgmaker-actor-library', { slot, actorId: Number(binding.key), actorHash: hash('actors'), command: id })
    : proof('native-dialogue-field', { slot, command: id });
  const facts = { origin: proof('native-resource', { carrier: origin.carrier }),
    blockKey: proof('native-dialogue-block', { block }), recordKey: proof('native-dialogue-record', { id }), speaker: role('speaker', speaker),
    ...(addressee ? { addressee: role('addressee', addressee) } : {}),
    ...(branch === null ? { branchPath: { ...proof('unresolved-branch', { block }), state: 'unknown' } }
      : branch ? { branchPath: proof('native-dialogue-branch', { block, branch }) } : {}) };
  const sourceContext = buildNativeSourceContext({ origin, blockKey: block, recordKey: id, speaker, addressee, branchPath: branch, facts }, hash(block));
  return { id, kind, status: 'translated', source, sourceHash: hash(source), translation, revision, context: { sourceContext } };
}

const selection = (current, targets, units = targets, options) => voiceMemoryChoices(current, targets, { units, ...options });
const span = unit => ({ unitId: unit.id, start: 0, end: unit.source.length, translationStart: 0, translationEnd: unit.translation.length });
const action = (current, units, options) => ({ ...current, voiceMemory: changeVoiceMemory(current,
  { actor: 'editor', expectedRevision: readVoiceMemory(current).revision, ...options }, { units }) });
const save = (current, units, claim) => action(current, units, { action: 'create', claim });
const transition = (current, units, actionName, claim, card = readVoiceMemory(current).cards[0]) =>
  action(current, units, { action: actionName, cardId: card.id, claim });
const address = (unit, type = 'project') => ({ kind: 'relationship', facet: 'address', value: '师父', scope: { type }, evidence: [span(unit)] });
const wording = (unit, type = 'record') => ({ kind: 'voice', facet: 'wording', value: unit.translation, scope: { type }, evidence: [span(unit)] });

test('directed authority applies across chapters only to the actual bound actors on a compatible branch', () => {
  const first = dialogue('first', { addressee: ren });
  const next = dialogue('next', { addressee: ren, speaker: actor(7, 'Changed display label'), block: 'chapter-two' });
  const reverse = dialogue('reverse', { addressee: ari, speaker: ren, block: 'chapter-two' });
  const sameLabel = dialogue('same-label', { addressee: ren, speaker: actor(8), block: 'chapter-two' });
  const unknown = dialogue('unknown', { block: 'chapter-two' });
  const branch = dialogue('branch', { addressee: ren, block: 'chapter-two', branch: ['alternate'] });
  const uncertain = dialogue('uncertain', { addressee: ren, branch: null });
  const menu = dialogue('menu', { addressee: ren, kind: 'ui_text' });
  const units = [first, next, reverse, sameLabel, unknown, branch, uncertain, menu];
  const candidate = save(project, units, address(first));
  assert.equal(selection(candidate, units).length, 0, 'candidate hits');
  const confirmed = transition(candidate, units, 'confirm');
  assert.deepEqual(selection(confirmed, [next], units).map(card => card.targetIds), [['next']], 'same actor across chapters hits once');
  for (const [label, unit] of Object.entries({ reverse, sameLabel, unknown, branch, uncertain, menu })) {
    assert.equal(selection(confirmed, [unit], units).length, 0, `${label} hits`);
  }
  assert.equal(selection(confirmed, [menu], [next, first, menu]).length, 0, 'reference-only actor hits');
  const opposite = save(confirmed, units, address(reverse));
  assert.equal(new Set(readVoiceMemory(opposite).cards.map(card => card.id)).size, 2);
  const renamed = save(project, units, address(next));
  assert.equal(readVoiceMemory(renamed).cards[0].id, readVoiceMemory(confirmed).cards[0].id, 'display names do not enter card keys');
  const changedClaim = save(project, units, { ...address(next), value: '我们走吧' });
  assert.equal(readVoiceMemory(changedClaim).cards[0].id, readVoiceMemory(confirmed).cards[0].id, 'claim values do not enter card keys');
});

test('accepted wording creates one candidate across duplicate commits and writes no name data', () => {
  const unit = dialogue('accepted'), units = [unit];
  const current = { ...project, approvedAliases: ['example'], nameMentions: {}, lockedNameReviews: {} };
  const initial = recordVoiceCandidates(current, units);
  assert.equal(readVoiceMemory({ ...current, voiceMemory: initial }).cards.length, 1, 'duplicate card metric');
  const stored = { ...current, voiceMemory: initial };
  assert.equal(recordVoiceCandidates(stored, units), initial, 'duplicate acceptance leaves the ledger and revision unchanged');
  assert.equal(readVoiceMemory(stored).cards[0].evidence.length, 1);
  assert.equal(readVoiceMemory(stored).cards[0].value, unit.translation);
  assert.equal(selection(stored, units).length, 0);
  assert.deepEqual(Object.keys(initial).sort(), ['cards', 'history', 'revision', 'roleMaps', 'version']);
  const pending = { ...unit, status: 'pending', notes: 'Ari usually calls Ren master.' };
  assert.equal(recordVoiceCandidates(project, [pending]), undefined, 'provisional text does not build cards');
  assert.equal(recordVoiceCandidates(project, [unit], { units: [{ ...unit, revision: 2 }] }), undefined, 'late acceptance uses its own source and revision');
  assert.equal(recordVoiceCandidates(project, [dialogue('menu', { kind: 'ui_text' })]), undefined);
});

test('an accepted vocative only suggests the exact paired address spans on the same bound sentence', () => {
  const bound = dialogue('bound', { addressee: ren, source: 'Ren, come here.' });
  const mentioned = dialogue('mentioned', { source: 'Ren, come here.' });
  const units = [bound, mentioned];
  const stored = { ...project, voiceMemory: recordVoiceCandidates(project, units) };
  const [address, observation] = readVoiceMemory(stored).cards;
  assert.equal(address.kind, 'relationship');
  assert.equal(address.facet, 'address');
  assert.equal(address.evidence[0].source, 'Ren');
  assert.equal(address.evidence[0].translation, '师父');
  assert.equal(address.object.key, ren.key);
  assert.equal(observation.object, undefined, 'a body mention is not a bound addressee');
  assert.equal(selection(stored, units).length, 0);
});

test('manual locks suppress overlap and late writes, with revision conflicts and persistent tombstones', () => {
  const unit = dialogue('accepted'), second = dialogue('second'), units = [unit, second];
  let current = save(project, units, wording(unit, 'block'));
  current = transition(current, units, 'lock');
  const locked = current.voiceMemory;
  assert.equal(recordVoiceCandidates(current, units), locked, 'automatic overlaps after lock add zero cards');
  assert.throws(() => changeVoiceMemory(current, { actor: 'old-editor', action: 'create', claim: wording(second), expectedRevision: 0 }, { units }),
    { code: 'VOICE_MEMORY_CONFLICT' });
  assert.equal(selection(current, units).length, 1);
  current = transition(current, units, 'revoke');
  assert.equal(recordVoiceCandidates(current, units), current.voiceMemory, 'automatic late writes after revocation add zero cards');
  assert.equal(selection(current, units).length, 0, 'late result effect after revocation');
  assert.equal(readVoiceMemory(current).history.at(-1).previous.state, 'locked');
  assert.equal(readVoiceMemory(current).history.at(-1).actor, 'editor');
  const reopened = JSON.parse(JSON.stringify(current));
  const restored = transition(reopened, units, 'restore');
  assert.deepEqual(selection(restored, units).map(card => card.state), ['locked']);
  assert.equal(readVoiceMemory(restored).cards[0].id, readVoiceMemory(current).cards[0].id);
});

test('expired evidence stops a lock and keeps its precedence until the operator rebinds it', () => {
  const original = dialogue('original'), second = dialogue('second'), units = [original, second];
  let current = save(project, units, wording(original, 'block'));
  current = transition(current, units, 'lock');
  const updated = dialogue('original', { source: 'We should go soon, Ren.', revision: 2 });
  const changed = [updated, second];
  assert.equal(selection(current, [second], changed).length, 0);
  current = { ...current, voiceMemory: refreshVoiceMemory(current, { units: changed }) };
  const stale = readVoiceMemory(current).cards[0];
  assert.equal(stale.state, 'stale');
  assert.equal(stale.staleFrom, 'locked');
  assert.equal(recordVoiceCandidates(current, changed), current.voiceMemory);
  assert.throws(() => transition(current, changed, 'rebind'), { code: 'VOICE_MEMORY_CONFLICT' });
  const rebound = transition(current, changed, 'rebind', { evidence: [span(updated)] });
  assert.equal(selection(rebound, [second], changed)[0].state, 'locked');
  assert.equal(readVoiceMemory(rebound).cards[0].id, stale.id);
});

test('evidence is reconstructed from slots and exact spans of current raw source and accepted target', () => {
  const synthetic = dialogue('evidence', { addressee: ren, source: '🙂{{t1}} Leave.', translation: '🙂{{t1}} 师父。' });
  synthetic.tokens = ['{{t1}}'];
  synthetic.context.controlBindings = { '{{t1}}': '\\N[7]' };
  const source = '🙂\\N[7] Leave.', translation = '🙂\\N[7] 师父。';
  const claim = { ...address(synthetic), evidence: [{ unitId: synthetic.id, start: 2, end: source.length, translationStart: 2,
    translationEnd: translation.length, source: 'forged', revision: 0, identityProofHash: 'forged' }] };
  const current = save(project, [synthetic], claim);
  const evidence = readVoiceMemory(current).cards[0].evidence[0];
  assert.equal(evidence.source, source.slice(2));
  assert.equal(evidence.sourceHash, synthetic.sourceHash);
  assert.equal(evidence.sourceTextHash, hash(source));
  assert.equal(evidence.translation, translation.slice(2));
  assert.equal(evidence.translationHash, hash(translation));
  assert.equal(evidence.revision, 1);
  assert.match(evidence.identityProofHash, /^[0-9a-f]{64}$/);
  assert.equal(evidence.locator.speaker.slot, 'speaker');
  assert.equal(evidence.locator.addressee.slot, 'addressee');
  assert.throws(() => save(project, [synthetic], { ...claim, evidence: [{ ...claim.evidence[0], start: 1 }] }), { code: 'VOICE_MEMORY_CONFLICT' });
  assert.throws(() => save(project, [{ ...synthetic, status: 'pending' }], claim), { code: 'VOICE_MEMORY_CONFLICT' });
  assert.throws(() => save(project, [synthetic], { ...claim, value: 'invented' }), { code: 'VOICE_MEMORY_CONFLICT' });
  const confirmed = transition(current, [synthetic], 'confirm');
  const citation = { cardId: readVoiceMemory(confirmed).cards[0].id };
  assert.equal(selection(confirmed, [synthetic]).length, 1);
  assert.equal(voiceEvidenceFresh(confirmed, citation, { unitById: () => synthetic }), true);
  assert.equal(selection(confirmed, [synthetic], [synthetic], { verifyEvidence: () => false }).length, 0);
  const changedText = { ...synthetic, translation: '🙂{{t1}} 师傅。' };
  assert.equal(selection(confirmed, [synthetic], [changedText]).length, 0);
  assert.equal(voiceEvidenceFresh(confirmed, citation, { units: [changedText] }), false);
  const forged = structuredClone(synthetic);
  forged.context.sourceContext.addressee.key = '57';
  assert.equal(selection(confirmed, [synthetic], [forged]).length, 0);
});

test('only individually approved identity mappings cross local records, and language partitions stay isolated', () => {
  const first = dialogue('first', { speaker: local('ari') });
  const next = dialogue('next', { speaker: local('ari'), block: 'chapter-two' });
  const bystander = dialogue('bystander', { speaker: local('ari'), block: 'chapter-two' });
  const units = [first, next, bystander];
  const claim = { kind: 'voice', facet: 'tone', value: 'firm', scope: { type: 'project' }, evidence: [span(first)] };
  assert.throws(() => save(project, units, claim), { code: 'VOICE_MEMORY_CONFLICT' });
  const mapped = action(project, units, { action: 'mapIdentity', claim: { key: 'person-one', bindings: [first, next].map(unit => ({
    unitId: unit.id, slot: 'speaker',
  })) } });
  const confirmed = transition(save(mapped, units, claim), units, 'confirm');
  assert.deepEqual(selection(confirmed, [next, bystander], units)[0].targetIds, ['next']);
  assert.equal(selection(confirmed, [next], units, { targetLanguage: 'ko' }).length, 0);
  assert.deepEqual(readVoiceMemory(confirmed, 'ko').cards, []);
  assert.deepEqual(readVoiceMemory(project), { version: 1, revision: 0, cards: [], history: [], roleMaps: [] });
  const renamed = dialogue('first', { speaker: local('ari', 'Ari the Navigator'), revision: 2 });
  const changed = [renamed, next, bystander];
  let stale = { ...confirmed, voiceMemory: refreshVoiceMemory(confirmed, { units: changed }) };
  const priorMap = readVoiceMemory(stale).roleMaps[0];
  assert.equal(selection(stale, [next], changed).length, 0);
  assert.throws(() => transition(stale, changed, 'rebind', { evidence: [span(renamed)] }), { code: 'VOICE_MEMORY_CONFLICT' });
  stale = action(stale, changed, { action: 'mapIdentity', claim: { key: priorMap.key, bindings: priorMap.bindings } });
  const rebound = transition(stale, changed, 'rebind', { evidence: [span(renamed)] });
  assert.equal(readVoiceMemory(rebound).roleMaps.length, 1);
  assert.equal(readVoiceMemory(rebound).roleMaps[0].id, priorMap.id);
  assert.equal(selection(rebound, [next], changed)[0].subject.label, 'Ari the Navigator');
});

test('a new verified record resource revision expires evidence while preserving the physical card key', () => {
  function tableRow(version) {
    const origin = { engine: 'ZIP', carrier: 'chapter.pck', member: 'dialogue.csv', objectKey: 'table' };
    const resourceHash = hash(`version-${version}`);
    const recordLocator = { kind: 'table', key: '11', keyColumn: 'X', sourceColumn: 'Y', targetColumn: 'Z', ordinal: 1,
      column: 2, byteStart: 10, byteEnd: 16 };
    const locator = { carrierHash: resourceHash, carrier: origin.carrier, member: origin.member };
    const sourceContext = buildNativeSourceContext({ origin, recordKey: '11', blockKey: 'opening', recordLocator,
      speaker: { namespace: 'host-example', key: 'speaker-1', label: 'Ari', scope: 'block' }, facts: {
        origin: { basis: 'host-record-resource', locator },
        recordLocator: { basis: 'host-record-bytes', locator },
        recordKey: { basis: 'host-record-bytes', locator },
        blockKey: { basis: 'human-role-map-host-readback', locator: { ...locator, role: 'block' } },
        speaker: { basis: 'human-role-map-host-readback', locator: { ...locator, role: 'speaker' } },
      } }, resourceHash);
    return { ...dialogue('row', { revision: version }), kind: 'table-display', context: { sourceContext } };
  }
  const initial = tableRow(1), updated = tableRow(2);
  let current = transition(save(project, [initial], wording(initial, 'block')), [initial], 'lock');
  assert.equal(selection(current, [updated]).length, 0);
  current = { ...current, voiceMemory: refreshVoiceMemory(current, { units: [updated] }) };
  assert.equal(readVoiceMemory(current).cards[0].state, 'stale');
  const rebound = transition(current, [updated], 'rebind', { evidence: [span(updated)] });
  assert.equal(selection(rebound, [updated])[0].id, readVoiceMemory(current).cards[0].id);
});

test('eligible synchronized targets keep lock and signed physical scope priority', () => {
  const first = dialogue('first'), second = dialogue('second');
  for (const unit of [first, second]) unit.context.syncGroup = 'linked-caption';
  const units = [first, second];
  let current = project;
  for (const [type, facet, promote] of [['project', 'tone', 'lock'], ['block', 'register', 'confirm'], ['record', 'perspective', 'confirm']]) {
    current = save(current, units, { kind: facet === 'perspective' ? 'role' : 'voice', facet, value: facet,
      scope: { type }, evidence: [span(first)] });
    current = transition(current, units, promote, undefined, readVoiceMemory(current).cards.at(-1));
  }
  assert.deepEqual(selection(current, units).map(({ facet, targetIds }) => [facet, targetIds]), [
    ['tone', ['first', 'second']], ['perspective', ['first']], ['register', ['first', 'second']],
  ]);
});

test('prefetched wording spans preserve notes-only revisions, locks and stale evidence', () => {
  const cited = dialogue('voice');
  const locked = transition(save(project, [cited], wording(cited)), [cited], 'lock');
  const latest = { ...cited, revision: 4, notes: 'new note' };
  const select = options => selection(locked, [latest], [latest], options);
  const legacy = select({ sameEvidenceRevision: (_unit, revision) => revision >= 1 });
  assert.equal(legacy[0].locked, true);
  const spans = new Map([[cited.id, { first: 1, last: 4 }]]);
  assert.deepEqual(select({ unchangedRevisionSpans: spans, sameEvidenceRevision: () => assert.fail('unexpected revision lookup') }), legacy);
  assert.deepEqual(select({ unchangedRevisionSpans: new Map([[cited.id, { first: 3, last: 4 }]]) }), []);
  assert.deepEqual(select({ unchangedRevisionSpans: new Map([[cited.id, { first: 1, last: 3 }]]) }), []);
});
