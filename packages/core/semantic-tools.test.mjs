import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareEvidencePages, projectEvidenceReplies, resolveEvidenceRequests } from './semantic-tools.mjs';
import { createDependencySnapshot, dependenciesFresh } from './semantic-state.mjs';
import { buildStoryContext, compactStoryUnits } from '../exchange/story.mjs';

const row = (id, patch = {}) => ({ id: `u${id}`, source: `Room ${id}`, translation: `Room ${id}`, notes: '', revision: 0,
  context: { file: 'scene.json' }, kind: 'message', tokens: [], ...patch });

test('indexed source queries return exact evidence and negative answers with host receipts', () => {
  const units = [row(1), row(2, { source: 'Captain Rose' })];
  const result = resolveEvidenceRequests([{ query: { text: 'Captain' }, reason: 'speaker identity' }, { query: { text: 'Absent' } }], units);
  assert.deepEqual(result.answers.map(answer => answer.total), [1, 0]);
  assert.deepEqual(result.units.map(unit => unit.id), ['u2']);
  const snapshot = createDependencySnapshot({ units: [units[0]], receipts: result.receipts });
  assert.equal(dependenciesFresh(snapshot, { units }), true);
  assert.equal(dependenciesFresh(snapshot, { units: [...units, row(3, { source: 'Absent person' })] }), false);
});

test('query cursors reach sixty records exactly through final bounded pages', () => {
  const units = Array.from({ length: 60 }, (_, id) => row(id)), seen = [];
  let offset = 0;
  do {
    const result = resolveEvidenceRequests([{ query: { text: 'Room', offset, limit: 32 } }], units);
    seen.push(...result.answers[0].returnedIds); offset = result.answers[0].nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen, units.map(unit => unit.id));
  assert.equal(new Set(seen).size, 60);
});

test('compact terminology entries can read every normalized occurrence without weakening literal queries', () => {
  const units = Array.from({ length: 70 }, (_, id) => row(id, { source: id % 2 ? 'ミナが来た。' : 'ﾐﾅが来た。' }));
  units.push(row(71, { source: 'ミナコが来た。' }), row(72, { source: '{{ミナ}}' }));
  const seen = []; let offset = 0;
  do {
    const result = resolveEvidenceRequests([{ query: { term: 'ミナ', offset, limit: 32 } }], units);
    assert.equal(result.answers[0].total, 70);
    seen.push(...result.answers[0].returnedIds); offset = result.answers[0].nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen, units.slice(0, 70).map(unit => unit.id));
  const literal = resolveEvidenceRequests([{ query: { text: 'ミナ' } }], units);
  assert.equal(literal.answers[0].total, 37, 'Existing substring queries keep their exact behavior');
  const read = resolveEvidenceRequests([{ query: { term: 'ミナ' } }], units);
  const snapshot = createDependencySnapshot({ units: [], receipts: read.receipts });
  assert.equal(dependenciesFresh(snapshot, { units }), true);
  assert.equal(dependenciesFresh(snapshot, { units: [...units, row(73, { source: 'ﾐﾅも来た。' })] }), false);
  assert.equal(dependenciesFresh(snapshot, { units: units.slice(1) }), false);
  const changed = units.map((unit, index) => index ? unit : { ...unit, source: 'ﾐﾅが帰る。' });
  assert.equal(dependenciesFresh(snapshot, { units: changed }), false);
});

test('overlapping queries share their visible records while preserving both query receipts', () => {
  const units = Array.from({ length: 40 }, (_, id) => row(id));
  const result = resolveEvidenceRequests([{ query: { text: 'Room', limit: 32 } }, { query: { ids: ['u0', 'u1'] } }], units);
  assert.equal(result.units.length, 32); assert.deepEqual(result.answers[1].returnedIds, ['u0', 'u1']);
  assert.equal(result.receipts.filter(receipt => receipt.kind === 'query').length, 2);
});

test('evidence character limits preserve whole source units and an exact next offset', () => {
  const units = [row(1, { source: 'Complete source '.repeat(100) }), row(2)];
  const result = resolveEvidenceRequests([{ query: { kinds: ['message'] } }], units, { maxCharacters: 30 });
  assert.deepEqual(result.answers[0].returnedIds, ['u1']); assert.equal(result.units[0].source, units[0].source);
  assert.equal(result.answers[0].nextOffset, 1);
});

test('story pages share the evidence budget and their receipts cover only returned whole units', () => {
  const units = compactStoryUnits(Array.from({ length: 40 }, (_, id) => row(id, {
    source: `Complete paragraph ${id}. `.repeat(30), context: { file: 'scene.json', event: 1 },
  })));
  const story = buildStoryContext(units), scene = { kind: 'scene', id: story.scenes[0].id };
  const seen = [];
  let offset = 0;
  while (offset !== null) {
    const result = resolveEvidenceRequests([{ query: { story: scene, offset, limit: 32 } }], units,
      { story, maxCharacters: 1800 });
    assert.ok(result.units.length > 0 && result.units.length < 32);
    assert.deepEqual(result.storyReceipts[0].unitIds, result.answers[0].returnedIds);
    assert.equal(result.storyReceipts[0].offset, offset);
    assert.equal(result.storyReceipts[0].nextOffset, result.answers[0].nextOffset ?? units.length);
    seen.push(...result.answers[0].returnedIds);
    offset = result.answers[0].nextOffset;
  }
  assert.deepEqual(seen, units.map(unit => unit.id));
});

test('a linked story display group stays atomic when its full page exceeds the budget', () => {
  const units = compactStoryUnits([row(1, { context: { file: 'scene.json', event: 1, syncGroup: 'label' } }),
    row(2, { context: { file: 'scene.json', event: 1, syncGroup: 'label' } }), row(3)]);
  const story = buildStoryContext(units);
  const result = resolveEvidenceRequests([{ query: { story: { kind: 'scene', id: story.scenes[0].id }, limit: 32 } }], units,
    { story, maxCharacters: 10 });
  assert.deepEqual(result.units.map(unit => unit.id), ['u1', 'u2']);
  assert.equal(result.storyReceipts[0].nextOffset, 2);
  assert.equal(result.answers[0].nextOffset, null);
});

test('complete relationship materials use separate bounded pages without repeating graphs on every text page', () => {
  const links = Array.from({ length: 1000 }, (_, command) => ({ kind: 'conditional-branch', command,
    condition: [0, command, 0], state: 'confirmed', target: { event: 1 }, branch: 'then' }));
  const units = compactStoryUnits(Array.from({ length: 80 }, (_, id) => row(id, { context: { file: 'scene.json', event: 1, storyLinks: links } })));
  const story = buildStoryContext(units), scene = { kind: 'scene', id: story.scenes[0].id };
  const first = resolveEvidenceRequests([{ query: { story: scene, offset: 0, limit: 16 } }], units, { story });
  assert.equal(first.answers[0].relationships.length, 32); assert.equal(first.answers[0].relationshipTotal, 1000);
  assert.equal(first.answers[0].nextRelationshipOffset, 32); assert.equal(first.answers[0].blocks[0].unitIds, undefined);
  const next = resolveEvidenceRequests([{ query: { story: scene, offset: 16, limit: 16 } }], units, { story });
  assert.equal(next.answers[0].relationships, undefined); assert.equal(next.answers[0].relationshipTotal, 1000);
  const seen = first.answers[0].relationships.map(link => link.id);
  let cursor = first.answers[0].relationshipQuery;
  while (cursor) {
    const result = resolveEvidenceRequests([{ query: cursor }], units, { story });
    assert.equal(result.units.length, 0); assert.equal(result.storyReceipts.length, 1);
    assert.equal(result.storyReceipts[0].scopeKind, 'relationships');
    assert.equal(result.storyReceipts[0].offset, cursor.offset);
    assert.ok(result.answers[0].relationships.length <= 32);
    assert.equal(result.receipts.some(receipt => receipt.unitId === 'u0' || receipt.id === 'u0'), true);
    seen.push(...result.answers[0].relationships.map(link => link.id));
    cursor = result.answers[0].relationshipQuery;
  }
  assert.equal(new Set(seen).size, 1000);
  assert.equal(seen.length, 1000);
  const snapshot = createDependencySnapshot({ units: [], receipts: first.receipts });
  assert.equal(dependenciesFresh(snapshot, { units }), true);
  const changed = compactStoryUnits(units.map((unit, index) => index ? unit : { ...unit,
    context: { ...unit.context, storyLinks: [...links, { ...links[0], command: 1001 }] } }));
  assert.equal(dependenciesFresh(snapshot, { units: changed }), false);
});

for (const query of [{ path: 'secret' }, {}, { ids: 'u1' }, { text: 3 }, { term: [] }, { term: 'x'.repeat(2049) }, { text: 'Room', offset: -1 }, { text: 'Room', limit: 100 }]) {
  test(`malformed evidence queries fail inside the text capability: ${JSON.stringify(query)}`, () => {
    assert.throws(() => resolveEvidenceRequests([{ query }], [row(1)]), { code: 'INVALID_EVIDENCE_REQUEST' });
  });
}

test('the persisted scene and relationship cursors finish 137 rows and 73 links independently', () => {
  const links = Array.from({ length: 73 }, (_, command) => ({ kind: 'conditional-branch', command,
    condition: [0, command, 0], state: 'confirmed', target: { event: 1 }, branch: 'then' }));
  const units = compactStoryUnits(Array.from({ length: 137 }, (_, id) => row(id, {
    context: { file: 'scene.json', event: 1, ...(id === 0 ? { storyLinks: links } : {}) },
  })));
  const story = buildStoryContext(units), scene = { kind: 'scene', id: story.scenes[0].id };
  let state, offset = 0, relationships;
  const bodyIds = [], linkIds = [], offsets = [];
  while (offset !== null || relationships) {
    const queries = [];
    if (offset !== null) { offsets.push(offset); queries.push({ query: { story: scene, offset, limit: 16 } }); }
    if (relationships) queries.push({ query: relationships });
    state = prepareEvidencePages(queries, units, { story, maxCharacters: 20000,
      checkpoint: state && JSON.parse(JSON.stringify(state.checkpoint)), readMaterialHashes: state?.readMaterialHashes });
    assert.equal(state.progress, true);
    const body = state.answers.find(answer => answer.query.story.mode !== 'relationships');
    if (body) { bodyIds.push(...body.returnedIds); offset = body.nextOffset; }
    for (const answer of state.answers) {
      linkIds.push(...(answer.relationships ?? []).map(link => link.id));
      relationships = answer.relationshipQuery;
    }
  }
  assert.deepEqual(offsets, [0, 16, 32, 48, 64, 80, 96, 112, 128]);
  assert.deepEqual(bodyIds, units.map(unit => unit.id));
  assert.equal(linkIds.length, 73);
  assert.equal(new Set(linkIds).size, 73);
  const scopes = Object.values(state.checkpoint.scopes);
  assert.deepEqual(scopes.map(({ section, ranges, nextOffset, eof }) => ({ section, ranges, nextOffset, eof })), [
    { section: 'body', ranges: [[0, 137]], nextOffset: null, eof: true },
    { section: 'relations', ranges: [[0, 73]], nextOffset: null, eof: true },
  ]);

  const relation = { story: { ...scene, mode: 'relationships' }, offset: 32, limit: 32 };
  const deferred = prepareEvidencePages([{ query: { ids: ['u0'] } }, { query: relation }], units,
    { story, maxCharacters: 1 });
  assert.deepEqual(deferred.checkpoint.deferredQueries, [relation]);
  assert.equal(deferred.answers[1].nextOffset, 32);
  const resumed = prepareEvidencePages([{ query: relation }], units, { story, checkpoint: deferred.checkpoint,
    readMaterialHashes: deferred.readMaterialHashes, maxCharacters: 20000 });
  assert.deepEqual(resumed.answers[0].readRanges, [[32, 64]]);
  assert.deepEqual(resumed.answers[0].returnedIds, linkIds.slice(32, 64));
});

test('a 170-occurrence term keeps exact offsets while a deferred query resumes at its saved position', () => {
  const units = Array.from({ length: 170 }, (_, id) => row(id, { source: `Mina arrives ${id}.` }));
  const seen = [], offsets = [];
  let state, offset = 0;
  while (offset !== null) {
    offsets.push(offset);
    const queries = [{ query: { term: 'Mina', offset, limit: 32 } }];
    if (offset === 0) queries.push({ query: { ids: ['u169'], offset: 0 } });
    state = prepareEvidencePages(queries, units, { checkpoint: state?.checkpoint, readMaterialHashes: state?.readMaterialHashes });
    if (offset === 0) {
      assert.equal(state.answers[1].deferred, '下一页材料将从此位置继续读取');
      assert.equal(state.answers[1].nextOffset, 0);
      assert.deepEqual(state.checkpoint.deferredQueries, [{ ids: ['u169'], offset: 0, limit: 16 }]);
    }
    const term = state.answers.find(answer => answer.query.term);
    seen.push(...term.returnedIds);
    offset = term.nextOffset;
    if (offset === 32) {
      const saved = JSON.parse(JSON.stringify(state.checkpoint));
      state = prepareEvidencePages([{ query: saved.deferredQueries[0] }], units,
        { checkpoint: saved, readMaterialHashes: state.readMaterialHashes });
      assert.deepEqual(state.answers[0].returnedIds, ['u169']);
      assert.deepEqual(state.answers[0].readRanges, [[0, 1]]);
      assert.deepEqual(state.checkpoint.deferredQueries, []);
    }
  }
  assert.deepEqual(offsets, [0, 32, 64, 96, 128, 160]);
  assert.deepEqual(seen, units.map(unit => unit.id));
});

test('a reordered ID set hits the same page and overlap delivers only unseen intervals', () => {
  const units = Array.from({ length: 6 }, (_, id) => row(id));
  const ids = units.map(unit => unit.id);
  const first = prepareEvidencePages([{ query: { ids, offset: 2, limit: 2 }, reason: 'first phrasing' }], units);
  assert.deepEqual(first.answers[0].returnedIds, ['u2', 'u3']);
  const overlap = prepareEvidencePages([{ query: { ids: [...ids].reverse(), limit: 6 }, reason: 'different phrasing' }], units,
    { checkpoint: first.checkpoint, readMaterialHashes: first.readMaterialHashes });
  assert.deepEqual(overlap.answers[0].readRanges, [[0, 2], [4, 6]]);
  assert.deepEqual(overlap.answers[0].returnedIds, ['u0', 'u1', 'u4', 'u5']);
  const repeat = prepareEvidencePages([{ query: { ids: [...ids, 'u0'], limit: 32 }, reason: 'repeat' }], units,
    { checkpoint: overlap.checkpoint, readMaterialHashes: overlap.readMaterialHashes });
  assert.equal(repeat.pageReads, 0);
  assert.equal(repeat.pageHits, 1);
  assert.equal(repeat.progress, false);
  assert.deepEqual(repeat.answers, []);
  assert.deepEqual(repeat.units, []);
  assert.deepEqual(repeat.nextQueries, []);
  assert.deepEqual(repeat.localReceipts[0].readRanges, [[0, 6]]);
  assert.equal(repeat.localReceipts[0].nextOffset, null);
});

test('raw evidence tail counts records and accepted material becomes a receipt after staging', () => {
  const items = Array.from({ length: 18 }, (_, index) => ({ field: `record ${index}` }));
  const units = [row(1, { context: { evidence: items } })];
  const query = { evidence: { unitId: 'u1', section: 'evidence' }, limit: 16 };
  const first = prepareEvidencePages([{ query }], units);
  assert.equal(first.answers[0].nextOffset, 16);
  const tail = prepareEvidencePages([{ query: { ...query, offset: 16 } }], units,
    { checkpoint: first.checkpoint, readMaterialHashes: first.readMaterialHashes });
  assert.deepEqual(tail.answers[0].rawEvidence, items.slice(16));
  assert.deepEqual(tail.answers[0].readRanges, [[16, 18]]);
  assert.equal(tail.answers[0].nextOffset, null);
  assert.equal(tail.storyReceipts[0].nextOffset, 18);
  const projected = projectEvidenceReplies(JSON.parse(JSON.stringify(tail.answers)), new Set(['u1']))[0];
  assert.equal(projected.rawEvidence, undefined);
  assert.deepEqual(projected.returnedIds, []);
  assert.deepEqual(projected.acceptedIds, ['u1']);
  assert.deepEqual(projected.readRanges, [[16, 18]]);
});

test('negative receipts and changed wording alone make no progress', () => {
  const units = [row(1)];
  const first = prepareEvidencePages([{ query: { text: 'missing' }, reason: 'read-scope' }], units);
  assert.equal(first.answers.length, 1);
  assert.equal(first.progress, false);
  const replay = prepareEvidencePages([{ query: { text: 'missing' }, reason: 'a new explanation' }], units,
    { checkpoint: first.checkpoint, readMaterialHashes: first.readMaterialHashes });
  assert.equal(replay.progress, false);
  assert.equal(replay.answers.length, 0);
  assert.equal(replay.pageHits, 1);
  assert.equal(replay.localReceipts[0].total, 0);
  assert.deepEqual(replay.nextQueries, []);

  const material = prepareEvidencePages([{ query: { text: 'Room' } }], units);
  const rephrased = prepareEvidencePages([{ query: { kinds: ['message'] } }], [{ ...units[0], notes: 'Another note' }],
    { checkpoint: material.checkpoint, readMaterialHashes: material.readMaterialHashes });
  assert.equal(rephrased.progress, false);
  assert.deepEqual(rephrased.answers, []);
  assert.deepEqual(rephrased.units, []);
});

test('another raw position with identical content yields a cursor receipt without progress', () => {
  const units = [row(1, { context: { references: ['same text', 'same text'] } })];
  const query = { evidence: { unitId: 'u1', section: 'references' }, limit: 1 };
  const first = prepareEvidencePages([{ query }], units);
  assert.equal(first.progress, true);
  const secondQuery = { query: { ...query, offset: 1 } };
  const second = prepareEvidencePages([secondQuery], units, { checkpoint: first.checkpoint, readMaterialHashes: first.readMaterialHashes });
  assert.equal(second.progress, false);
  assert.deepEqual(second.answers[0].readRanges, [[1, 2]]);
  assert.equal(second.answers[0].rawEvidence, undefined);
  assert.equal(second.answers[0].nextOffset, null);
  const repeat = prepareEvidencePages([secondQuery], units, { checkpoint: second.checkpoint, readMaterialHashes: second.readMaterialHashes });
  assert.equal(repeat.pageHits, 1);
  assert.deepEqual(repeat.answers, []);
});
