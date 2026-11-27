import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { languageContext as promptContext, legacyPromptContext } from './text-context.mjs';
import { buildNativeSourceContext, confirmedSourceFact, sourceBoundary } from '../exchange/source-context.mjs';
import { createReadReceipt, createQueryReceipt, createSemanticContext, createDependencySnapshot, dependencyHash } from './semantic-state.mjs';
import { resolveEvidenceRequests } from './semantic-tools.mjs';
import { createService } from './service.mjs';
import { sha256 } from '../exchange/index.mjs';

test('a character identity with a provenance path is not an engineering position', () => {
  const description = 'A is B sister; address B as elder brother';
  for (const extra of [{}, { index: 0 }, { index: 0, kind: 'custom-entity' }]) {
    const result = promptContext({ evidence: [{ kind: 'character', id: 'A', path: 'characters/a.json', description, ...extra }] });
    assert.equal(result.evidence[0].description, description);
    assert.equal(result.evidence[0].id, 'A');
    assert.equal(result.evidence[0].kind, extra.kind ?? 'character');
  }
});

test('engineering-only evidence is not mandatory language context', () => {
  const context = { speaker: 'keeper', branch: { condition: 'has key' }, references: Array.from({ length: 561 }, (_, index) => ({
    kind: 'consumer', path: 'assets/scripts/fragment', index, scene: `fragment-${index}`, condition: null,
    evidence: { kind: 'consumer-location', path: 'assets/scripts/fragment', index, description: 'Extraction provenance' },
  })) };
  const value = promptContext(context);
  assert.ok(JSON.stringify(value).length < 1000);
  assert.equal(value.speaker, 'keeper');
  assert.deepEqual(value.branch, context.branch);
});

test('mixed semantic evidence retains complete conditions, people and controls', () => {
  const context = { references: [
    { path: 'script', index: 1, scene: 'night', description: 'Only addresses her sister when the key is held.', condition: { left: { field: 'variable', index: 4 }, operator: '==', right: 1 },
      context: { speaker: 'keeper', relationship: 'older sister', pronoun: 'she' } },
    { path: 'script', index: 2, source: 'Do not alter {{control}}.', controls: { '{{control}}': 'hero' } },
  ], reading: { path: 'material', index: 1, kind: 'location', description: 'Extraction explanation' },
  evidence: { description: 'The speaker addresses her sister.', source: 'Sister!' } };
  const before = structuredClone(context), value = promptContext(context, { unitId: 'unit' });
  assert.deepEqual(value.references[0].condition, context.references[0].condition);
  assert.deepEqual(value.references[0].context, context.references[0].context);
  assert.equal(value.references[0].scene, 'night');
  assert.equal(value.references[0].description, context.references[0].description);
  assert.equal(value.references[1].source, context.references[1].source);
  assert.deepEqual(value.references[1].controls, context.references[1].controls);
  assert.deepEqual(value.evidence, context.evidence);
  assert.equal(value.reading, undefined);
  assert.equal(value.evidenceAccess.find(item => item.section === 'references').total, 2);
  assert.deepEqual(value.evidenceAccess[0].query.evidence.unitId, 'unit');
  assert.deepEqual(context, before);
  assert.deepEqual(promptContext(context, { detail: true }), legacyPromptContext(context));
});

test('a path alone does not make a natural-language explanation engineering metadata', () => {
  const value = promptContext({ evidence: { path: 'notes', description: 'She addresses the older sister.' } });
  assert.equal(value.evidence.description, 'She addresses the older sister.');
  assert.equal(value.evidence.path, undefined);
});

test('native speaker keys are language context without changing legacy receipts', () => {
  const context = { speaker_key: 'speaker-7', speaker_name: 'Keeper', protectedControlSyntax: '#name#' };
  assert.deepEqual(promptContext(context), { speaker_key: 'speaker-7', speaker_name: 'Keeper' });
  assert.deepEqual(legacyPromptContext(context), {});
});

test('different locator copies of the same language fact are losslessly shared', () => {
  const context = { evidence: Array.from({ length: 74 }, (_, index) => ({ path: 'script', index,
    source: 'Whole sentence.', context: { speaker: 'keeper' } })) };
  assert.equal(promptContext(context).evidence.length, 1);
  assert.equal(context.evidence.length, 74);
});

const nativeDialogue = (resourceHash = 'a'.repeat(64)) => {
  const facts = Object.fromEntries(['origin', 'blockKey', 'recordKey', 'ordinal', 'speaker', 'branchPath', 'edges']
    .map(field => [field, { basis: 'parsed-dialogue', locator: { line: 22, field } }]));
  facts.addressee = { basis: 'same-screen', locator: { line: 21 }, state: 'hint' };
  return buildNativeSourceContext({ origin: { engine: 'godot', carrier: 'chapters.pck', member: 'dialogue.tres', objectKey: 'lines' },
    blockKey: 'dialogue', recordKey: 'keeper-line', ordinal: 0, facts,
    speaker: { namespace: 'declared-character', key: 'keeper', label: 'Keeper', scope: 'record' },
    addressee: { namespace: 'nearby-control', key: 'visitor', label: 'Visitor', scope: 'record' },
    branchPath: [{ condition: 'has_key', arm: 'true' }], edges: [{ kind: 'jump', fromRecordKey: 'keeper-line', targetRecordKey: 'next-line' }] }, resourceHash);
};

test('native facts project the verified language context, with precise locations available on demand', () => {
  const sourceContext = nativeDialogue(), id = 'one', context = { file: 'dialogue.tres', sourceContext, reading: [{ sourceContext }] };
  const summary = promptContext(context, { unitId: id });
  assert.deepEqual(summary.sourceContext, { version: 1, speaker: { label: 'Keeper', scope: 'record' },
    branchPath: [{ condition: 'has_key', arm: 'true' }], transitionKinds: ['jump'] });
  assert.equal(JSON.stringify(summary).includes('chapters.pck'), false);
  assert.equal(JSON.stringify(summary).includes('next-line'), false);
  assert.equal(JSON.stringify(summary).includes('Visitor'), false);
  const { query } = summary.evidenceAccess[0];
  const page = resolveEvidenceRequests([{ query }], [{ id, source: 'Wait.', context }]);
  assert.deepEqual(page.answers[0].rawEvidence, [{ sourceContext }]);
  assert.deepEqual(promptContext(context, { detail: true }).sourceContext, sourceContext);
});

test('plural formatting projects independently of narrative branches or actors', () => {
  const locator = { path: ['entries', 0] };
  const sourceContext = buildNativeSourceContext({ origin: { engine: 'unity', carrier: 'ui.assets', member: '@', objectKey: '12' },
    formatBranch: { type: 'plural', label: 'plural-1' }, facts: { origin: { basis: 'object', locator },
      formatBranch: { basis: 'smart-string-plural', locator } } }, 'a'.repeat(64));
  const context = { branch: 'plural-1', sourceContext };
  assert.deepEqual(promptContext(context), { sourceContext: { version: 1, formatBranch: { type: 'plural', label: 'plural-1' } } });
  assert.deepEqual(legacyPromptContext(context), { branch: 'plural-1' });
  assert.equal(sourceBoundary({ id: 'one', context }).branchKey, '[]');
});

test('native receipts bind proof changes while previous projections and legacy hashes remain readable', () => {
  const legacy = { id: 'one', source: 'Wait.', sourceHash: 'wait', kind: 'message', context: { file: 'dialogue.tres' } };
  const withSource = sourceContext => ({ ...legacy, context: { ...legacy.context, sourceContext, reading: [{ sourceContext }] } });
  const unit = withSource(nativeDialogue()), changed = withSource(nativeDialogue('b'.repeat(64)));
  const current = createReadReceipt(unit), query = createQueryReceipt([unit, { ...legacy, id: 'two' }]);
  assert.equal(current.projection, 'semantic-context-3');
  assert.equal(query.projection, 'semantic-context-3');
  assert.deepEqual(query.results.map(result => result.projection), ['semantic-context-3', 'semantic-context-2']);
  assert.equal(createSemanticContext([unit, { ...legacy, id: 'two' }]).receiptFresh(JSON.parse(JSON.stringify(query))), true);
  assert.equal(createSemanticContext([changed]).receiptFresh(current), false);
  assert.equal(createSemanticContext([changed, { ...legacy, id: 'two' }]).receiptFresh(query), false);
  const old = createReadReceipt(legacy);
  assert.equal(old.projection, 'semantic-context-2');
  assert.equal(old.hash, '9293daaf333b676947cbf4d64b9cf03b06bad294294a7b52ca45f888fc20151c');
  assert.equal(dependencyHash(createDependencySnapshot({ units: [legacy] })), 'd398299223460cbc6ce3f6383b8b38c63f35ac9311e4674e261be33dc77493b6');
  for (const projection of ['semantic-context-1', 'semantic-context-2']) {
    const oldReceipt = createReadReceipt(legacy, { projection });
    assert.equal(createSemanticContext([unit]).receiptFresh(oldReceipt), true);
    assert.deepEqual(createQueryReceipt([legacy], {}, { projection }), createQueryReceipt([unit], {}, { projection }));
  }
});

test('project preparation admits only matching native manifest facts and persists them across reopen', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-native-context-'));
  const dataDir = path.join(root, 'data'), gameDir = path.join(root, 'game'), file = 'dialogue.tres';
  let service;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  await mkdir(gameDir);
  const resource = '[gd_resource format=3]\n[resource]\n';
  await writeFile(path.join(gameDir, file), resource);
  const resourceHash = sha256(resource), descriptor = nativeDialogue();
  descriptor.origin = { ...descriptor.origin, carrier: file, member: file };
  const rows = ['first', 'unverified', 'mismatch'].map(id => ({ id, kind: 'message', source: 'Wait.', file, tokens: [],
    context: { sourceContext: nativeDialogue(), native_source_context: descriptor } }));
  const native = id => ({ id, file, kind: 'message', source: 'Wait.', controls: {}, contexts: [{ native_source_context: descriptor }] });
  const manifest = { engine: 'Godot', units: { first: native('first'), mismatch: { ...native('mismatch'), source: 'Other.' } },
    files: { [file]: { sha256: resourceHash } } };
  const worker = async (command, { workspaceDir }) => {
    if (command === 'catalog' || command === 'roundtrip') return {};
    if (command === 'probe') return { engine: 'Godot' };
    assert.equal(command, 'extract');
    await mkdir(path.join(workspaceDir, 'technical'), { recursive: true });
    await writeFile(path.join(workspaceDir, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(path.join(workspaceDir, 'technical', 'product-source.json'), JSON.stringify({ sourceFiles: { [file]: resourceHash } }));
    return { engine: 'Godot', units: rows, workspaceDir };
  };
  const open = () => createService({ dataDir, worker, scriptTools: null, deferCatalog: true });
  service = await open();
  const project = await service.createProject({ gameDir });
  assert.equal(project.status, 'ready', project.lastError);
  const list = async () => (await service.listText({ projectId: project.id })).units;
  const units = await list();
  assert.deepEqual(units.map(unit => unit.id), rows.map(row => `u-${sha256(`${project.id}:${row.id}`).slice(0, 24)}`));
  assert.deepEqual(units.map(unit => unit.context.sourceContext?.facts.origin.resourceHash), [resourceHash, undefined, undefined]);
  assert.ok(units.every(unit => !Object.hasOwn(unit.context, 'native_source_context')));
  const sourceContext = units[0].context.sourceContext;
  assert.ok(confirmedSourceFact(sourceContext, 'recordKey'));
  assert.equal(confirmedSourceFact({ ...sourceContext, recordKey: 'forged' }, 'recordKey'), undefined);
  await service.close();
  service = await open();
  assert.deepEqual(await list(), units);
});
