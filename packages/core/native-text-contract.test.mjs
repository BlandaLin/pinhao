import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sha256, validateTranslation } from '../exchange/index.mjs';
import { validateNativeText } from '../exchange/native-text.mjs';
import { backfillNativeSyntax, extractedUnit, withControlEvidence } from './service/source-evidence.mjs';

test('native text syntax agrees with the shared writer contracts', async () => {
  const cases = JSON.parse(await readFile(new URL('../exchange/fixtures/native-text-v1.json', import.meta.url)));
  for (const { syntax, source, siteKind, bindings, valid, invalid } of cases) {
    for (const text of valid) assert.equal(validateNativeText(syntax + '-v1', siteKind, source, bindings, text), text);
    for (const text of invalid) assert.ok(Array.isArray(validateNativeText(syntax + '-v1', siteKind, source, bindings, text)), text);
  }
});

test('projection carries manifest version, fragment kind and bindings together', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pinhao-text-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = { id: 'row', file: 'display', kind: 'dialogue', source: 'Count {{CTRL0001}} ',
    tokens: ['{{CTRL0001}}'] };
  const row = { ...raw, syntax: 'unity_display', syntaxVersion: 'unity_display-v1',
    controls: { '{{CTRL0001}}': '{0}' }, contexts: [{ fragment: true, siteKind: 'format-template' }] };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ engine: 'Unity', units: { row } }));
  const [unit] = await withControlEvidence([extractedUnit('project', raw)], dir, null, 'Unity');
  assert.equal(unit.context.syntaxVersion, row.syntaxVersion);
  assert.equal(unit.context.syntax, 'unity_display');
  assert.equal(unit.context.siteKind, 'format-template');
  assert.deepEqual(unit.context.controlBindings, row.controls);
  assert.equal(validateTranslation(unit, '数量 {0} {0}'), '数量 {0} {0} ');
  assert.throws(() => validateTranslation(unit, '数量 {1}'), /格式占位符/);
});

test('legacy lookup leaves missing and mismatched native evidence to the writer', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pinhao-legacy-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = { id: 'row', file: 'story', kind: 'dialogue', source: 'Hi {{CTRL0001}}', tokens: ['{{CTRL0001}}'] };
  const row = { ...raw, syntax: 'renpy', controls: { '{{CTRL0001}}': '[speaker]' } };
  const unit = extractedUnit('project', raw);
  unit.context.controlFingerprint = sha256(row.controls);
  const project = { id: 'project', workbenchDir: dir, engine: "Ren'Py" };
  const store = { transaction: (_, fn) => fn(), units: () => [unit], putUnit: () => assert.fail('Unmatched evidence') };
  await backfillNativeSyntax(project, store);
  for (const mismatch of [{ id: 'other' }, { source: 'new' }, { file: 'other' }, { kind: 'button' },
    { tokens: [] }, { controls: { '{{CTRL0001}}': '[other]' } }]) {
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ engine: project.engine, units: { row: { ...row, ...mismatch } } }));
    await backfillNativeSyntax(project, store);
  }
});
