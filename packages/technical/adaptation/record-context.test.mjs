// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildNativeSourceContext, confirmedSourceFact, sourceBoundary } from '../../exchange/source-context.mjs';
import { createRecordSourceReader, readRecordSourceContexts } from './record-context.mjs';
import { readTable, renderTableCell } from './table-format.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const projectId = 'fixture-project';
const confirmation = { kind: 'human', actor: 'fixture-editor', source: 'review-verified-record-columns' };
const strong = context => ['speaker', 'addressee', 'blockKey', 'branchPath'].filter(field => confirmedSourceFact(context, field));

function tableFixture(delimiter, rows) {
  const file = delimiter === ',' ? 'chapter.csv' : 'chapter.tsv';
  const header = ['☀', 'ab/é', '現◇', 'ü~', '待?', 'abc', 'γ'];
  const bytes = Buffer.from('\ufeff' + [header, ...rows].map(row => row.map(renderTableCell).join(delimiter)).join('\r\n') + '\r\n');
  const view = readTable({ file, bytes });
  const units = view.rows.map((cells, index) => ({ id: `row-${index}`, source: cells[2].value || cells[1].value,
    locator: { file, format: 'table-cell', encoding: 'utf-8', byteStart: cells[2].byteStart, byteEnd: cells[2].byteEnd,
      table: { delimiter, keyColumn: '☀', sourceColumn: 'ab/é', targetColumn: '現◇', key: cells[0].value } } }));
  return { file, bytes, units };
}

const tableRows = [['ka', 'First line.\r\nSecond line.', '', 'Rin', 'kb', 'north', 'left'],
  ['kb', 'Second record.', 'Dialogue B.', 'Eri', 'ka', 'north', 'left']];
const tableRoles = { speaker: { column: 'ü~' }, addressee: { column: '待?', reference: { column: '☀' } },
  block: { column: 'abc' }, branch: { column: 'γ' } };

const jsonRows = [{ 'a~': 'k0', '🜁': 'First line.', 'b/c': 'Rin', '0': 'era', '§': 'north', '∆': 'left' },
  { 'a~': 'k1', '🜁': 'Other line.', 'b/c': 'Eri', '0': 'rin', '§': 'north', '∆': 'left' }];
function jsonFixture({ rows = jsonRows, cast = [{ '£': 'era' }, { '£': 'rin' }], raw } = {}) {
  const file = 'chapter.json', bytes = raw ? Buffer.from(raw) : Buffer.concat([
    Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ '??': rows, '!': cast }), 'utf16le'),
  ]);
  const units = rows.map((row, index) => ({ id: `row-${index}`, source: row['🜁'], locator: { file, pointer: `/??/${index}/🜁` } }));
  return { file, bytes, units };
}

const jsonRoles = { speaker: { pointer: '/b~1c' }, addressee: { pointer: '/0', reference: { collection: '/!', pointer: '/£' } },
  block: { pointer: '/§' }, branch: { pointer: '/∆' } };

function readerWithMap(fixture, roles, recordKey, options = {}, mapChanges = {}) {
  const source = { file: fixture.file, bytes: fixture.bytes, projectId, ...options };
  const physical = createRecordSourceReader(source);
  const roleMap = { version: 1, projectId, carrier: source.carrier ?? fixture.file, carrierHash: source.carrierHash ?? digest(fixture.bytes),
    member: fixture.file, shapeHash: physical.shapeHash, roles, recordKey, confirmation, ...mapChanges };
  return { reader: createRecordSourceReader({ ...source, roleMaps: [roleMap] }), roleMap, physical };
}

for (const [format, delimiter] of [['CSV', ','], ['TSV', '\t']]) {
  test(`${format} confirms arbitrary role columns and rereads only the located record`, () => {
    const fixture = tableFixture(delimiter, tableRows), { reader, physical } = readerWithMap(fixture, tableRoles, { column: '☀' });
    const [first, second] = fixture.units.map(unit => reader.contextFor(unit));
    assert.deepEqual(strong(first), ['speaker', 'addressee', 'blockKey', 'branchPath']);
    assert.deepEqual(strong(second), strong(first));
    assert.equal(first.speaker.label, 'Rin');
    assert.equal(first.addressee.label, 'kb');
    assert.equal(first.addressee.scope, 'resource');
    assert.equal(first.facts.addressee.locator.field.reference.header, '☀');
    assert.equal(first.blockKey, second.blockKey);
    assert.deepEqual(first.branchPath, ['left']);
    assert.equal(first.recordKey, 'ka');
    assert.equal(first.ordinal, 0);
    assert.equal(first.recordLocator.column, 2);
    assert.equal(reader.readEvidence(first)[1].value, 'First line.\r\nSecond line.');
    assert.equal(reader.readEvidence(second)[3].value, 'Eri');
    assert.equal(first.facts.recordLocator.resourceHash, digest(fixture.bytes));
    const structural = physical.contextFor(fixture.units[0]);
    assert.deepEqual(strong(structural), []);
    assert.equal(structural.recordKey, 'ka');
    assert.equal(sourceBoundary({ id: 'unit', context: { sourceContext: structural } }).branchKnown, false);
  });
}

test('JSON confirms arbitrary escaped relative pointers, unique foreign keys and array position', () => {
  const fixture = jsonFixture(), { reader, physical } = readerWithMap(fixture, jsonRoles, { collection: '/??', pointer: '/a~0' });
  const [first, second] = fixture.units.map(unit => reader.contextFor(unit));
  assert.deepEqual(strong(first), ['speaker', 'addressee', 'blockKey', 'branchPath']);
  assert.deepEqual(strong(second), strong(first));
  assert.equal(first.speaker.label, 'Rin');
  assert.equal(first.addressee.label, 'era');
  assert.equal(first.facts.speaker.locator.field.pointer, '/??/0/b~1c');
  assert.equal(first.facts.addressee.locator.field.reference.pointer, '/!/0/£');
  assert.equal(second.ordinal, 1);
  assert.deepEqual(second.recordLocator, { kind: 'json', pointer: '/??/1/🜁', recordPointer: '/??/1', position: '🜁' });
  assert.deepEqual(reader.readEvidence(second), jsonRows[1]);
  const structural = physical.contextFor(fixture.units[1]);
  assert.deepEqual(strong(structural), []);
  assert.deepEqual(structural.recordLocator, second.recordLocator);
});

test('a JSON string-array target retains its exact array position and only its enclosing record', () => {
  const file = 'array.json', values = ['First array value.', 'Second array value.'];
  const reader = createRecordSourceReader({ file, bytes: Buffer.from(JSON.stringify({ 'xy~': values, other: 'Separate field.' })) });
  const context = reader.contextFor({ source: values[1], locator: { file, pointer: '/xy~0/1' } });
  assert.deepEqual(context.recordLocator, { kind: 'json', pointer: '/xy~0/1', recordPointer: '/xy~0', position: 1 });
  assert.equal(context.ordinal, 1);
  assert.deepEqual(reader.readEvidence(context), values);
  assert.equal(confirmedSourceFact(reader.contextFor({ source: values[1], locator: { file, pointer: '/xy~0/01' } }), 'recordLocator'), undefined);
});

test('duplicate table keys, JSON record keys and decoded JSON properties yield zero strong bindings', () => {
  const duplicateTable = tableFixture(',', [tableRows[0], ['ka', ...tableRows[1].slice(1)]]);
  const duplicateJson = jsonFixture({ rows: [jsonRows[0], { ...jsonRows[1], 'a~': 'k0' }] });
  // The escaped second property decodes to the same value as the first property name.
  const duplicateProperty = jsonFixture({ raw: JSON.stringify({ '??': jsonRows, '!': [{ '£': 'era' }, { '£': 'rin' }] })
    .replace('"a~":"k0"', '"a~":"ignored","a\\u007e":"k0"') });
  const results = [
    [duplicateTable, tableRoles, { column: '☀' }],
    [duplicateJson, jsonRoles, { collection: '/??', pointer: '/a~0' }],
    [duplicateProperty, jsonRoles, { collection: '/??', pointer: '/a~0' }],
  ];
  for (const [fixture, roles, key] of results) {
    const { reader } = readerWithMap(fixture, roles, key);
    assert.deepEqual(fixture.units.map(unit => strong(reader.contextFor(unit)).length), [0, 0]);
    assert.ok(confirmedSourceFact(reader.contextFor(fixture.units[0]), 'origin'));
  }
});

test('an inconsistent row or missing foreign key suppresses the entire role binding', () => {
  const fixture = tableFixture(',', tableRows);
  const { reader } = readerWithMap(fixture, tableRoles, { column: '☀' });
  const [first, second] = fixture.units;
  const badSpan = { ...first, locator: { ...second.locator, table: first.locator.table } };
  assert.equal(confirmedSourceFact(reader.contextFor(badSpan), 'recordLocator'), undefined);
  assert.deepEqual(strong(reader.contextFor(badSpan)), []);
  const tableMissing = tableFixture('\t', [['ka', 'First line.', '', 'Rin', 'missing', 'north', 'left']]);
  const jsonMissing = jsonFixture({ cast: [{ '£': 'rin' }] });
  assert.deepEqual(strong(readerWithMap(tableMissing, tableRoles, { column: '☀' }).reader.contextFor(tableMissing.units[0])), []);
  const jsonReader = readerWithMap(jsonMissing, jsonRoles, { pointer: '/a~0' }).reader;
  assert.deepEqual(strong(jsonReader.contextFor(jsonMissing.units[0])), []);
  const badPointer = { ...jsonMissing.units[0], locator: jsonMissing.units[1].locator };
  assert.equal(confirmedSourceFact(jsonReader.contextFor(badPointer), 'recordLocator'), undefined);
  assert.deepEqual(strong(jsonReader.contextFor(badPointer)), []);
});

test('guest claims, invalid confirmation and confirmation from another project or carrier yield zero strong bindings', () => {
  const fixture = jsonFixture(), { physical, roleMap } = readerWithMap(fixture, jsonRoles, { pointer: '/a~0' });
  const original = fixture.units[0], fake = { namespace: 'other', key: 'role', label: 'Fake', scope: 'resource' };
  const seed = physical.contextFor(original);
  const forged = buildNativeSourceContext({ ...seed, speaker: fake, facts: { ...seed.facts,
    speaker: { basis: 'human-role-map-host-readback', locator: { source: 'guest' } } } }, digest(fixture.bytes));
  assert.ok(confirmedSourceFact(forged, 'speaker'));
  const unit = { ...original, roleMap, context: { speaker: 'Fake', scene: 'Fake scene', roleMap, sourceContext: forged } };
  assert.deepEqual(strong(physical.contextFor(unit)), []);
  for (const mapChanges of [{ confirmation: { ...confirmation, kind: 'guest' } }, { projectId: 'other' },
    { carrier: 'other.pak' }, { member: 'other.json' }, { roles: { actor: { pointer: '/b~1c' } } }]) {
    const { reader } = readerWithMap(fixture, jsonRoles, { pointer: '/a~0' }, {}, mapChanges);
    const result = reader.contextFor(unit);
    assert.deepEqual(strong(result), []);
    assert.deepEqual(result.recordLocator, seed.recordLocator);
  }
});

test('header or JSON shape drift leaves structural evidence and yields zero strong bindings', () => {
  const table = tableFixture(',', tableRows), json = jsonFixture();
  const originalTable = readerWithMap(table, tableRoles, { column: '☀' }).roleMap;
  const originalJson = readerWithMap(json, jsonRoles, { pointer: '/a~0' }).roleMap;
  const tableDrift = { ...table, bytes: Buffer.from(table.bytes.toString('utf8').replace('"abc"', '"new"')) };
  const jsonDrift = jsonFixture({ rows: [{ ...jsonRows[0], unused: true }, jsonRows[1]] });
  for (const [fixture, stale] of [[tableDrift, originalTable], [jsonDrift, originalJson]]) {
    const reader = createRecordSourceReader({ ...fixture, projectId, roleMaps: [{ ...stale, carrierHash: digest(fixture.bytes) }] });
    assert.notEqual(reader.shapeHash, stale.shapeHash);
    const result = reader.contextFor(fixture.units[0]);
    assert.ok(confirmedSourceFact(result, 'recordLocator'));
    assert.deepEqual(strong(result), []);
  }
});

test('the host rereads the original loose file and compares the selected member to its accepted hash', async t => {
  const fixture = tableFixture(',', tableRows), { file, bytes, units } = fixture;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'record-context-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resourceHashes = { [file]: digest(bytes) }, sourceRoots = new Map([[file, directory]]);
  const loose = { projectId, units, sourceRoots, resourceHashes };
  await writeFile(path.join(directory, file), bytes);
  const original = await readRecordSourceContexts(loose);
  assert.equal(original.size, 2);
  assert.ok(confirmedSourceFact(original.get(units[0].id), 'origin'));
  const byteSpan = { ...units[0], locator: { file, byteStart: 0, byteEnd: bytes.length } };
  const unresolved = (await readRecordSourceContexts({ ...loose, units: [byteSpan] })).get(byteSpan.id);
  assert.ok(confirmedSourceFact(unresolved, 'origin'));
  assert.equal(confirmedSourceFact(unresolved, 'recordLocator'), undefined);
  const noOrigin = result => {
    assert.equal(result.size, 2);
    assert.equal(confirmedSourceFact(result.get(units[0].id), 'origin'), undefined);
    assert.equal(sourceBoundary({ id: units[0].id, context: { sourceContext: result.get(units[0].id) } }).location.unit, units[0].id);
  };
  await writeFile(path.join(directory, file), Buffer.from('different original bytes'));
  noOrigin(await readRecordSourceContexts(loose));

  const archiveHash = 'a'.repeat(64), container = { file: 'bundle.dat', format: 'zip' };
  const { roleMap } = readerWithMap(fixture, tableRoles, { column: '☀' }, { carrier: container.file, carrierHash: archiveHash });
  const archived = { projectId, units, sourceView: { container, archiveHash }, resourceHashes, roleMaps: [roleMap] };
  await writeFile(path.join(directory, file), bytes);
  noOrigin(await readRecordSourceContexts({ ...archived, sourceRoots }));
  noOrigin(await readRecordSourceContexts({ ...archived, memberBytes: new Map() }));
  noOrigin(await readRecordSourceContexts({ ...archived, memberBytes: new Map([[file, Buffer.from('changed')]]) }));
  const contexts = await readRecordSourceContexts({ ...archived, memberBytes: new Map([[file, bytes]]) });
  const result = contexts.get(units[0].id);
  assert.equal(contexts.size, 2);
  assert.equal(result.origin.engine, 'ZIP');
  assert.equal(result.origin.carrier, container.file);
  assert.equal(result.facts.origin.locator.carrierHash, archiveHash);
  assert.equal(strong(result).length, 4);
});
