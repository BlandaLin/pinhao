import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeWorkerError } from './native-failure.mjs';

test('native text rejection envelope retains only bounded identity and reason', () => {
  const error = nativeWorkerError({ code: 'NATIVE_TEXT_REJECTED', message: 'Rejected submitted text',
    rejectedTranslations: [{ legacyId: 'scene:1', reason: 'Native syntax is not permitted', translation: 'not copied' },
      { legacyId: 'foreign:2', reason: 'Identity remains available for caller validation' },
      { legacyId: '', reason: 'invalid' }, { legacyId: 'x'.repeat(2049), reason: 'invalid' },
      { legacyId: 'scene:3', reason: 'x'.repeat(2000) }], arbitrary: 'not copied' });
  assert.deepEqual(error.rejectedTranslations.slice(0, 2), [
    { legacyId: 'scene:1', reason: 'Native syntax is not permitted' },
    { legacyId: 'foreign:2', reason: 'Identity remains available for caller validation' }]);
  assert.equal(error.rejectedTranslations.length, 3);
  assert.equal(error.rejectedTranslations[2].reason.length, 1024);
  assert.equal(error.arbitrary, undefined);
  assert.equal(error.hostFailure, undefined);
  assert.equal(nativeWorkerError({ code: 'NATIVE_WORKER_ERROR', rejectedTranslations: [{ legacyId: 'a', reason: 'b' }] }).rejectedTranslations, undefined);
  assert.equal(nativeWorkerError({ code: 'NATIVE_TEXT_REJECTED', rejectedTranslations: Array.from({ length: 300 }, () => ({ legacyId: 'a', reason: 'b' })) }).rejectedTranslations.length, 256);
});

test('WOLF carries every affected target and code point across the worker boundary', () => {
  const target = ['events', 0, 'pages', 0, 'list', 0, 'stringArgs', 0];
  const field = { legacyId: 'map.json:00001', file: 'map.json', targets: [target],
    physicalFile: 'Data/MapData/Harbor/Arrival.mps', pointer: '/' + target.join('/'),
    location: '地图事件 0 · 页 0 · 命令 0', context: { command_path: target.slice(0, 6), command_code: 101 },
    resourceSha256: '1'.repeat(64), codecSha256: '2'.repeat(64),
    encoding: 'cp932', reason: '码点不能原样写回', characters: [
      { offset: 1, character: '〜', codePoint: 'U+301C', roundtrip: '～' },
      { offset: 2, character: '𠀀', codePoint: 'U+20000' },
    ] };
  const details = Array.from({ length: 300 }, (_, i) => ({ ...field, legacyId: 'map.json:' + i, translation: 'private full text' }));
  const error = nativeWorkerError({ code: 'WOLF_TEXT_ENCODING', message: '编码校验失败', rejectedTranslations: details });
  assert.equal(error.rejectedTranslations.length, 300);
  assert.deepEqual(error.rejectedTranslations[299], { ...field, legacyId: 'map.json:299' });
  for (const row of [{ ...field, resourceSha256: '' }, { ...field, targets: [] },
    { ...field, characters: [{ offset: 0, character: '𠀀', codePoint: 'U+6C49' }] }]) {
    assert.equal(nativeWorkerError({ code: 'WOLF_TEXT_ENCODING', rejectedTranslations: [field, row] }).rejectedTranslations, undefined);
  }
  assert.equal(nativeWorkerError({ code: 'WOLF_STRUCTURE_CHANGED', rejectedTranslations: [field] }).rejectedTranslations, undefined);
});
