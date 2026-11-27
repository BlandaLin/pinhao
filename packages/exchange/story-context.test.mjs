import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNativeSourceContext } from './source-context.mjs';
import { buildStoryContext, readStoryRelationships, storyMaterialEntrypoints, storyReadingMarkdown } from './story.mjs';

function nativeUnit(id, { carrier = 'resources-a', recordKey = id, blockKey = 'dialogue', engine = 'godot',
  facts = {}, ...fields } = {}, context = {}) {
  const values = { origin: { engine, carrier, member: 'shared.dialogue', objectKey: 'root' },
    blockKey, recordKey, ...fields };
  const proofs = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null).map(([field]) => [field,
    { basis: 'native-resource-parse', locator: { field, recordKey } }]));
  const sourceContext = buildNativeSourceContext({ ...values, facts: { ...proofs, ...facts } }, 'a'.repeat(64));
  return { id, source: 'A complete line.', kind: 'dialogue', context: { file: 'shared.dialogue', ...context, sourceContext } };
}

test('story blocks distinguish carrier and confirmed block, then fall back to record or unit', () => {
  const units = [nativeUnit('a'), nativeUnit('b'), nativeUnit('c', { carrier: 'resources-b' }),
    nativeUnit('d', { blockKey: 'later' }), nativeUnit('e', { blockKey: null, recordKey: 'row' }),
    nativeUnit('f', { blockKey: null, recordKey: 'row' }), nativeUnit('g', { blockKey: null, recordKey: null }),
    nativeUnit('h', { blockKey: null, recordKey: null })];
  assert.deepEqual(buildStoryContext(units).blocks.map(block => block.unitIds),
    [['a', 'b'], ['c'], ['d'], ['e', 'f'], ['g'], ['h']]);
});

test('two static targets resolve within the same physical resource, including a control-only record', () => {
  const edges = [{ kind: 'jump', fromRecordKey: 'start', targetRecordKey: 'spoken' },
    { kind: 'choice', fromRecordKey: 'start', targetRecordKey: 'control' }];
  const edgeProof = { basis: 'godot-dialogue-static-target', locator: { positions: [
    { recordKey: 'start', offsets: [50], targetRecordKey: 'control', targetOffset: 200 },
  ] } };
  const units = [nativeUnit('a', { recordKey: 'start', edges, facts: { edges: edgeProof } }), nativeUnit('b', { recordKey: 'spoken' }),
    nativeUnit('c', { recordKey: 'spoken', carrier: 'resources-b' }),
    nativeUnit('d', { recordKey: 'control', carrier: 'resources-b' })];
  const story = buildStoryContext(units), [block] = story.blocks;
  assert.deepEqual(story.links.map(({ state, command, target, targetBlockIds }) =>
    [state, command, target.recordKey, targetBlockIds]), [
    ['confirmed', 'start', 'spoken', [block.id]], ['confirmed', 'start', 'control', [block.id]],
  ]);
  assert.equal(readStoryRelationships(story, story.scenes[0].scope).total, 2);
  assert.deepEqual(block.unitIds, ['a', 'b']);
  assert.doesNotMatch(JSON.stringify(storyMaterialEntrypoints(story, [units[0]])), /resources-a|shared\.dialogue/);
  assert.doesNotMatch(story.scenes[0].title, /resources-a|shared\.dialogue/);
});

test('unknown targets and Unity plural variants produce zero story links', () => {
  const unknown = { basis: 'native-resource-parse', locator: { field: 'edges' }, state: 'unknown' };
  const legacy = [{ kind: 'conditional-branch', target: { file: 'shared.dialogue' } }];
  const units = [nativeUnit('dynamic', { facts: { edges: unknown } }), nativeUnit('missing', { facts: { edges: unknown } }),
    nativeUnit('unlocated', { edges: [{ kind: 'jump', fromRecordKey: 'unlocated', targetRecordKey: 'absent' }] }),
    nativeUnit('plural', { engine: 'unity' }, { branch: 'other', storyLinks: legacy })];
  const story = buildStoryContext(units);
  assert.equal(story.links.length, 0);
  assert.doesNotMatch(storyReadingMarkdown(story, units), /"other"/);
});

test('only proved source roles bind, and identical labels never merge separate record or carrier scopes', () => {
  const speaker = { namespace: 'godot.dialogue.character', key: 'Lin', label: 'Lin', scope: 'record' };
  const units = [nativeUnit('a', { recordKey: 'one', speaker }), nativeUnit('b', { recordKey: 'two', speaker }),
    nativeUnit('c', { carrier: 'resources-b', recordKey: 'one', speaker }),
    nativeUnit('hint', { speaker, facts: { speaker: { basis: 'visible-label', locator: { field: 'name' }, state: 'hint' } } },
      { speaker: 'Author-controlled label', actorId: 11 })];
  const story = buildStoryContext(units);
  assert.deepEqual(story.characters.map(character => [character.names, character.unitIds]),
    [[['Lin'], ['a']], [['Lin'], ['b']], [['Lin'], ['c']]]);
  assert.equal(new Set(story.characters.map(character => character.id)).size, 3);
  assert.ok(story.characters.every(character => character.bindings[0].proofHash.length === 64));
});
