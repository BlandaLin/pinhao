import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyFileStructure } from './file-structure.mjs';

const file = 'dialogue.txt';
const unit = (id, byteStart, byteEnd, rawSource) => ({ id, rawSource, locator: { file, byteStart, byteEnd } });
const before = Buffer.from('<A:B>'), units = [unit('a', 1, 2, 'A'), unit('b', 3, 4, 'B')];
const translations = { a: '船', b: 'BB' };
const verify = (after, located = units) => verifyFileStructure(before, Buffer.from(after), located, translations, { file, kind: 'utf8-span' });

test('variable-width translations shift output spans and preserve every gap and boundary', () => {
  assert.deepEqual([...verify('<船:BB>', [...units].reverse()).spans], [
    ['a', { byteStart: 1, byteEnd: 4 }], ['b', { byteStart: 5, byteEnd: 7 }],
  ]);
  for (const [after, offset] of [['!船:BB>', 0], ['<船!BB>', 4], ['<船:BB', 7], ['<船:BB>!', 8]]) {
    assert.equal(verify(after).firstMismatch.evidence.first.byteOffset, offset);
  }
  assert.equal(before.toString(), '<A:B>');
});

test('single-file verification identifies the first overlapping or out-of-bounds locator', () => {
  for (const [bad, reason] of [[unit('overlap', 1, 2, 'A'), /重叠/], [unit('outside', 3, 6, 'B'), /越界/]]) {
    const first = verify('<船:BB>', [units[0], bad]).firstMismatch.evidence.first;
    assert.equal(first.unitId, bad.id);
    assert.match(first.reason, reason);
  }
});

test('checked UTF-8 rejects invalid source or output encoding and preserves a BOM', () => {
  const contract = { file: 'dialogue.custom', kind: 'checked-utf8' };
  const original = Buffer.from('\uFEFFA'), output = Buffer.from('\uFEFF船');
  const located = [unit('a', 3, 4, 'A')];
  const check = (left, right) => verifyFileStructure(left, right, located, translations, contract);
  assert.deepEqual(check(original, output).spans.get('a'), { byteStart: 3, byteEnd: 6 });
  assert.equal(check(original, Buffer.from('船')).firstMismatch.code, 'FORMAT_NON_TARGET_BYTES_CHANGED');
  for (const field of ['before', 'after']) {
    const invalid = Buffer.from([0xc0, 0x80]);
    const result = field === 'before' ? check(invalid, output) : check(original, invalid);
    assert.equal(result.firstMismatch.code, 'FORMAT_UTF8_INVALID');
    assert.equal(result.firstMismatch.evidence.field, field);
  }
});

test('JSON pointer writeback preserves the original encoding, other fields and input bytes', () => {
  const file = 'scene.json', located = [{ id: 'text', rawSource: 'Open', locator: { file, pointer: '/text' } }];
  const source = '{"text":"Open","count":5}', encode = text => Buffer.from('\uFEFF' + text, 'utf16le');
  const before = encode(source), expected = source.replace('Open', '打开');
  const check = after => verifyFileStructure(before, after, located, { text: '打开' }, { file, kind: 'json-pointer' });
  assert.deepEqual(check(encode(expected)).spans, new Map());
  assert.equal(check(Buffer.from(expected)).firstMismatch.code, 'FORMAT_PRESERVATION_FAILED');
  assert.match(check(encode(expected.replace('5', '6'))).firstMismatch.message, /资源引用/);
  assert.deepEqual(before, encode(source));
});
