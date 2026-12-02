import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeWorker } from '../../apps/desktop/electron/host.mjs';
import { createService, defaultSettings } from './service.mjs';
import { taskPrompt, parseModelResponse, compactEvidenceHistory, REVIEW_PROTOCOL } from './provider.mjs';
import { packRequestBatches, requestPromptCharacters } from './request-batches.mjs';
import { buildStoryContext, storyMaterialEntrypoints } from '../exchange/story.mjs';
import { createSemanticContext, createQueryReceipt, dependenciesFresh, retainDependencySnapshot } from './semantic-state.mjs';
import { sentTextDependencies } from './service/text-material.mjs';
import { TEXT_WIRE_VERSION } from './text-wire.mjs';

const unit = (index, extra = {}) => ({ id: `u${index}`, kind: 'dialogue', source: `Complete neutral sentence ${index}.`,
  translation: `完整中性译文 ${index}。`, tokens: [], revision: 1, context: { file: `scene-${index}.json`, event: index }, ...extra });

test('packing counts the exact scoped story once and preserves a fitting sixteen-row review', () => {
  const all = Array.from({ length: 20 }, (_, index) => unit(index, { context: { file: `scene-${index}.json`, event: index, actorId: 1 } }));
  const story = buildStoryContext(all), targets = all.slice(0, 16);
  const options = { reviewProtocol: true, story: storyMaterialEntrypoints(story, all.map(row => row.id)) };
  const actual = taskPrompt('proofreading', targets, 'zh-Hans', [], [], options);
  assert.ok(requestPromptCharacters(actual) < 14000);
  assert.deepEqual(packRequestBatches(targets.map(row => [row]), { role: 'proofreading', allUnits: all,
    promptOptions: options, referenceSelector: () => [] }).map(batch => batch.length), [16]);
});

test('packing retains complete repeated text and batch-specific decisions from the actual prompt path', () => {
  const all = Array.from({ length: 16 }, (_, index) => unit(index, { source: 'A complete shared source sentence. '.repeat(55), translation: '', context: {} }));
  const options = batch => ({ story: {}, preparation: { decisions: [{ id: 'shared-label', status: 'active',
    entity: 'label', sense: 'the same label in this declared scope', translation: '共享文字',
    scope: { unitIds: batch.map(row => row.id) }, evidenceIds: batch.map(row => row.id), revision: 1 }] } });
  const budget = requestPromptCharacters(taskPrompt('translation', all, 'zh-Hans', [], [], { ...options(all), maxCharacters: Infinity }));
  const batches = packRequestBatches(all.map(row => [row]), { allUnits: all, promptOptions: options,
    referenceSelector: () => [], maxCharacters: budget });
  assert.deepEqual(batches.map(batch => batch.length), [16]);
  const prompt = taskPrompt('translation', batches[0], 'zh-Hans', [], [], { ...options(batches[0]), maxCharacters: budget });
  assert.equal(requestPromptCharacters(prompt), budget);
  assert.equal(prompt.wire.payload.units.filter(row => row.source === all[0].source).length, 16);
  assert.equal(prompt.prompt.split(all[0].source).length - 1, 16);
  assert.equal(prompt.wire.payload.preparation[0].scope.unitIds.length, 16);
});

test('large scoped decisions are included before buying a batch', () => {
  const all = Array.from({ length: 16 }, (_, index) => unit(index, { source: 'A complete paragraph. '.repeat(20), context: {} }));
  const options = batch => ({ preparation: { decisions: [{ id: 'large-scoped-decision', status: 'active',
    entity: 'N'.repeat(3000), sense: 'Neutral declared distinction', scope: { unitIds: batch.map(row => row.id) }, evidenceIds: [], revision: 1 }] } });
  const batches = packRequestBatches(all.map(row => [row]), { allUnits: all, promptOptions: options,
    referenceSelector: () => [], maxCharacters: 7500 });
  assert.ok(batches.length > 1);
  for (const batch of batches) assert.ok(requestPromptCharacters(taskPrompt('translation', batch, 'zh-Hans', [], [],
    { ...options(batch), maxCharacters: 7500 })) <= 7500);
  assert.deepEqual(batches.flat(), all);
});

test('initial translation packing counts exact references and scoped terminology disagreements together', () => {
  const entries = Array.from({ length: 4 }, (_, index) => unit(index, { source: `Neutral source name ${index}. `.repeat(15),
    translation: '', context: {} }));
  const reference = unit('accepted-name', { source: 'Complete accepted name evidence. '.repeat(80), context: {} });
  const options = { story: {}, evidenceResults: [{ query: { ids: [reference.id] }, total: 1,
    returnedIds: [reference.id], nextOffset: null }], terminologyHints: entries.map(entry => ({ source: entry.source,
      recommendation: '名称', variants: [{ translation: '名称', count: 2 }], unitIds: [entry.id] })) };
  const budget = requestPromptCharacters(taskPrompt('translation', entries, 'zh-Hans', [reference], [],
    { ...options, maxCharacters: Infinity })) - 1;
  const batches = packRequestBatches(entries.map(entry => [entry]), { referenceSelector: () => [reference],
    promptOptions: options, maxCharacters: budget });
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), entries);
  for (const batch of batches) {
    const prompt = taskPrompt('translation', batch, 'zh-Hans', [reference], [], { ...options, maxCharacters: budget });
    assert.ok(requestPromptCharacters(prompt) <= budget);
    assert.deepEqual(prompt.material.referenceIds, [reference.id]);
    assert.deepEqual(prompt.wire.payload.terminologyHints.flatMap(hint => hint.unitIds), batch.map(entry => entry.id));
  }
});

test('newly requested evidence and its linked display survive optional preview trimming', () => {
  const target = unit(0, { context: {} });
  const references = [unit(1, { source: 'Optional preview. '.repeat(500), context: {} }),
    unit(2, { source: 'New complete evidence. '.repeat(30), context: { syncGroup: 'new-page' } }),
    unit(3, { source: 'Linked complete evidence. '.repeat(30), context: { syncGroup: 'new-page' } })];
  const old = Array.from({ length: 4 }, (_, offset) => ({ query: { story: { kind: 'scene', id: 'scene' }, offset, limit: 1 },
    total: 6, returnedIds: [`old-${offset}`], nextOffset: offset + 1, relationships: [{ text: 'Historical relation. '.repeat(100) }] }));
  const current = [{ query: { ids: ['u2'], offset: 0, limit: 1 }, total: 1, returnedIds: ['u2'], nextOffset: null },
    { query: { ids: ['u3'], offset: 0, limit: 1 }, total: 1, returnedIds: ['u3'], nextOffset: null }];
  const prompt = taskPrompt('proofreading', [target], 'zh-Hans', references, [],
    { reviewProtocol: true, evidenceResults: [...old, ...current], maxCharacters: 6500 });
  const payload = prompt.wire.payload;
  assert.deepEqual(payload.referenceOnly.map(row => row.id), ['u2', 'u3']);
  assert.deepEqual(payload.evidenceResults, current);
  assert.deepEqual(payload.evidenceHistory[0].readRanges, [[0, 4]]);
  assert.equal(payload.evidenceHistory[0].readCount, 4);
  assert.equal(payload.evidenceHistory[0].archived, true);
  assert.deepEqual(prompt.material.referenceIds, ['u2', 'u3']);
  assert.equal(payload.referenceOnly.some(row => row.source === references[0].source), false);
  assert.equal(prompt.budget.overLimit, false);
});

test('fitted-out rows still bind separate terminology votes, selected decisions and query evidence', () => {
  const pending = [unit(0)], vote = unit(1, { notes: 'Long optional notes. '.repeat(400) });
  const context = unit(2, { source: 'Long optional context. '.repeat(400) });
  const references = [vote, context], all = [...pending, ...references];
  const decision = { id: 'choice', status: 'active', revision: 1, entity: 'Star', sense: 'name', translation: '星',
    scope: { unitIds: [context.id] }, evidenceIds: [pending[0].id], receipts: [] };
  const preparation = { decisions: [decision] };
  const prompt = taskPrompt('translation', pending, 'zh-Hans', references, [], { maxCharacters: 3500, preparation,
    terminologyCandidates: [{ source: 'Star', unitIds: [pending[0].id], variants: [{ translation: vote.translation, count: 1, evidenceIds: [vote.id] }] }] });
  assert.deepEqual(prompt.material.referenceIds, []);
  const snapshot = sentTextDependencies({ prompt, units: pending, pending, references, receipts: [createQueryReceipt(all, { text: 'New name' })],
    unitById: createSemanticContext(all).unitById, targetLanguage: 'zh-Hans' });
  const restored = retainDependencySnapshot(JSON.parse(JSON.stringify(snapshot)), [pending[0].id]);
  assert.deepEqual(restored.receipts.filter(row => row.purpose === 'reference'), []);
  assert.equal(dependenciesFresh(restored, { units: all, preparation }), true);
  assert.equal(dependenciesFresh(restored, { units: [...pending, { ...vote, translation: '新译名' }, context], preparation }), false);
  assert.equal(dependenciesFresh(restored, { units: all, preparation: { decisions: [{ ...decision, translation: '改名' }] } }), false);
  assert.equal(dependenciesFresh(restored, { units: [...all, unit(3, { source: 'New name' })], preparation }), false);
});

test('long same-scope reading keeps full current pages without growing a list of historic IDs', () => {
  const replies = Array.from({ length: 137 }, (_, page) => ({ query: { story: { kind: 'scene', id: 'complete-scene' }, offset: page * 16, limit: 16 },
    scopeVersion: 'fixed-scope', total: 2192, returnedIds: Array.from({ length: 16 }, (_, index) => `read-${page * 16 + index}`),
    nextOffset: page === 136 ? null : (page + 1) * 16 }));
  const history = compactEvidenceHistory(replies);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].readRanges, [[0, 2192]]);
  assert.equal(history[0].readCount, 2192);
  assert.equal(history[0].cursor, null);
  assert.ok(JSON.stringify(history).length < 300);
  const prompt = taskPrompt('proofreading', [unit(0)], 'zh-Hans', [], [], { reviewProtocol: true,
    evidenceResults: replies, readingNotes: 'Neutral accumulated meaning, speaker relations and evidence IDs.' });
  const payload = prompt.wire.payload;
  assert.deepEqual(payload.evidenceResults, replies.slice(-2));
  assert.deepEqual(payload.evidenceHistory[0].readRanges, [[0, 2160]]);
  assert.equal(prompt.budget.overLimit, false);
  const base = taskPrompt('proofreading', [unit(0)], 'zh-Hans', [], [], {
    reviewProtocol: true, evidenceHistory: history }).wire.payload;
  assert.deepEqual(base.evidenceHistory, history);
  assert.equal(base.evidenceResults, undefined);
});

test('an oversized requested complete unit is retained with an honest budget diagnostic', () => {
  const target = unit(0, { source: 'One complete semantic paragraph. '.repeat(1000) });
  const prompt = taskPrompt('translation', [target], 'zh-Hans');
  assert.equal(prompt.wire.payload.units[0].source, target.source);
  assert.equal(prompt.budget.overLimit, true);
  assert.equal(prompt.budget.characters, requestPromptCharacters(prompt));
});

test('plain text preserves literal quotes while malformed optional information cannot discard completed blocks', () => {
  const raw = '[u1]\n完整译文\n[u2]\n口号中"夺回"的对象\n[u3]\n另一条完整译文\n[完成]\n[附加信息]\n{"terms": [broken';
  const parsed = parseModelResponse(raw, { finishReason: 'stop', responseProtocol: TEXT_WIRE_VERSION });
  assert.deepEqual(parsed.text, [['u1', '完整译文'], ['u2', '口号中"夺回"的对象'], ['u3', '另一条完整译文']]);
  assert.equal(parsed.responseRepair.code, 'INVALID_RESPONSE');
  assert.throws(() => parseModelResponse(raw, { finishReason: 'length', responseProtocol: TEXT_WIRE_VERSION }), { code: 'MODEL_OUTPUT_TRUNCATED' });
  assert.throws(() => parseModelResponse(raw, { finishReason: 'stop', responseProtocol: REVIEW_PROTOCOL }), { code: 'INVALID_RESPONSE' });
  assert.throws(() => parseModelResponse('{"text":[["u1","unfinished', { finishReason: 'stop', responseProtocol: TEXT_WIRE_VERSION }), { code: 'INVALID_RESPONSE' });
});

test('native cross-chapter voice cards cause no unrelated repurchase and only the affected review target is resent', async t => {
  const root = await mkdtemp(path.join(process.env.PINHAO_WO7C_TMP ?? tmpdir(), 'voice-runtime-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'workbench');
  const [oldA, oldB, targetA, targetB] = ['First bell, captain.', 'First bell, watchman.', 'Second bell, captain.', 'Second bell, watchman.'];
  const map = lines => ({ events: [null, { x: 0, y: 0, pages: [{ list: [...lines.flatMap((source, index) => [
    { code: 101, indent: 0, parameters: ['', 0, 0, 2, '\\N[' + (index + 1) + ']'] }, { code: 401, indent: 0, parameters: [source] },
  ]), { code: 0, indent: 0, parameters: [] }] }] }] });
  let service, projectId, guideCard, watchCard;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
  await Promise.all([mkdir(path.join(gameDir, 'data'), { recursive: true }), mkdir(path.join(gameDir, 'js'), { recursive: true })]);
  const originalFiles = { 'js/rmmz_core.js': "var Utils = { RPGMAKER_VERSION: '1.0' };\n", 'js/plugins.js': 'var $plugins = [];\n',
    'Game.exe': 'Synthetic launcher, never executed', 'data/System.json': JSON.stringify({ gameTitle: 'Neutral Bell' }),
    'data/Actors.json': JSON.stringify([null, { id: 1, name: 'Guide' }, { id: 2, name: 'Guide' }]),
    'data/Map001.json': JSON.stringify(map([oldA, oldB])), 'data/Map002.json': JSON.stringify(map([targetA, targetB])) };
  await Promise.all(Object.entries(originalFiles).map(([file, content]) => writeFile(path.join(gameDir, file), content)));
  const makeNativeWorker = () => makeWorker({ pythonPath: process.env.PINHAO_PYTHON ?? 'python', workerPath: path.resolve('adapters/python/worker.py'),
    toolkitPath: path.resolve('kits/workbench-tutorial/toolkit') });
  const translationCalls = [], reviewCalls = [];
  const targetLanguage = 'zh-Hans';
  const receipt = () => service.readVoiceMemory({ projectId, targetLanguage });
  const mutate = async (action, input) => service.changeVoiceMemory({ projectId, targetLanguage,
    expectedRevision: (await receipt()).revision, action, ...input });
  const open = () => createService({ dataDir, worker: makeNativeWorker(), scriptTools: null,
    secrets: { encrypt: value => 'fixture:' + value, decrypt: value => value.slice(8) },
    provider: async ({ role, material, wire }) => {
      const units = wire.payload.units, cards = material.voiceCards?.map(card => card.id) ?? [];
      if (role === 'translation') {
        translationCalls.push({ units: units.map(unit => unit.source), cards });
        if (translationCalls.length === 1) await mutate('revoke', { cardId: watchCard });
        return { records: units.map(unit => ({ id: unit.id, translation: '请等第二声钟。' })) };
      }
      reviewCalls.push({ units: units.map(unit => unit.source), cards });
      const changedDuringReview = reviewCalls.length === 1;
      if (changedDuringReview) await mutate('revoke', { cardId: guideCard });
      const edits = units.map(unit => ({ id: unit.id, translation: unit.source === targetA
        ? (changedDuringReview ? '过期校对。' : '有效校对。') : '南侧校对。' }));
      return { review: { protocol: REVIEW_PROTOCOL, reviewedIds: units.map(unit => unit.id), edits,
        issues: edits.map(({ id }) => ({ unitId: id, kind: 'correction', resolution: 'fixed', message: '合成校对。' })) } };
    } });
  const waitFor = async statuses => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const project = await service.getProject({ projectId });
      if (statuses.includes(project.status)) return project;
      await delay(15);
    }
    assert.fail('Project did not reach ' + statuses.join('/') + ': ' + JSON.stringify(await service.getProject({ projectId })));
  };
  service = await open();
  const settings = defaultSettings(); settings.concurrency = 1; settings.connection.model = 'local-voice-fixture';
  settings.connection.apiKey = 'fixture'; await service.saveSettings(settings);
  ({ id: projectId } = await service.beginProject({ gameDir }));
  const prepared = await waitFor(['ready', 'failed', 'paused']);
  assert.equal(prepared.status, 'ready', prepared.lastError);
  assert.equal((await receipt()).cards.length, 0);
  const { units } = await service.listText({ projectId });
  const idBySource = new Map(units.map(unit => [unit.source, unit.id]));
  assert.ok([oldA, oldB, targetA, targetB].every(source => idBySource.has(source)));
  for (const unit of units.filter(unit => unit.source !== targetA)) await service.saveText({ projectId, unitId: unit.id,
    expectedRevision: unit.revision, translation: unit.source === targetB ? '南侧初译。' : unit.source,
    action: unit.source === targetB ? 'save' : 'confirm' });
  for (const [source, value] of [[oldA, '礼貌'], [oldB, '直接']]) {
    const unitId = idBySource.get(source);
    await mutate('create', { claim: { kind: 'voice', facet: 'register', value, scope: { type: 'project' }, evidence: [{ unitId, start: 0, end: source.length }] } });
    const id = (await receipt()).cards.find(card => card.value === value).id;
    await mutate('lock', { cardId: id });
    if (source === oldA) guideCard = id;
    else watchCard = id;
  }
  await service.close(); service = await open();
  assert.equal((await receipt()).cards.filter(card => card.state === 'locked').length, 2);
  await service.startProject({ projectId, mode: 'translation' });
  const translated = await waitFor(['completed', 'failed', 'paused']);
  assert.equal(translated.status, 'completed', translated.lastError);
  assert.deepEqual(translationCalls, [{ units: [targetA], cards: [guideCard] }]);
  assert.equal((await service.completionReport({ projectId })).textUsage.total.httpAttempts, 1);
  await service.startProject({ projectId, mode: 'proofreading' });
  const reviewed = await waitFor(['completed', 'failed', 'paused']);
  assert.equal(reviewed.status, 'completed', reviewed.lastError);
  assert.deepEqual(reviewCalls, [{ units: [targetA, targetB], cards: [guideCard] }, { units: [targetA], cards: [] }]);
  assert.equal((await service.completionReport({ projectId })).textUsage.total.httpAttempts, 3);
  const final = (await service.listText({ projectId })).units;
  assert.deepEqual(final.filter(unit => [targetA, targetB].includes(unit.source)).map(unit => unit.translation), ['有效校对。', '南侧校对。']);
  for (const [file, content] of Object.entries(originalFiles)) assert.equal(await readFile(path.join(gameDir, file), 'utf8'), content);
});
