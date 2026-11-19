import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTextAdapter } from './adaptation/text-adapter.mjs';
import { createAdapterLab } from './adaptation/adapter-lab.mjs';
import { scanCoverage } from './coverage.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-text-scaffold-'));
  const gameDir = path.join(root, 'game'); await mkdir(gameDir);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, gameDir };
}
const quoted = (file, text, literal, source) => {
  const index = text.indexOf(literal);
  return { file, source, classification: 'display_unresolved', target: { start: Array.from(text.slice(0, index)).length, end: Array.from(text.slice(0, index + literal.length)).length, render: 'quoted' } };
};

test('host scaffold validates JSON pointers and multiple changing Unicode quoted spans through the real lab', async t => {
  const { root, gameDir } = await fixture(t);
  const script = '# Unicode prefix: 中文😀\nextends Node\nvar first = "First scene."\nvar second = \'Second scene.\'\nvar resource = "res://keep.png"\n';
  const data = JSON.stringify({ text: 'Same scene.', other: { 'a/b~': 'Same scene.' }, logic: { id: 7 } });
  await writeFile(path.join(gameDir, 'dialogue.gd'), script); await writeFile(path.join(gameDir, 'story.json'), data);
  const candidates = [quoted('dialogue.gd', script, '"First scene."', 'First scene.'), quoted('dialogue.gd', script, "'Second scene.'", 'Second scene.'),
    { file: 'story.json', source: 'Same scene.', path: ['text'] }, { file: 'story.json', source: 'Same scene.', path: ['other', 'a/b~'] }];
  const definition = await createTextAdapter({ gameDir, candidates, engine: 'Neutral text fixture' });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'recipes') });
  const candidate = await lab.writeAdapter(definition);
  const validation = await lab.validateAdapter({ ...candidate, gameDir });
  assert.equal(validation.passed, true, validation.error?.message);
  const recipe = await lab.submitRecipe({ ...candidate, validationId: validation.validationId });
  const extraction = await lab.extractRecipe({ ...recipe, gameDir, workspaceDir: path.join(root, 'work') });
  const translations = extraction.units.map((unit, index) => ({ id: unit.id, translation: `第${index + 1}段更长的中文。` }));
  const built = await lab.dispatch('build', { workspaceDir: extraction.workspaceDir, outputDir: path.join(root, 'built'), translations });
  const actual = await readFile(path.join(built.buildDir, 'dialogue.gd'), 'utf8');
  assert.match(actual, /var first = "第1段更长的中文。"/);
  assert.match(actual, /var second = '第2段更长的中文。'/);
  assert.match(actual, /var resource = "res:\/\/keep.png"/);
  assert.equal(JSON.parse(await readFile(path.join(built.buildDir, 'story.json'), 'utf8')).logic.id, 7);
  assert.equal(await readFile(path.join(gameDir, 'dialogue.gd'), 'utf8'), script);
  assert.equal(await readFile(path.join(gameDir, 'story.json'), 'utf8'), data);
});

test('coverage and the host scaffold preserve each JSON encoding and write only selected display fields', async t => {
  const { root, gameDir } = await fixture(t);
  const original = { text: 'Start the journey 😀', locale: 'en_US', terms: {}, switches: [], variables: [] };
  const translated = '开始旅程🌙';
  const encoders = new Map([
    ['utf8', text => Buffer.from(text)],
    ['utf8-bom', text => Buffer.from('\uFEFF' + text)],
    ['le', text => Buffer.from('\uFEFF' + text, 'utf16le')],
    ['be', text => Buffer.from('\uFEFF' + text, 'utf16le').swap16()],
  ]);
  const files = [];
  for (const [directory, encode] of encoders) {
    const file = directory + '/System.json'; files.push(file);
    await mkdir(path.join(gameDir, directory));
    await writeFile(path.join(gameDir, file), encode(JSON.stringify(original)));
  }
  const le = encoders.get('le')(JSON.stringify(original));
  await writeFile(path.join(gameDir, 'truncated.json'), le.subarray(0, le.length - 1));
  await writeFile(path.join(gameDir, 'unmarked.json'), le.subarray(2));
  await writeFile(path.join(gameDir, 'unrelated.js'), encoders.get('le')('label.text = "Start the journey";'));
  const coverage = await scanCoverage({ rootDir: gameDir, scanCache: false });
  assert.deepEqual(coverage.dynamicCandidates.map(item => item.file).sort(), [...files].sort());
  assert.ok(coverage.dynamicCandidates.every(item => item.locator.pointer === '/text' && item.source === original.text));
  assert.deepEqual(coverage.classifiedCandidates.filter(item => item.classificationEvidence?.rule === 'rpg-system-language-config').map(item => item.file).sort(), [...files].sort());
  await assert.rejects(createTextAdapter({ gameDir, candidates: [{ file: 'be/System.json', source: original.locale, path: ['locale'] }] }), { code: 'PROTECTED_JSON_IDENTITY' });
  await assert.rejects(createTextAdapter({ gameDir, candidates: [{ file: 'truncated.json', source: original.text, path: ['text'] }] }));
  const definition = await createTextAdapter({ gameDir, candidates: coverage.dynamicCandidates });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab') });
  const candidate = await lab.writeAdapter(definition);
  const validation = await lab.validateAdapter({ ...candidate, gameDir });
  assert.equal(validation.passed, true, validation.error?.message);
  const recipe = await lab.submitRecipe({ ...candidate, validationId: validation.validationId });
  const extracted = await lab.extractRecipe({ ...recipe, gameDir, workspaceDir: path.join(root, 'work') });
  assert.deepEqual(extracted.units.map(unit => unit.locator.file).sort(), [...files].sort());
  assert.ok(extracted.units.every(unit => unit.locator.pointer === '/text' && unit.source === original.text));
  const built = await lab.dispatch('build', { workspaceDir: extracted.workspaceDir, outputDir: path.join(root, 'built'),
    translations: extracted.units.map(unit => ({ id: unit.id, translation: translated })) });
  for (const [directory, encode] of encoders) {
    const file = directory + '/System.json';
    assert.deepEqual(await readFile(path.join(built.buildDir, file)), encode(JSON.stringify({ ...original, text: translated })));
    assert.deepEqual(await readFile(path.join(gameDir, file)), encode(JSON.stringify(original)));
  }
});

test('text scaffold rejects stale, duplicate, already owned and out-of-assignment targets', async t => {
  const { gameDir } = await fixture(t);
  await writeFile(path.join(gameDir, 'story.json'), '{"text":"A neutral scene.","id":"keep"}');
  const item = { file: 'story.json', source: 'A neutral scene.', path: ['text'] };
  const base = { gameDir, engine: 'Neutral', candidates: [item] };
  await assert.rejects(createTextAdapter({ ...base, candidates: [{ ...item, source: 'Old text.' }] }), /不一致/);
  await assert.rejects(createTextAdapter({ ...base, candidates: [item, item] }), /重复定位/);
  await assert.rejects(createTextAdapter({ ...base, assignment: { files: ['other.json'] } }), /分工/);
  await assert.rejects(createTextAdapter({ ...base, existingUnits: [{ locator: { file: 'story.json', pointer: '/text' } }] }), /已经/);
  await assert.rejects(createTextAdapter({ ...base, existingUnits: [{ locator: { pointer: '/text', file: 'story.json' } }] }), /已经/);
  await assert.rejects(createTextAdapter({ ...base, candidates: [{ ...item, classification: 'logic_identity' }] }), /逻辑/);
  await assert.rejects(createTextAdapter({ ...base, candidates: [{ ...item, file: '../outside.json' }] }), /路径/);
});

test('host-generated quoted adapter still rejects quote-closing code injection', async t => {
  const { root, gameDir } = await fixture(t);
  const text = 'extends Node\nvar label = "Neutral label."\n';
  await writeFile(path.join(gameDir, 'view.gd'), text);
  const definition = await createTextAdapter({ gameDir, engine: 'Neutral', candidates: [quoted('view.gd', text, '"Neutral label."', 'Neutral label.')] });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'recipes') });
  const candidate = await lab.writeAdapter(definition);
  const validation = await lab.validateAdapter({ ...candidate, gameDir });
  assert.equal(validation.passed, true, validation.error?.message);
  const recipe = await lab.submitRecipe({ ...candidate, validationId: validation.validationId });
  const extraction = await lab.extractRecipe({ ...recipe, gameDir, workspaceDir: path.join(root, 'work') });
  await assert.rejects(lab.dispatch('build', { workspaceDir: extraction.workspaceDir, outputDir: path.join(root, 'built'), translations: [{ id: extraction.units[0].id, translation: 'close"; quit(); #' }] }), /结构|边界/);
  assert.equal(await readFile(path.join(gameDir, 'view.gd'), 'utf8'), text);
});
