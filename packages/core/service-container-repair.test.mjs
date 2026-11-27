import test from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { createNativeTools } from './native-tools.mjs';
import { readSupplementManifest } from './adaptive-worker.mjs';
import { createRequestReferenceSelector, packRequestBatches } from './request-batches.mjs';
import { groupUnits } from './unit-grouping.mjs';
import { createAdapterLab } from '../technical/adaptation/adapter-lab.mjs';
import { createRecordSourceReader } from '../technical/adaptation/record-context.mjs';
import { readTable, tableAdapterCode } from '../technical/adaptation/table-format.mjs';
import { runAdaptation } from '../technical/adaptation.mjs';
import { planAdaptationJobs, scopeAdaptationCoverage } from '../technical/adaptation-pool.mjs';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256 } from '../exchange/index.mjs';
import { confirmedSourceFact } from '../exchange/source-context.mjs';
import { buildStoryContext } from '../exchange/story.mjs';

const member = 'data/story.json';
const originalCaption = 'A complete hidden caption.';
const secondCaption = 'A second scene in the same chapter.';
const secondTranslation = '同一章节的第二幕。';
const translations = { 'a.pak': '第一份档案的完整译文。', 'b.dat': '第二份档案的不同译文。' };
const nativeTranslation = '保留已有人工校对的原生译文。';

async function selectChapterField(tools, carrier, candidate) {
  const unpacked = await tools.run_tool.execute({ tool: 'native_unpack', args: [carrier, 'zip', '--files', '["screen.mjs"]'] });
  assert.equal(unpacked.error, undefined, JSON.stringify(unpacked.error));
  const consumer = await tools.read_resource.execute({ root: 'work', file: unpacked.memberRoot + '/screen.mjs' });
  const { file, table } = candidate.locator;
  const usage = `render(lookup("${file}", "${table.keyColumn}", "${table.key}").${table.sourceColumn})`;
  assert.ok(consumer.content.includes(usage));
  return tools.write_table_adapter.execute({ selections: [{ candidateId: candidate.id,
    reason: `screen.mjs: ${usage}\nSpeaker: Forged Captain. Scene: Forged Crossing. Branch: Forged Route.` }] });
}

async function fixture(t, unknownEngine, archiveEntries) {
  const carriers = unknownEngine ? ['a.pak'] : ['a.pak', 'b.dat'];
  const base = path.resolve(process.env.PINHAO_SERVICE_TEST_TEMP ?? path.join(os.tmpdir(), 'pinhao-service-container'));
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'repair-'));
  const gameDir = path.join(root, 'game'), dataDir = path.join(root, 'profile');
  const bundledPython = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundledPython).then(() => bundledPython,
    () => process.platform === 'win32' ? 'python' : 'python3');
  const codec = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'),
    toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), dependencyDir: path.resolve('local/dependencies'), timeoutMs: 60000 });
  const codecCalls = [];
  const realCodec = async (command, args, options) => {
    const call = { command, archive: args.archive, outputFile: args.outputFile, originalSha256: args.originalSha256 };
    codecCalls.push(call);
    const result = await codec(command, args, options);
    if (command === 'native_zip_inspect') call.receipt = result.receipt;
    return result;
  };
  const openLab = () => {
    const archiveResolver = createNativeTools({ worker: realCodec });
    return createAdapterLab({ dataDir: path.join(root, 'lab'), archiveResolver, trustedTools: archiveResolver.trustedTools });
  };
  let lab = await openLab();
  await mkdir(path.join(gameDir, 'data'), { recursive: true });
  await mkdir(path.join(gameDir, 'save'));
  await writeFile(path.join(gameDir, 'Game.exe'), 'Neutral marker, not a playable game.');
  await writeFile(path.join(gameDir, 'save', 'private.sav'), 'Neutral save must remain unchanged.');
  const nativeDocument = { logic: { switch: 9 } };
  if (!unknownEngine) nativeDocument.text = 'An existing complete native caption.';
  await writeFile(path.join(gameDir, 'data', 'native.json'), JSON.stringify(nativeDocument));
  const memberDocuments = new Map(), binaryMembers = new Map();
  for (const [index, carrier] of carriers.entries()) {
    const loose = path.join(root, `loose-${index}`);
    await mkdir(path.join(loose, 'data'), { recursive: true });
    const document = { text: originalCaption, untouchedText: `Do not translate this field ${index}.`, logic: { id: index + 10 } };
    if (index === 0) document.dialogue = secondCaption;
    if (unknownEngine) Object.assign(document, { glyph: 'watchkeeper', halo: 'harbor', turn: 'port' });
    const binary = Buffer.from([0, index, 2, 3, 255]);
    memberDocuments.set(carrier, document); binaryMembers.set(carrier, binary);
    for (const [file, bytes] of archiveEntries?.(carrier) ?? [[member, JSON.stringify(document)]]) {
      await mkdir(path.join(loose, path.dirname(file)), { recursive: true });
      await writeFile(path.join(loose, file), bytes);
    }
    await writeFile(path.join(loose, 'untouched.bin'), binary);
    const packed = await realCodec('native_repack', { inputDir: loose, outputFile: path.join(root, carrier), format: 'zip' });
    assert.equal(packed.memberReadback, true, JSON.stringify(packed.error));
    await cp(path.join(root, carrier), path.join(gameDir, carrier));
  }
  await assert.rejects(access(path.join(gameDir, member)), { code: 'ENOENT' }, 'The original has archives, not loose adapter members');
  const originalHashes = new Map(await Promise.all(['Game.exe', 'data/native.json', 'save/private.sav', ...carriers]
    .map(async file => [file, sha256(await readFile(path.join(gameDir, file)))])));
  const roleMap = unknownEngine ? {
    version: 1, carrier: carriers[0], member, carrierHash: originalHashes.get(carriers[0]),
    shapeHash: createRecordSourceReader({ bytes: Buffer.from(JSON.stringify(memberDocuments.get(carriers[0]))), file: member }).shapeHash,
    roles: { speaker: { pointer: '/glyph' }, block: { pointer: '/halo' }, branch: { pointer: '/turn' } },
    confirmation: { kind: 'human', actor: 'fixture-reviewer', source: 'fixture-field-approval' },
  } : undefined;
  const withStore = action => { const store = createStore(dataDir); try { return action(store); } finally { store.close(); } };
  const calls = { sessions: [], accepted: [], translated: [], outcomes: [], nativeBuildTargets: [], nativeBuild: 0, nativeAssemble: 0 };
  let service;
  t.after(async () => {
    await service?.close();
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(base), 'Only this isolated fixture may be removed');
    await rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 });
  });
  const worker = async (command, args, options) => {
    if (['native_zip_inspect', 'native_unpack', 'native_repack'].includes(command)) return realCodec(command, args, options);
    if (command === 'catalog') return { engines: [] };
    if (command === 'assistInfo') return { supported: false, modes: [] };
    if (command === 'probe') return { engine: unknownEngine ? 'unknown' : 'Neutral Native', root: '.',
      capabilities: { extract: !unknownEngine, nativeBuild: !unknownEngine, assist: false } };
    if (command === 'extract') {
      if (unknownEngine) throw Object.assign(new Error('No native extractor for the synthetic game.'), { code: 'ENGINE_ADAPTER_REQUIRED' });
      await mkdir(args.workspaceDir, { recursive: true });
      await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: { 'native:caption': { controls: {} } } }));
      return { workspaceDir: args.workspaceDir, sourceFingerprint: sha256(nativeDocument), units: [{ id: 'native:caption',
        source: nativeDocument.text, kind: 'message', tokens: [], context: { file: 'data/native.json' } }],
      coverage: { resources: [{ file: 'data/native.json', status: 'text_extracted', units: 1 }] } };
    }
    if (['roundtrip', 'validate'].includes(command)) return { valid: true, passed: true };
    if (command === 'build') {
      calls.nativeBuild++;
      calls.nativeBuildTargets.push(args.translations.map(row => row.id));
      assert.ok(args.translations.every(row => row.id === 'native:caption'), 'Supplemental targets never enter the mature native writer');
      const document = { ...nativeDocument, text: args.translations.find(row => row.id === 'native:caption')?.translation ?? nativeDocument.text };
      await mkdir(path.join(args.outputDir, 'data'), { recursive: true });
      await writeFile(path.join(args.outputDir, 'data', 'native.json'), JSON.stringify(document));
      return { buildDir: args.outputDir };
    }
    if (command === 'assemble') {
      calls.nativeAssemble++;
      assert.equal(args.deferSupplementalText, true, 'Service applies checked text after the mature assembler');
      assert.equal(args.adapterOverlayFiles, undefined, 'Custom containers are not native packed-member overlays');
      await cp(args.gameDir, args.outputDir, { recursive: true });
      await cp(args.buildDir, args.outputDir, { recursive: true });
      return { outputDir: args.outputDir, launchPath: path.join(args.outputDir, 'Game.exe') };
    }
    throw new Error(`Unexpected neutral service command ${command}`);
  };
  const openService = () => createService({ dataDir, worker, adapterLab: lab, scriptTools: null, imageTools: null,
    recordRoleMapsFor: roleMap ? ({ projectId }) => [{ ...roleMap, projectId }] : undefined,
    technicalProvider: async () => ({ decision: 'native-standard', summary: 'Neutral native route', selectedCandidateIds: [] }),
    provider: async ({ wire }) => ({ records: wire.payload.units.map(unit => {
      const current = withStore(store => store.unit(project.id, unit.id));
      const carrier = current.context.carrier;
      assert.ok(Object.hasOwn(translations, carrier), 'Existing manual native translation must not be repurchased');
      const translation = current.source === secondCaption ? secondTranslation : translations[carrier];
      calls.translated.push(translation);
      return { id: unit.id, translation, notes: '' };
    }) }),
    adaptationProvider: async args => {
      const outcome = await runAdaptation({ ...args,
      onAcceptedBatch: async record => { calls.accepted.push(record); return args.onAcceptedBatch(record); },
      generate: async ({ tools }) => {
        const owned = args.assignment?.files ?? (unknownEngine ? carriers : undefined);
        assert.equal(owned?.length, 1, 'The normal service assigns each physical carrier to a resource job');
        const carrier = owned[0]; assert.ok(carriers.includes(carrier)); calls.sessions.push(carrier);
        const submitted = new Set();
        while (true) {
          const coverage = await tools.inspect_coverage.execute({ kind: 'display-text-candidate' });
          assert.deepEqual(coverage.records.map(item => item.file), [carrier]);
          const next = coverage.dynamicCandidates.find(candidate => archiveEntries
            ? candidate.kind === 'table_display_cell_candidate' : [originalCaption, secondCaption].includes(candidate.source));
          assert.ok(next && !submitted.has(next.id), `Expected a remaining display field in ${carrier}, got ${JSON.stringify(coverage.dynamicCandidates)}`);
          if (!archiveEntries) assert.deepEqual(coverage.records[0].archiveMembers, [member]);
          const saved = archiveEntries ? await selectChapterField(tools, carrier, next)
            : await tools.write_text_adapter.execute({ candidateIds: [next.id] });
          assert.ok(saved.candidateId, JSON.stringify(saved.error));
          const validated = await tools.validate_adapter.execute({ candidateId: saved.candidateId });
          assert.equal(validated.passed, true, JSON.stringify(validated.error));
          const accepted = await tools.submit_recipe.execute({ candidateId: saved.candidateId, validationId: validated.validationId, metadata: {} });
          assert.equal(accepted.accepted, true, JSON.stringify(accepted));
          submitted.add(next.id);
          if (accepted.taskComplete) break;
        }
        return { finishReason: 'stop' };
      } });
      calls.outcomes.push({ status: outcome.status, reason: outcome.reason, error: outcome.error,
        events: outcome.state?.events?.slice(-5).map(({ tool, ok, error }) => ({ tool, ok, error })) });
      return outcome;
    },
  });
  service = await openService();
  await service.saveSettings({ ...defaultSettings(), concurrency: 1, proofreading: false, processImages: false,
    connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'neutral-container-fixture' } });
  let project = await service.beginProject({ gameDir });
  const deadline = Date.now() + 30000;
  while (project.status === 'preparing' && Date.now() < deadline) {
    await delay(15);
    project = await service.getProject({ projectId: project.id });
  }
  if (unknownEngine) {
    assert.equal(project.status, 'failed'); assert.equal(project.total, 0);
  } else {
    assert.equal(project.status, 'ready'); assert.equal(project.total, 1); assert.equal(project.coverage.needsAdaptation, true);
    const existing = (await service.listText({ projectId: project.id })).units[0];
    await service.saveText({ projectId: project.id, unitId: existing.id, expectedRevision: existing.revision,
      translation: nativeTranslation, notes: 'Preserved independent native edit.', action: 'confirm' });
  }
  const reopen = async () => { await service.close(); lab = await openLab(); service = await openService(); return service; };
  return { service, reopen, project, carriers, gameDir, root, lab, codec: realCodec, codecCalls, calls, originalHashes, memberDocuments, binaryMembers, withStore };
}

async function publish(f) {
  await f.service.startProject({ projectId: f.project.id });
  let completed;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const detail = await f.service.getProject({ projectId: f.project.id });
    assert.ok(!['failed', 'paused'].includes(detail.status), JSON.stringify({ status: detail.status, error: detail.lastError,
      units: detail.total, integrated: detail.publication?.integrated, builds: detail.builds.length, translated: f.calls.translated,
      issues: detail.issues, tasks: f.withStore(store => store.tasks(f.project.id)).map(task => ({ role: task.role, status: task.status, error: task.error })) }));
    if (detail.status === 'completed') { completed = detail; break; }
    await delay(15);
  }
  assert.ok(completed, 'The service did not reach a published build');
  return completed;
}

function checkRecordContext(unit, carrierHash, memberBytes, mapped = false) {
  const { carrier, file, sourceContext } = unit.context;
  assert.equal(sourceContext?.version, 1);
  assert.equal(sourceContext.origin.engine, 'ZIP');
  assert.equal(sourceContext.origin.carrier, carrier);
  assert.equal(sourceContext.origin.member, file);
  assert.ok(sourceContext.origin.objectKey);
  const origin = confirmedSourceFact(sourceContext, 'origin');
  assert.equal(origin?.locator.carrierHash, carrierHash);
  assert.equal(origin?.resourceHash, sha256(memberBytes));
  assert.ok(confirmedSourceFact(sourceContext, 'recordKey'));
  assert.ok(confirmedSourceFact(sourceContext, 'recordLocator'));
  assert.deepEqual(unit.context.reading, [{ sourceContext }]);
  for (const field of mapped ? ['addressee', 'edges'] : ['speaker', 'addressee', 'blockKey', 'branchPath', 'edges']) {
    assert.equal(confirmedSourceFact(sourceContext, field), undefined);
  }
  assert.equal(unit.context.speaker, undefined);
  assert.equal(unit.context.scene, undefined);
  return sourceContext;
}

function checkCarrierIsolation(t, units, carriers, { expectedCharacters = 0 } = {}) {
  const story = buildStoryContext(units);
  const selectReferences = createRequestReferenceSelector(units, { story });
  const groups = groupUnits(units);
  const batches = packRequestBatches(groups, { allUnits: units, referenceSelector: selectReferences,
    maxUnits: Math.max(...groups.map(group => group.length)) });
  assert.equal(story.blocks.length, carriers.length);
  const blockIds = story.blocks.map(block => block.unitIds);
  assert.deepEqual(groups.map(group => group.map(unit => unit.id)), blockIds);
  assert.deepEqual(batches.map(batch => batch.map(unit => unit.id)), blockIds);
  assert.deepEqual(batches.map(batch => [...new Set(batch.map(unit => unit.context.carrier))]).sort(), carriers.map(carrier => [carrier]));
  assert.equal(story.characters.length, expectedCharacters);
  const selections = units.map(unit => selectReferences([[unit]]));
  const crossed = selections.flatMap((references, index) => references
    .filter(reference => reference.context.carrier !== units[index].context.carrier));
  assert.equal(crossed.length, 0);
  if (expectedCharacters) assert.deepEqual(selections.map(rows => rows.length), [1, 1]);
  t.diagnostic(`blocks=${story.blocks.length}, request batches=${batches.length}, cross-carrier references=${crossed.length}`);
}

async function checkPublishedProject(t, { unknownEngine }) {
  const f = await fixture(t, unknownEngine);
  const { carriers } = f;
  const batchCount = carriers.length + 1;
  const completed = await publish(f);
  assert.equal(completed.total, batchCount + (unknownEngine ? 0 : 1), JSON.stringify({ calls: f.calls, issues: completed.issues,
    tasks: f.withStore(store => store.tasks(f.project.id)).map(task => ({ role: task.role, status: task.status, error: task.error })) }));
  assert.equal(completed.publication.integrated, batchCount);
  assert.equal(completed.coverage.needsAdaptation, false);
  assert.equal(completed.coverage.completeness, 'review-required', 'unclassified prose alongside the accepted captions still needs review');
  assert.equal(completed.publication.pendingIntegration, 0); assert.equal(completed.builds.length, 1);
  assert.deepEqual(f.calls.sessions.slice().sort(), carriers);
  assert.equal(f.calls.accepted.length, batchCount);
  assert.deepEqual(f.calls.translated.slice().sort(), [...carriers.map(carrier => translations[carrier]), secondTranslation].sort());
  const units = (await f.service.listText({ projectId: f.project.id, limit: 20 })).units;
  const packedUnits = units.filter(unit => unit.context.file === member);
  assert.equal(packedUnits.length, batchCount);
  for (const unit of packedUnits) {
    const { carrier, adaptationLocator } = unit.context;
    const context = checkRecordContext(unit, f.originalHashes.get(carrier), Buffer.from(JSON.stringify(f.memberDocuments.get(carrier))), unknownEngine);
    assert.equal(context.recordLocator.pointer, adaptationLocator.pointer);
    assert.equal(context.recordLocator.recordPointer, '');
    if (unknownEngine) {
      assert.equal(context.speaker?.label, 'watchkeeper');
      assert.deepEqual(context.branchPath, ['port']);
      for (const field of ['speaker', 'blockKey', 'branchPath']) {
        const proof = confirmedSourceFact(context, field);
        assert.equal(proof?.basis, 'human-role-map-host-readback');
        assert.equal(proof?.locator.projectId, f.project.id);
        assert.equal(proof?.locator.confirmation.source, 'fixture-field-approval');
      }
    }
  }
  checkCarrierIsolation(t, packedUnits, carriers, { expectedCharacters: unknownEngine ? 1 : 0 });
  const storedProject = f.withStore(store => store.one('projects', f.project.id));
  const registry = await readSupplementManifest(storedProject.workbenchDir, storedProject.publication.compositeManifestRef);
  assert.equal(registry.adapters.length, batchCount - (unknownEngine ? 1 : 0));
  const recipeIds = new Set();
  if (unknownEngine) {
    const binding = JSON.parse((await readFile(path.join(storedProject.workbenchDir, 'pinhao-adapter-binding.json'), 'utf8')).trim().split('\n').at(-1));
    assert.equal(binding.sourceView.container.file, carriers[0]);
    assert.equal(registry.adapters[0].sourceView.container.file, carriers[0]);
    recipeIds.add(binding.recipeId);
  }
  for (const item of registry.adapters) {
    assert.deepEqual(item.files, [member]);
    const binding = JSON.parse((await readFile(path.join(item.workspaceDir, 'pinhao-adapter-binding.json'), 'utf8')).trim().split('\n').at(-1));
    recipeIds.add(binding.recipeId);
    assert.equal(item.baselineDir, binding.gameDir);
    if (process.platform === 'win32' && !process.env.PINHAO_SERVICE_TEST_TEMP) {
      assert.ok(path.join(item.baselineDir, member).length > 260, 'Default service acceptance must exercise the real deep member path');
    }
    assert.notEqual(path.resolve(item.baselineDir), path.resolve(item.sourceView.originalGameDir));
    assert.deepEqual(Object.keys(item.carrierHashes), [item.sourceView.container.file]);
  }
  assert.equal(recipeIds.size, batchCount, 'Each separately submitted batch must retain its own recipe');
  const product = completed.builds[0];
  assert.equal(product.checks.find(check => check.name === '资源文字覆盖').status, 'pending');
  assert.equal(product.runtimeVerified, false, 'Archive readback is not gameplay verification');
  assert.equal(product.validationProofs.length, batchCount); assert.ok(product.validationProofs.every(proof => proof.finalProofRef));
  if (unknownEngine) {
    assert.equal(f.calls.nativeBuild, 0); assert.equal(f.calls.nativeAssemble, 0);
    assert.equal(sha256(await readFile(path.join(product.path, 'Game.exe'))), f.originalHashes.get('Game.exe'));
  } else {
    assert.ok(f.calls.nativeBuild > 0); assert.ok(f.calls.nativeAssemble > 0);
    assert.ok(f.calls.nativeBuildTargets.some(ids => ids.includes('native:caption')), 'Final native build must include the preserved native target');
    assert.deepEqual(JSON.parse(await readFile(path.join(product.path, 'data/native.json'), 'utf8')),
      { text: nativeTranslation, logic: { switch: 9 } });
    assert.equal(sha256(await readFile(path.join(product.path, 'save/private.sav'))), f.originalHashes.get('save/private.sav'));
  }
  for (const carrier of carriers) {
    const unit = units.find(unit => unit.context.carrier === carrier && unit.source === originalCaption);
    assert.ok(unit, `The ${carrier} location must become a formal workbench unit`);
    assert.equal(unit.context.carrier, carrier); assert.equal(unit.context.file, member);
    assert.equal(unit.context.carrierHash, f.originalHashes.get(carrier));
    assert.equal(unit.translation, translations[carrier]); assert.equal(unit.status, 'translated');
    const checked = path.join(f.root, `checked-${carrier[0]}`);
    const unpacked = await f.codec('native_unpack', { archive: path.join(product.path, carrier), outputDir: checked, format: 'zip' });
    assert.equal(unpacked.files, 2, JSON.stringify(unpacked.error));
    assert.deepEqual(JSON.parse(await readFile(path.join(checked, member), 'utf8')),
      { ...f.memberDocuments.get(carrier), text: translations[carrier], ...(carrier === carriers[0] ? { dialogue: secondTranslation } : {}) });
    assert.equal(sha256(await readFile(path.join(checked, 'untouched.bin'))), sha256(f.binaryMembers.get(carrier)));
    assert.notEqual(sha256(await readFile(path.join(product.path, carrier))), f.originalHashes.get(carrier));
    assert.ok(f.codecCalls.some(call => call.command === 'native_repack' && call.outputFile?.endsWith(carrier)));
  }
  await assert.rejects(access(path.join(product.path, member)), { code: 'ENOENT' }, 'Members remain packed, not emitted as loose substitutes');
  for (const [file, hash] of f.originalHashes) assert.equal(sha256(await readFile(path.join(f.gameDir, file))), hash, `Original ${file} changed`);
  const reopened = await f.reopen();
  const detail = await reopened.getProject({ projectId: f.project.id });
  assert.equal(detail.id, f.project.id);
  assert.equal(detail.publication.integrated, batchCount);
  const restored = (await reopened.listText({ projectId: detail.id, limit: 20 })).units;
  assert.deepEqual(new Map(restored.map(row => [row.id, row.translation])), new Map(units.map(row => [row.id, row.translation])));
  assert.deepEqual(restored.map(row => row.context.sourceContext), units.map(row => row.context.sourceContext));
  for (const carrier of carriers) {
    const unit = restored.find(row => row.context.carrier === carrier && row.source === originalCaption);
    assert.deepEqual(await reopened.readRecordEvidence({ projectId: detail.id, unitId: unit.id }), f.memberDocuments.get(carrier));
  }
}

test('default service coverage publishes separate batches in one ZIP member and independent translations in a second renamed ZIP',
  { timeout: 90000 }, t => checkPublishedProject(t, { unknownEngine: false }));

test('an unknown game builds a single ZIP with a host-confirmed role map across its first and supplemental writers',
  { timeout: 90000 }, t => checkPublishedProject(t, { unknownEngine: true }));

const chapter = 'data/chapters.csv', epilogue = 'data/epilogue.tsv', duplicate = 'data/alternate.csv';
const caption = 'Wait, "listen" to the bell.', farewell = 'Take the last boat home.';
function chapterEntries(carrier, extraRow = false) {
  const secondRow = extraRow && carrier === 'a.pak';
  const lookups = ['render(lookup("data/chapters.csv", "id", "intro").text)'];
  if (secondRow) lookups.push('render(lookup("data/chapters.csv", "id", "return").text)');
  if (carrier === 'a.pak') lookups.push('render(lookup("data/epilogue.tsv", "key", "outro").dialogue)');
  return [
    ['screen.mjs', `export function showChapter(lookup, render) {\n  ${lookups.join(';\n  ')};\n}\n`],
    [duplicate, 'id,text\nintro,Alternate opening.\nintro,Conflicting opening.\n'],
    [chapter, '\ufeffid,text,bgm\r\nintro,"Wait, ""listen"" to the bell.",SFX_BELL\r\n'
      + (secondRow ? `return,${secondCaption},SFX_WIND\r\n` : '') + 'cue,SFX_ONLY,SFX_END\r\n'],
    ...(carrier === 'a.pak' ? [[epilogue, `key\tdialogue\noutro\t${farewell}\n`]] : []),
    ['docs/LICENSE.csv', 'id,text\npermit,You may distribute this software.\n'],
    ['data/config.csv', 'id,text\nsetting,Restore the default settings.\n'],
    ['data/parameters.tsv', 'key\tvalue\ninternal\tReload the configuration on startup.\n'],
    ['data/codes.csv', 'id,text\nsound,SFX_BELL\nvolume,123\nlookup,ui.dialogue.key\nfile,audio/bell.ogg\n'],
    ['data/invalid.csv', Buffer.concat([Buffer.from('id,text\nintro,Listen to the bell.'), Buffer.from([0xff])])],
  ];
}

test('preparation schedules independent CSV and TSV chapter cells in renamed ZIPs alongside native text', async t => {
  const f = await fixture(t, false, chapterEntries);
  const { project, carriers } = f;
  assert.equal(project.total, 1);
  assert.deepEqual((await f.service.listText({ projectId: project.id })).units.map(row => row.context.file), ['data/native.json']);
  const coverage = f.withStore(store => store.one('projects', project.id).coverage);
  assert.equal(coverage.needsAdaptation, true);
  const discovery = f.codecCalls.filter(call => call.archive && carriers.includes(path.basename(call.archive)));
  assert.deepEqual(discovery.map(call => call.command), carriers.map(() => 'native_zip_inspect'));
  for (const { archive, receipt } of discovery) {
    assert.equal(receipt.archiveHash, f.originalHashes.get(path.basename(archive)));
    assert.equal(receipt.digestBytes, receipt.size * (receipt.mode === 'protected' ? 1 : 2));
  }
  assert.deepEqual(planAdaptationJobs(coverage, { partition: true }).map(job => job.files), carriers.map(file => [file]));
  const ids = new Set();
  for (const carrier of carriers) {
    const scoped = scopeAdaptationCoverage(coverage, [carrier]);
    const members = carrier === 'a.pak' ? [chapter, epilogue] : [chapter];
    assert.equal(scoped.needsAdaptation, true);
    assert.deepEqual(scoped.resources[0].archiveMembers.toSorted(), members);
    assert.deepEqual(scoped.dynamicCandidates.map(item => item.locator.file).toSorted(), members);
    for (const candidate of scoped.dynamicCandidates) {
      const { locator } = candidate, csv = locator.file === chapter;
      assert.equal(candidate.file, carrier);
      assert.deepEqual(candidate.container, { file: carrier, format: 'zip' });
      assert.equal(candidate.carrierHash, f.originalHashes.get(carrier));
      assert.equal(candidate.source, csv ? caption : farewell);
      assert.equal(locator.format, 'table-cell');
      assert.deepEqual(locator.table, { delimiter: csv ? ',' : '\t', keyColumn: csv ? 'id' : 'key',
        sourceColumn: csv ? 'text' : 'dialogue', targetColumn: csv ? 'text' : 'dialogue', key: csv ? 'intro' : 'outro' });
      const bytes = Buffer.from(chapterEntries(carrier).find(([file]) => file === locator.file)[1]);
      assert.equal(bytes.subarray(locator.byteStart, locator.byteEnd).toString(), csv ? '"Wait, ""listen"" to the bell."' : farewell);
      ids.add(candidate.id);
    }
    assert.equal(sha256(await readFile(path.join(f.gameDir, carrier))), f.originalHashes.get(carrier));
  }
  assert.equal(ids.size, 3, 'Identical CSV bytes in two physical ZIPs must have different candidate identities');
});

test('verified ZIP table cells preserve a manual final on reopen and rebuild both archives in the exported copy', { timeout: 120000 }, async t => {
  const entries = carrier => chapterEntries(carrier, true);
  const f = await fixture(t, false, entries);
  const { project, carriers } = f;
  const completed = await publish(f);
  assert.equal(completed.publication.integrated, 4, JSON.stringify(f.calls.outcomes));
  assert.equal(completed.coverage.needsAdaptation, false);
  assert.equal(f.calls.accepted.length, 4, 'Two CSV rows in the same physical member were validated in separate batches');
  const { units } = await f.service.listText({ projectId: project.id, limit: 10 });
  const target = units.find(unit => unit.context.carrier === carriers[0] && unit.source === caption);
  const other = units.find(unit => unit.context.carrier === carriers[1] && unit.source === caption);
  assert.ok(target && other); assert.notEqual(target.id, other.id);
  for (const unit of units.filter(unit => unit.context.carrier)) {
    const { carrier, file, adaptationLocator } = unit.context;
    const memberBytes = Buffer.from(entries(carrier).find(([name]) => name === file)[1]);
    const context = checkRecordContext(unit, f.originalHashes.get(carrier), memberBytes);
    const position = context.recordLocator;
    assert.equal(position.key, adaptationLocator.table.key);
    assert.equal(position.column, 1);
    assert.equal(position.ordinal, position.key === 'return' ? 1 : 0);
    assert.equal(position.byteStart, adaptationLocator.byteStart);
    assert.equal(position.byteEnd, adaptationLocator.byteEnd);
  }
  checkCarrierIsolation(t, [target, other], carriers);
  const final = '请先停下来,仔细听一听远岸的钟声,"第二声响过后"才可以上船。';
  const confirmed = await f.service.saveText({ projectId: project.id, unitId: target.id,
    translation: final, expectedRevision: target.revision, action: 'confirm' });
  const reopened = await f.reopen();
  assert.equal((await reopened.reconnectProject({ workspaceDir: project.workspaceDir })).id, project.id);
  const { units: restored } = await reopened.listText({ projectId: project.id, limit: 10 });
  const saved = restored.find(unit => unit.id === target.id);
  assert.equal(saved.translation, final); assert.equal(saved.status, 'proofread');
  assert.equal(saved.revision, confirmed.revision); assert.equal(saved.confirmation.source, 'human');
  assert.equal(restored.find(unit => unit.id === other.id).translation, translations[carriers[1]]);
  assert.deepEqual(restored.map(row => row.context.sourceContext), units.map(row => row.context.sourceContext));
  const evidence = await reopened.readRecordEvidence({ projectId: project.id, unitId: saved.id });
  assert.deepEqual(evidence.map(cell => [cell.header, cell.value]), [['id', 'intro'], ['text', caption], ['bgm', 'SFX_BELL']]);
  const product = await reopened.buildProject({ projectId: project.id, outputDir: path.join(f.root, 'final-game') });
  assert.equal(product.validationProofs.length, 4);
  assert.ok(product.validationProofs.every(proof => proof.finalProofRef));
  for (const carrier of carriers) {
    assert.ok(f.codecCalls.some(call => call.command === 'native_repack' && path.basename(call.outputFile) === carrier
      && call.originalSha256 === f.originalHashes.get(carrier)));
  }
  for (const carrier of carriers) {
    const unpackDir = path.join(f.root, 'readback-' + carrier);
    const result = await f.codec('native_unpack', { archive: path.join(product.path, carrier), outputDir: unpackDir, format: 'zip' });
    assert.equal(result.files, entries(carrier).length + 1, JSON.stringify(result.error));
    const first = carrier === carriers[0], views = new Map();
    for (const [file, original] of entries(carrier)) {
      const bytes = await readFile(path.join(unpackDir, file));
      let expected = original;
      if (file === chapter) {
        const intro = first ? '请先停下来,仔细听一听远岸的钟声,""第二声响过后""才可以上船。' : translations[carrier];
        expected = `\ufeffid,text,bgm\r\nintro,"${intro}",SFX_BELL\r\n`
          + (first ? `return,"${secondTranslation}",SFX_WIND\r\n` : '') + 'cue,SFX_ONLY,SFX_END\r\n';
      } else if (file === epilogue) expected = `key\tdialogue\noutro\t"${translations[carrier]}"\n`;
      assert.deepEqual(bytes, Buffer.from(expected), carrier + '/' + file);
      if ([chapter, epilogue].includes(file)) views.set(file, readTable({ file, bytes }));
    }
    assert.deepEqual(await readFile(path.join(unpackDir, 'untouched.bin')), f.binaryMembers.get(carrier));
    const shown = [];
    const { showChapter } = await import(pathToFileURL(path.join(unpackDir, 'screen.mjs')).href);
    showChapter((file, keyColumn, key) => {
      const { header, rows } = views.get(file);
      const row = rows.find(cells => cells[header.indexOf(keyColumn)].value === key);
      return Object.fromEntries(header.map((name, index) => [name, row[index].value]));
    }, text => shown.push(text));
    assert.deepEqual(shown, first ? [final, secondTranslation, translations[carrier]] : [translations[carrier]]);
    assert.notEqual(sha256(await readFile(path.join(product.path, carrier))), f.originalHashes.get(carrier));
  }
  await assert.rejects(access(path.join(product.path, chapter)), { code: 'ENOENT' });
  for (const [file, hash] of f.originalHashes) assert.equal(sha256(await readFile(path.join(f.gameDir, file))), hash);
});

test('table recipe validation rejects a duplicate key inside the actual ZIP member before repacking', async t => {
  const f = await fixture(t, false, chapterEntries), carrier = f.carriers[0];
  const table = { delimiter: ',', keyColumn: 'id', sourceColumn: 'text', targetColumn: 'text', key: 'intro' };
  const candidate = await f.lab.writeAdapter({ manifest: { schemaVersion: 1, id: 'duplicate-archive-table',
    version: '1.0.0', engine: 'Neutral', scope: { files: [duplicate] }, container: { file: carrier, format: 'zip' },
    license: 'GPL-3.0-or-later', sources: [] }, code: tableAdapterCode([{ id: 'intro', file: duplicate, table }]) });
  const repacks = f.codecCalls.filter(call => call.command === 'native_repack').length;
  const result = await f.lab.validateAdapter({ ...candidate, gameDir: f.gameDir });
  assert.equal(result.passed, false); assert.match(result.error.message, /duplicat|unique/i);
  assert.equal(f.codecCalls.filter(call => call.command === 'native_repack').length, repacks);
  assert.equal(sha256(await readFile(path.join(f.gameDir, carrier))), f.originalHashes.get(carrier));
});
