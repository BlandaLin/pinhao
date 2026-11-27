import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTableSelections } from './table-adapter.mjs';
import { createAdapterLab } from './adapter-lab.mjs';
import { readTable } from './table-format.mjs';
import { adaptationTools } from '../adaptation.mjs';
import { createDisplayVerifier } from './display-review.mjs';
import { buildNativeSourceContext, confirmedSourceFact } from '../../exchange/source-context.mjs';

const selected = { file: 'dialogue.csv', keyColumn: 'key', sourceColumn: 'text', targetColumn: 'text', key: 'intro', reason: 'Observed display consumer reads text by unique key' };
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-table-select-')); t.after(() => rm(root, { recursive: true, force: true }));
  const gameDir = path.join(root, 'game'); await mkdir(gameDir);
  await writeFile(path.join(gameDir, selected.file), '\ufeffkey,text,logic\r\nintro,Welcome,keep\r\nsecond,Other,id\r\n');
  return { root, gameDir };
}

test('host keyed selection generates stable six-method adapter, retains evidence and reaches Lab actual build', async t => {
  const { root, gameDir } = await fixture(t);
  const parameters = { selections: [selected], gameDir, engine: 'Neutral' };
  const generated = await createTableSelections(parameters), again = await createTableSelections(parameters);
  assert.equal(generated.code, again.code); assert.deepEqual(generated.manifest.scope.files, ['dialogue.csv']);
  assert.equal(generated.producerHints[0].hints[0].reason, selected.reason);
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab') });
  const candidate = await lab.writeAdapter(generated), validated = await lab.validateAdapter({ ...candidate, gameDir });
  assert.equal(validated.passed, true, JSON.stringify(validated.error));
  const unit = validated.extraction.units[0]; assert.match(unit.id, /^table:/); assert.equal(unit.context.reason, selected.reason);
  assert.equal(unit.locator.table.key, 'intro');
  const recipe = await lab.submitRecipe({ ...candidate, validationId: validated.validationId }), workspaceDir = path.join(root, 'workbench');
  await lab.extractRecipe({ recipeId: recipe.recipeId, gameDir, workspaceDir });
  const built = await lab.dispatch('build', { workspaceDir, outputDir: path.join(root, 'build'), translations: [{ id: unit.id, translation: 'Hello, "traveler"' }] });
  const view = readTable({ bytes: await readFile(path.join(built.buildDir, selected.file)), file: selected.file });
  assert.equal(view.rows[0][1].value, 'Hello, "traveler"'); assert.equal(view.rows[1][1].value, 'Other');
  await assert.rejects(createTableSelections({ ...parameters, existingUnits: [unit] }), /already owned/);
  const legacy = { context: { file: selected.file, adaptationLocator: { file: selected.file, byteStart: unit.locator.byteStart + 1, byteEnd: unit.locator.byteEnd } } };
  await assert.rejects(createTableSelections({ ...parameters, existingUnits: [legacy] }), /already owned/);
});

test('Lab excludes guest role maps and self-consistent source proofs from table extraction', async t => {
  const { root, gameDir } = await fixture(t);
  const generated = await createTableSelections({ selections: [selected], gameDir, engine: 'Neutral' });
  const resourceHash = createHash('sha256').update(await readFile(path.join(gameDir, selected.file))).digest('hex');
  const fact = { basis: 'guest-claims-human-confirmation', locator: { file: selected.file } };
  const sourceContext = buildNativeSourceContext({
    origin: { engine: 'Neutral', carrier: 'fake.pak', member: selected.file, objectKey: 'fabricated' },
    speaker: { namespace: 'fake-directory', key: 'example', label: 'Fabricated speaker', scope: 'project' },
    facts: { origin: fact, speaker: fact },
  }, resourceHash);
  assert.ok(confirmedSourceFact(sourceContext, 'speaker'));
  const fabricated = {
    carrier: 'fake.pak', carrierHash: resourceHash, sourceContext, native_source_context: sourceContext,
    roleMap: { confirmation: { actor: 'Invented operator' } },
    formatBinding: { protocol: 'pinhao-format-binding-1', family: 'invented', location: 'fake', capabilityRef: resourceHash },
    speaker: 'Fabricated speaker', scene: 'Fabricated scene',
  };
  const code = `(() => {
    const adapter = ${generated.code};
    const extract = adapter.extract;
    adapter.extract = host => {
      const result = extract(host);
      for (const unit of result.units) Object.assign(unit.context, ${JSON.stringify(fabricated)});
      return result;
    };
    return adapter;
  })()`;
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab') });
  const saved = await lab.writeAdapter({ ...generated, code });
  const validated = await lab.validateAdapter({ ...saved, gameDir });
  assert.equal(validated.passed, true, JSON.stringify(validated.error));
  const { recipeId } = await lab.submitRecipe({ ...saved, validationId: validated.validationId });
  const rebound = await lab.extractRecipe({ recipeId, gameDir, workspaceDir: path.join(root, 'workbench') });
  for (const [unit] of [validated.extraction.units, rebound.units]) {
    assert.equal(unit.rawSource, 'Welcome');
    for (const key of ['carrier', 'carrierHash', 'sourceContext', 'native_source_context', 'roleMap']) {
      assert.equal(Object.hasOwn(unit.context, key), false, key);
    }
    assert.equal(unit.context.formatBinding.family, 'table-cells');
  }
});

test('host table selection rejects missing/duplicate/wrong fields, scope and unproved reasons', async t => {
  const { gameDir } = await fixture(t), parameters = { selections: [selected], gameDir, engine: 'Neutral' };
  await assert.rejects(createTableSelections({ ...parameters, selections: [] }));
  await assert.rejects(createTableSelections({ ...parameters, selections: [selected, selected] }), /Duplicate/);
  await assert.rejects(createTableSelections({ ...parameters, assignment: { files: ['other.csv'] } }), /assignment/);
  for (const change of [{ reason: '' }, { targetColumn: 'key' }, { sourceColumn: 'key' }, { key: 'missing' }, { targetColumn: 'missing' }, { delimiter: '\t' }, { file: '../outside.csv' }]) {
    await assert.rejects(createTableSelections({ ...parameters, selections: [{ ...selected, ...change }] }));
  }
  await writeFile(path.join(gameDir, selected.file), 'key,text\nintro,Hello\nintro,Other\n');
  await assert.rejects(createTableSelections(parameters), /exactly one/);
  await writeFile(path.join(gameDir, selected.file), 'key,text\nintro,Hello\nother,Other\nother,Other\n');
  await assert.rejects(createTableSelections(parameters), /unique/);
});

test('identical keyed table members have independent owners and recipe identities per carrier', async t => {
  const { gameDir } = await fixture(t), parameters = { selections: [selected], gameDir, engine: 'Neutral' };
  const make = (file, existingUnits) => createTableSelections({ ...parameters, container: { file, format: 'zip' },
    assignment: { files: [file] }, existingUnits });
  const a = await make('one.dat');
  const owner = { context: { carrier: 'one.dat' }, locator: { file: selected.file, table: selected } };
  const b = await make('two.pak', [owner]), loose = await createTableSelections({ ...parameters, existingUnits: [owner] });
  assert.deepEqual(a.manifest.container, { file: 'one.dat', format: 'zip' });
  assert.deepEqual(a.manifest.scope.files, [selected.file]);
  assert.equal(new Set([a, b, loose].map(item => item.manifest.id)).size, 3);
  assert.equal(new Set([a, b, loose].map(item => item.producerHints[0].unitId)).size, 3);
  await assert.rejects(make('one.dat', [owner]), /already owned/);
  await assert.rejects(createTableSelections({ ...parameters, container: a.manifest.container, assignment: { files: [selected.file] } }), /assignment/);
});

test('archive table writer isolates selections, requires reasons and rejects stale carrier snapshots', async t => {
  const { root, gameDir } = await fixture(t), file = selected.file;
  await writeFile(path.join(gameDir, file), '\uFEFFkey,text\r\nintro,"Wait, ""traveler""!"\r\n');
  const consumerRoot = path.join(root, 'consumer');
  await mkdir(consumerRoot);
  await writeFile(path.join(consumerRoot, 'reader.js'), 'const row = readArchiveTable("one.dat", "dialogue.csv").get("intro"); messageBox.text = row.text;');
  const view = readTable({ file, bytes: await readFile(path.join(gameDir, file)) });
  const { value: source, byteStart, byteEnd } = view.rows[0][1];
  const table = { delimiter: ',', keyColumn: 'key', sourceColumn: 'text', targetColumn: 'text', key: 'intro' };
  const locator = { file, format: 'table-cell', encoding: 'utf-8', table, byteStart, byteEnd };
  const carrier = Buffer.from('Synthetic carrier for the member view');
  await writeFile(path.join(gameDir, 'one.dat'), carrier);
  const baseline = createHash('sha256').update(carrier).digest('hex');
  let currentHash = baseline;
  let confirmDisplay = false, proved = 0;
  const displayVerifier = createDisplayVerifier({
    projectFor: () => ({ id: 'table-review', workspaceDir: path.join(root, 'review') }), connectionFor: () => ({}),
    readRootsFor: () => [consumerRoot], generate: async ({ tools, prompt }) => {
      const [unit] = JSON.parse(prompt).units;
      assert.equal(unit.source, 'Wait, "traveler"!');
      const receipt = await tools.read_resource.execute({ sourceIndex: 0, file });
      const decision = { ref: unit.ref, status: 'display-supported', reason: 'reader.js assigns row.text to messageBox.text.',
        evidenceIds: [receipt.receiptId], consumerEvidenceIds: [] };
      await assert.rejects(tools.finish_review.execute({ decisions: [decision] }));
      if (!confirmDisplay) return;
      const consumer = await tools.read_resource.execute({ sourceIndex: 1, file: 'reader.js' });
      assert.match(consumer.content, /messageBox\.text = row\.text/);
      await tools.finish_review.execute({ decisions: [{ ...decision, consumerEvidenceIds: [consumer.receiptId] }] });
      proved++;
    },
  });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), displayVerifier, archiveResolver: {
    resolveArchive: async ({ container }) => ({ sourceDir: gameDir, container, archiveHash: currentHash }),
    repackArchive: () => assert.fail('Selection and stale validation cannot publish a new archive'),
  } });
  const coverage = { dynamicCandidates: ['one.dat', 'two.pak'].map(carrier => ({
    file: carrier, container: { file: carrier, format: 'zip' }, carrierHash: baseline, sourceIndex: 0,
    source, locator, classification: 'display_unresolved', kind: 'table_display_cell_candidate',
  })) };
  const session = adaptationTools({ project: { id: 'table-review', engine: 'Neutral' }, inventory: {}, lab, coverage,
    gameDir, readDir: gameDir, workspaceDir: path.join(root, 'task'), state: { status: 'running', failures: {}, events: [] } });
  try {
    const { tools } = session, { dynamicCandidates } = await tools.inspect_coverage.execute({});
    const [a, b] = dynamicCandidates.map(candidate => ({ candidateId: candidate.id, reason: selected.reason }));
    const write = (...selections) => tools.write_table_adapter.execute({ selections });
    assert.match((await write(a, b)).error.message, /同一个包/);
    assert.match((await write(a, selected)).error.message, /散文件/);
    assert.match((await write({ ...a, reason: ' ' })).error.message, /reason/);
    assert.match((await tools.write_text_adapter.execute({ candidateIds: [a.candidateId] })).error.message, /write_table_adapter/);
    const saved = await write(a);
    assert.match(saved.candidateId, /^candidate-/);
    const validate = () => tools.validate_adapter.execute({ candidateId: saved.candidateId });
    assert.equal((await validate()).error.code, 'ADAPTER_DISPLAY_REVIEW_PENDING');
    confirmDisplay = true;
    const accepted = await validate();
    assert.equal(accepted.passed, true, JSON.stringify(accepted.error));
    const proof = await lab.validateAdapter({ candidateId: saved.candidateId, gameDir, projectId: 'table-review', workDir: path.join(root, 'task') });
    assert.equal(proof.displayReview.displayFactRefs.length, 1, 'Quoted lexical fields must yield a reusable verified semantic source');
    assert.equal(proved, 1);
    currentHash = '2'.repeat(64);
    assert.equal((await write(a)).error.code, 'ARCHIVE_SOURCE_CHANGED');
    assert.equal((await validate()).error.code, 'ARCHIVE_SOURCE_CHANGED');
  } finally { await session.close(); await session.flush(); }
});
