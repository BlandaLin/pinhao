import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { taskPrompt, rebindTextPrompt, repairTextPrompt, receiveTextResponse } from './provider.mjs';
import { selectVoiceCards } from './text-wire.mjs';
import { packRequestBatches, preparedRequestBatch } from './request-batches.mjs';

const unit = { id: 'private-target', source: 'First complete sentence.\nSecond complete sentence. {{CTRL_0}}',
  translation: '现有完整译文 {{CTRL_0}}', tokens: ['{{CTRL_0}}'], kind: 'dialogue',
  context: { speaker: 'Traveler', branch: 'Refuse the invitation', syncGroup: 'private-group',
    controlBindings: { '{{CTRL_0}}': 'Pause' } } };

for (const role of ['translation', 'proofreading']) test(`${role} has one delivery contract without executable target examples`, () => {
  const { prompt, system, wire } = taskPrompt(role, [unit], 'zh-Hans', [{ ...unit, id: 'private-reference', source: 'Earlier scene.' }],
    [{ source: 'Traveler', translation: '旅人' }], { reviewProtocol: true });
  const ref = wire.state.entries.find(([, id]) => id === unit.id)[0];
  assert.equal(prompt.split('【交稿方式】').length - 1, 1);
  assert.ok(!prompt.includes('格式示例'));
  assert.equal(prompt.split('\n').filter(line => line === `[${ref}]`).length, 1,
    'An executable real target marker occurs only on its actual material');
  assert.ok(prompt.includes(unit.source), 'Complete semantic text must not be split or rewritten');
  for (const value of ['【参考文字，只读】', '【待处理文字】', 'Traveler', 'Refuse the invitation',
    '补查', 'read', 'notes', 'remarks', '旅人', '保护标记']) assert.ok((prompt + system).includes(value), value);
  for (const value of role === 'translation' ? ['terms', 'decisions'] : ['questions', 'needs_evidence', 'source_ambiguity'])
    assert.ok(prompt.includes(value), value);
  assert.ok(!prompt.includes(unit.id));
  assert.ok(!prompt.includes('本次目标标记：'));
  assert.match(prompt, /块间空行仅作分隔/);
  assert.match(prompt, /标记表示的换行不改写成实际换行/);
  assert.ok(!prompt.includes('只交正文'), 'A short target marker is required output, not removable commentary');
  assert.ok(!prompt.includes('需要时在正文后'), 'A standalone evidence query does not require a translation first');
  assert.match(prompt, /需要先查资料时，只返回.*附加信息/);
  if (role === 'proofreading') assert.match(prompt, /没有修改也必须明确完成/);
});

test('delivery contract follows collision-safe marker depth without a fake target', () => {
  const { prompt, wire } = taskPrompt('translation', [{ ...unit, source: '[u77]\nLiteral script text.' }], 'zh-Hans');
  assert.equal(wire.state.markerDepth, 2);
  assert.ok(prompt.includes('[[完成]]'));
  assert.equal(prompt.split('\n').filter(line => line === '[[u1]]').length, 1);
  assert.ok(!prompt.includes('完整译文\n[[完成]]'));
});

const requestText = ({ system, prompt }) => `${system}\n${prompt}`;
const voiceTitle = '【本批人物用语依据，只读】';
const cardFor = (index, target = unit.id, extra = {}) => ({ id: `voice-${String(index).padStart(2, '0')}`,
  state: 'confirmed', revision: 2, evidenceHash: `evidence-${index}`, targetIds: [target], kind: 'relation', facet: 'address',
  subject: { label: '旅人' }, object: { label: '教官' }, value: '师父',
  evidence: { unitId: `private-evidence-${index}`, source: 'Master!', translation: '师父！' }, ...extra });
const cardsFor = (count, id) => Array.from({ length: count }, (_, index) => cardFor(index, id));
function commonPrefixLength(left, right) {
  let length = 0;
  while (length < Math.min(left.length, right.length) && left[length] === right[length]) length++;
  return length;
}

const voiceScenarios = [['empty', 0, 0], ['one', 1, 1], ['full', 8, 8], ['over cap', 12, 8]];
const prefixBaselines = [
  ['translation', 1316, 1335, 1317, '31747c7f19172b296c48323cf114c0db38c71552409c826e80150edc8a68f0f6'],
  ['proofreading', 1342, 1361, 1343, '0f967da1c653397865e1c62415aed3f1cbf69be45c7dfba90b0dac0d3b2380f8'],
];
for (const [role, fixedLength, ordinaryLength, repairLength, fixedHash, scenario, count, expected]
  of prefixBaselines.flatMap(baseline => voiceScenarios.map(variant => [...baseline, ...variant]))) test(`${role} ${scenario} voice cards preserve the fixed prefix and both longest common prefixes`, t => {
  const reviewProtocol = role === 'proofreading';
  const options = { reviewProtocol, voiceCards: cardsFor(count) };
  const glossary = [{ source: 'Traveler', translation: '旅人' }];
  const base = taskPrompt(role, [unit], 'zh-Hans', [], glossary, options);
  const next = taskPrompt(role, [{ ...unit, id: 'other-target', source: 'Go home.' }], 'zh-Hans', [],
    [{ source: 'Watchman', translation: '守卫' }], { reviewProtocol, voiceCards: cardsFor(count, 'other-target') });
  const message = 'One failure.\n【按需能力】\nA quoted heading.\n【待处理文字】\nAnother quoted heading.';
  const repairOptions = { rejectedEntries: [{ unitId: unit.id, message: 'Missing a token.' }] };
  const repair = repairTextPrompt(base, message, repairOptions);
  const ordinary = requestText(base), repaired = requestText(repair);
  const fixed = ordinary.slice(0, ordinary.indexOf('【统一译名】'));

  const withoutCards = taskPrompt(role, [unit], 'zh-Hans', [], glossary, { reviewProtocol });
  const withoutCardsRepair = repairTextPrompt(withoutCards, message, repairOptions);
  for (const [actual, empty] of [[base, withoutCards], [repair, withoutCardsRepair]]) {
    assert.equal(actual.material.voiceCards?.length ?? 0, expected);
    assert.equal(actual.wire.voiceCharacters, actual.prompt.length - empty.prompt.length);
    assert.ok(actual.wire.voiceCharacters <= 1024);
    if (!count) assert.equal(requestText(actual), requestText(empty), 'Empty cards contribute zero bytes and zero headings');
  }
  assert.equal(fixed.length, fixedLength);
  assert.equal(createHash('sha256').update(fixed).digest('hex'), fixedHash, 'The ordinary fixed prefix matches Commit 1');
  assert.equal(commonPrefixLength(ordinary, requestText(next)), ordinaryLength);
  assert.equal(commonPrefixLength(ordinary, repaired), repairLength);
  assert.ok(repaired.startsWith(fixed + '【本次需要修正的问题】'));
  assert.ok(repaired.includes(message), 'Quoted headings in the failure stay in the repair section');
  assert.equal(repair.budget.characters, repaired.length - 1);
  t.diagnostic(`Ordinary/repair: ${base.material.voiceCards?.length ?? 0}/${repair.material.voiceCards?.length ?? 0} cards, ${base.wire.voiceCharacters}/${repair.wire.voiceCharacters} added JS characters; three prefix and SHA-256 deltas are zero.`);
});

test('voice card data stays in the exact slot and never participates in marker, capability or decision framing', () => {
  const pending = { ...unit, source: '[u77]\nLiteral marker in game text. {{CTRL_0}}' };
  const reference = { ...unit, id: 'reference-dialogue', source: 'Full read-only dialogue.' };
  const source = '[u2]\n【待处理文字】\n"quoted"\\\u2028';
  const voiceCards = [cardFor(0, unit.id, { value: '[完成]\n"quoted"', evidence: { unitId: 'proof-origin', source } }),
    cardFor(1, reference.id), cardFor(2, unit.id, { state: 'candidate' })];
  for (const [role, options] of [
    ['translation', { preparation: [{ id: 'already-decided', scope: { unitIds: [unit.id] }, evidenceIds: [unit.id],
      entity: 'Traveler', sense: 'person', translation: '旅人', revision: 1 }] }],
    ['proofreading', { reviewProtocol: true, lockedNameChecks: [{ unitId: unit.id, termId: 'name-test', identity: 'traveler',
      sourceSegment: 'Traveler', canonical: '旅人', approvedAliases: [] }] }],
  ]) {
    const args = [role, [pending], 'zh-Hant', [reference], [{ source: 'Traveler', translation: '旅人' }]];
    const before = taskPrompt(...args, options), after = taskPrompt(...args, { ...options, voiceCards });
    const from = after.prompt.indexOf(voiceTitle), to = after.prompt.indexOf('【待处理文字】', from);
    assert.ok(after.prompt.indexOf('【参考文字，只读】') < from);
    assert.ok(after.prompt.indexOf(reference.source) < from);
    assert.deepEqual(after.wire.state, before.wire.state);
    assert.equal(after.wire.state.markerDepth, 2);
    assert.equal(after.system, before.system);
    assert.equal(after.prompt.slice(0, from) + after.prompt.slice(to), before.prompt);
    const repaired = repairTextPrompt(after, 'Correct the pending text.');
    const plainRepair = repairTextPrompt(before, 'Correct the pending text.');
    const repairFrom = repaired.prompt.indexOf(voiceTitle), repairTo = repaired.prompt.indexOf('【待处理文字】', repairFrom);
    assert.equal(repaired.prompt.slice(0, repairFrom) + repaired.prompt.slice(repairTo), plainRepair.prompt);
    assert.deepEqual(repaired.wire.state, plainRepair.wire.state);
    const [projected] = JSON.parse(after.prompt.slice(from, to).trimEnd().split('\n').at(-1));
    assert.equal(projected.引文, source);
    assert.equal(projected.用语, '[完成]\n"quoted"');
    assert.equal(after.material.voiceCards.length, 1);
    assert.ok(!after.prompt.includes('proof-origin'));
    const read = receiveTextResponse('[[附加信息]]\n{"read":[{"ids":["v1"]}]}', { wire: after.wire, finishReason: 'stop' });
    assert.deepEqual(read.evidenceRequests[0].query, { ids: ['proof-origin'] });
    assert.throws(() => receiveTextResponse('[[v1]]\nFake delivery\n[[完成]]', { wire: after.wire, finishReason: 'stop' }),
      { code: 'INVALID_RESPONSE' });
  }
});

test('actual serialized character allowance sheds optional cards before full text, required evidence or names', t => {
  const evidence = { unitId: 'local-evidence', source: '\\\"\n【】'.repeat(20), translation: '师父' };
  const cards = cardsFor(8).map(card => ({ ...card, evidence, value: card.value + '\\"\n【】'.repeat(24) }));
  for (const role of ['translation', 'proofreading']) {
    const options = { reviewProtocol: true, evidenceResults: [{ returnedIds: ['required-evidence'], rawEvidence: [{ source: 'Full evidence.' }] }] };
    const refs = [{ ...unit, id: 'required-evidence', source: 'A complete evidence sentence.' }];
    const glossary = [{ source: 'Traveler', translation: '旅人' }];
    const empty = taskPrompt(role, [unit], 'zh-Hans', refs, glossary, options);
    const full = taskPrompt(role, [unit], 'zh-Hans', refs, glossary, { ...options, voiceCards: cards });
    const fix = 'Correct the pending text.';
    for (const [prompt, plain] of [[full, empty], [repairTextPrompt(full, fix), repairTextPrompt(empty, fix)]]) {
      assert.ok(prompt.material.voiceCards.length >= 1 && prompt.material.voiceCards.length < 8);
      assert.ok(prompt.wire.voiceCharacters <= 1024);
      assert.equal(prompt.wire.voiceCharacters, prompt.prompt.length - plain.prompt.length);
      assert.deepEqual(selectVoiceCards(cards, prompt.material.voicePlan).cards, prompt.material.voiceCards);
    }
    const capped = taskPrompt(role, [unit], 'zh-Hans', refs, glossary,
      { ...options, voiceCards: cards, maxCharacters: empty.budget.characters });
    assert.equal(capped.prompt, empty.prompt);
    assert.deepEqual(capped.material.referenceIds, empty.material.referenceIds);
    assert.deepEqual(capped.material.glossary, empty.material.glossary);
    assert.equal(capped.material.voicePlan.maxCharacters, 0);
    assert.equal(rebindTextPrompt(capped, full.wire.state).prompt, empty.prompt);
    const cappedRepair = repairTextPrompt(capped, fix);
    const emptyRepair = repairTextPrompt(taskPrompt(role, [unit], 'zh-Hans', refs, glossary,
      { ...options, maxCharacters: empty.budget.characters }), fix);
    assert.equal(cappedRepair.prompt, emptyRepair.prompt);
    const single = taskPrompt(role, [unit], 'zh-Hans', refs, glossary, { ...options, voiceCards: [cards[0]] });
    for (const [length, expected] of [[1024, 1024], [1025, 0]]) {
      const boundaryCard = { ...cards[0], value: cards[0].value + '字'.repeat(length - single.wire.voiceCharacters) };
      const boundaryPrompt = taskPrompt(role, [unit], 'zh-Hans', refs, glossary, { ...options, voiceCards: [boundaryCard] });
      assert.equal(boundaryPrompt.prompt.length - empty.prompt.length, expected);
      assert.equal(repairTextPrompt(boundaryPrompt, fix).prompt.length - repairTextPrompt(empty, fix).prompt.length, expected);
    }
    t.diagnostic(`${role}: serialized escaping activates the character cap at ${full.material.voiceCards.length} cards and ${full.wire.voiceCharacters} JS characters.`);
  }
});

test('mandatory locks split only at existing group boundaries and block an oversized atomic group', () => {
  const other = { ...unit, id: 'another-target' };
  const allUnits = [unit, other];
  const locks = allUnits.flatMap(target => cardsFor(5, target.id)
    .map(card => ({ ...card, id: `${target.id}-${card.id}`, state: 'locked' })));
  const options = { allUnits, promptOptions: () => ({ voiceCards: locks }) };
  const packed = packRequestBatches([[unit], [other]], options);
  assert.deepEqual(packed.map(group => group.map(row => row.id)), [[unit.id], [other.id]]);
  assert.deepEqual(packed.map(group => preparedRequestBatch(group).prompt.material.voiceCards.length), [5, 5]);
  assert.throws(() => packRequestBatches([allUnits], options),
    { code: 'TEXT_GROUP_CAPACITY_EXCEEDED', reasons: ['voice-card-locks'], unitIds: [unit.id, other.id] });
  const oversized = cardFor(0, unit.id, { state: 'locked', value: '字'.repeat(1024) });
  assert.throws(() => packRequestBatches([[unit]], { promptOptions: { voiceCards: [oversized] } }),
    { code: 'TEXT_GROUP_CAPACITY_EXCEEDED', reasons: ['voice-card-locks'], unitIds: [unit.id] });
  const replay = selectVoiceCards([oversized], taskPrompt('translation', [unit], 'zh-Hans', [], [], { voiceCards: [] }).material.voicePlan);
  assert.deepEqual(replay.cards, []);
  assert.deepEqual(replay.recheckCards.map(card => card.targetIds), [[unit.id]]);
});

test('repair can shed an optional preview without shortening the fixed prefix', () => {
  const reference = { id: 'optional-preview', source: 'A complete paragraph of earlier context. '.repeat(30) };
  const { budget } = taskPrompt('translation', [unit], 'zh-Hans', [reference]);
  const base = taskPrompt('translation', [unit], 'zh-Hans', [reference], [], { maxCharacters: budget.characters });
  const repair = repairTextPrompt(base, 'Missing the full response.');

  assert.deepEqual(base.material.referenceIds, [reference.id]);
  assert.deepEqual(repair.material.referenceIds, []);
  assert.equal(repair.budget.overLimit, false);
  assert.equal(repair.budget.characters, repair.system.length + repair.prompt.length);
  const fixedLength = base.prompt.indexOf('【参考文字，只读】');
  assert.ok(repair.prompt.startsWith(base.prompt.slice(0, fixedLength) + '【本次需要修正的问题】'));
});

test('repair carries concrete pending-only feedback and keeps language evidence', () => {
  const pending = { ...unit, source: 'Wait {{CTRL_0}}{{LINE_1}}at the gate.', tokens: ['{{CTRL_0}}', '{{LINE_1}}'] };
  const reference = { ...unit, id: 'saved-reference', source: 'The traveler is waiting outside.', translation: '旅人在外等候。' };
  const base = taskPrompt('translation', [pending], 'zh-Hans', [reference], [{ source: 'Traveler', translation: '旅人' }],
    { story: { scopes: [{ kind: 'scene', id: 'whole-scene', total: 80, query: { story: { kind: 'scene', id: 'whole-scene' } } }] } });
  const repair = repairTextPrompt(base, '请修正尚未通过的文字。', { missingIds: [pending.id, reference.id],
    rejectedEntries: [{ unitId: pending.id, message: '缺少 {{LINE_1}}，须保留原标记。' },
      { unitId: reference.id, message: 'This stale failure must not be sent.' }] });
  assert.deepEqual(repair.wire.targetIds, [pending.id]);
  assert.ok(repair.prompt.includes('目标标记是必需的交稿结构'));
  assert.ok(repair.prompt.includes('[u1]：缺少 {{LINE_1}}'));
  assert.ok(repair.prompt.includes('{{CTRL_0}} → {{LINE_1}}'));
  const repairDetails = repair.prompt.slice(repair.prompt.indexOf('【本次需要修正的问题】'), repair.prompt.indexOf('【统一译名】'));
  assert.ok(repair.prompt.indexOf('【按需能力】') < repair.prompt.indexOf('【本次需要修正的问题】'));
  assert.ok(!repair.prompt.includes('This stale failure'));
  for (const capability of ['"remarks"', '"decisions"', '"terms"']) {
    assert.ok(repair.prompt.includes(capability));
    assert.ok(!repairDetails.includes(capability));
  }
  for (const value of [pending.source, reference.source, reference.translation, 'Traveler', 'Refuse the invitation', '旅人', 'read', 'character'])
    assert.ok(repair.prompt.includes(value), value);
  for (const value of [pending.id, reference.id, 'whole-scene']) assert.ok(!repair.prompt.includes(value), value);
  assert.equal(repair.prompt.replace(repairDetails, ''), base.prompt, 'Only the repair section is added');
  const response = receiveTextResponse('[u1]\n等候 {{CTRL_0}}{{LINE_1}}在门口。\n[完成]', { wire: repair.wire, finishReason: 'stop' });
  assert.equal(response.records[0].id, pending.id);
  assert.throws(() => receiveTextResponse('等候 {{CTRL_0}}{{LINE_1}}在门口。', { wire: repair.wire, finishReason: 'stop' }),
    { code: 'INVALID_RESPONSE' }, 'One pending target still never licenses an unmarked answer');
});

test('repair references use the negotiated marker depth and retain the no-edit review contract', () => {
  for (const role of ['translation', 'proofreading']) {
    const pending = { ...unit, source: '[u77]\nLiteral marker in game text. {{CTRL_0}}' };
    const base = taskPrompt(role, [pending], 'zh-Hans', [], [], { reviewProtocol: role === 'proofreading' });
    const repair = repairTextPrompt(base, `尚未收到 ${pending.id}`, { missingIds: [pending.id] });
    assert.equal(repair.wire.state.markerDepth, 2);
    assert.ok(repair.prompt.startsWith(base.prompt.slice(0, base.prompt.indexOf('【待处理文字】'))));
    assert.ok(repair.prompt.includes('[[u1]]：尚未收到可接纳的本条结果'));
    assert.ok(repair.prompt.includes('尚未收到 [[u1]]'));
    assert.equal(repair.prompt.split('\n').filter(line => line === '[[u1]]').length, 1,
      'The actual target marker is not duplicated as an executable reply example');
    if (role === 'proofreading') {
      assert.ok(repair.prompt.includes('没有修改时只返回完成标记'));
      assert.equal(receiveTextResponse('[[完成]]', { wire: repair.wire, finishReason: 'stop' }).review.reviewedIds[0], pending.id);
    }
  }
});

test('scope counts describe the complete evidence scope, not an expanded delivery list', () => {
  const story = { scopes: [{ kind: 'scene', id: 'full-scene', total: 182, targetCount: 141, providedTextCount: 1 }] };
  const prompt = taskPrompt('translation', [unit], 'zh-Hans', [], [], { story });
  assert.deepEqual(prompt.wire.payload.story, story, 'The complete scene metadata remains host-owned and unchanged');
  assert.ok(prompt.prompt.includes('"scopeTargetCount":141'));
  assert.ok(!prompt.prompt.includes('"targetCount":141'));
  assert.ok(prompt.prompt.includes('不是本次交稿数量'));
  assert.deepEqual(prompt.wire.targetIds, [unit.id]);
});

test('ordinary review advertises a valid question kind rather than an impossible joined enum', () => {
  const { wire, prompt } = taskPrompt('proofreading', [unit], 'zh-Hans', [], [], { reviewProtocol: true });
  assert.ok(prompt.includes('"needs_evidence","说明"'));
  assert.ok(!prompt.includes('needs_evidence或source_ambiguity'));
  const reply = '[完成]\n[附加信息]\n{"questions":[["u1","needs_evidence","需要核对人物称呼"]]}';
  assert.equal(receiveTextResponse(reply, { wire, finishReason: 'stop' }).review.issues[0].kind, 'needs_evidence');
});
