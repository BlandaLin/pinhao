import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { sha256 } from '../exchange/index.mjs';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { prepareImages, applyImageText } from '../images/index.mjs';

const testRoot = path.resolve('local', 'image-flow-tests');
await mkdir(testRoot, { recursive: true });
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
async function eventually(fn) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await wait(); }
  throw new Error('Image flow timed out');
}
async function setup(t, { enabled = true, imageCount = 1, overridePrepare, failApply = false, engine = 'MV', serviceOverrides } = {}) {
  const root = await mkdtemp(path.join(testRoot, 'flow-'));
  const firstGame = path.join(root, 'first');
  await mkdir(path.join(firstGame, 'www', 'img', 'system'), { recursive: true });
  for (let i = 0; i < imageCount; i++) await writeFile(path.join(firstGame, 'www', 'img', 'system', `button${i}.png`), 'neutral-image-original');
  const calls = [], applications = [], nativeStages = [];
  const images = Array.from({ length: imageCount }, (_, i) => ({ file: `img/system/button${i}.png` }));
  const worker = async (command, args) => {
    if (command === 'catalog') return {};
    if (command === 'probe') return { engine, root: 'www' };
    if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); return { workspaceDir: args.workspaceDir, sourceFingerprint: sha256(args.gameDir), units: [{ id: 'Map001:00001', kind: 'dialogue', source: 'Hello', translation: 'Hello', tokens: [], file: 'data/Map001.json', context: { map: 'Map001', event: 1, page: 0, speaker: 'Lin', branch_path: [] } }], images }; }
    if (['roundtrip', 'validate'].includes(command)) { for (const row of args.translations ?? []) assert(!row.id.startsWith('image:')); return {}; }
    if (command === 'build') { for (const row of args.translations) assert(!row.id.startsWith('image:')); await mkdir(args.outputDir, { recursive: true }); return { buildDir: args.outputDir }; }
    if (command === 'assemble') {
      nativeStages.push('assemble');
      await cp(args.gameDir, args.outputDir, { recursive: true });
      for (const file of args.assetOverlayFiles ?? []) {
        const source = await readFile(path.join(args.assetOverlayDir, file.file));
        assert.equal(sha256(source), file.sha256);
        await writeFile(path.join(args.outputDir, 'www', file.file), source);
      }
      return { outputDir: args.outputDir };
    }
    throw new Error(`Unexpected ${command}`);
  };
  const prepare = async (args) => {
    calls.push({ offset: args.offset, gameDir: args.gameDir });
    if (overridePrepare) { const result = await overridePrepare(args); if (result) return result; }
    const i = args.offset;
    const file = `img/system/button${i}.png`, id = `image:button${i}`;
    const region = { left: 1, top: 1, width: 20, height: 20 };
    const source = i === 0 ? 'Start\nGame' : `Button ${i}`;
    return { units: [{ id, kind: 'image_text', source, tokens: [], context: { file, imageSourceHash: sha256('neutral-image-original'), region } }], binding: { format: 'pinhao-images-1', files: [{ relative: file, sourceHash: sha256('neutral-image-original'), regions: [{ id, source, box: region }] }] }, issues: [], nextOffset: i + 1, done: i + 1 >= imageCount };
  };
  const options = { dataDir: path.join(root, 'data'), worker, scriptTools: null, technicalProvider: async () => ({ decision: 'native', summary: 'Native fixture checked', selectedCandidateIds: [] }),
    secrets: { encrypt: (text) => Buffer.from(text).toString('base64'), decrypt: (text) => Buffer.from(text, 'base64').toString() },
    provider: async ({ wire, role }) => ({ records: wire.payload.units.map((unit) => ({ id: unit.id, translation: role === 'translation' ? `译${unit.source}` : unit.currentTranslation, notes: '' })) }),
    imageTools: { prepareImages: prepare, stageImageText: async args => {
      nativeStages.push('images');
      await mkdir(args.outputDir);
      const files = [];
      for (const file of args.binding.files) {
        const text = args.translations.find(row => row.id === file.regions[0].id).translation;
        const target = path.join(args.outputDir, file.relative);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, text);
        files.push({ file: file.relative, sha256: sha256(Buffer.from(text)) });
      }
      return { files, issues: [] };
    }, applyImageText: async (args) => {
      applications.push(args);
      if (failApply) throw new Error('optional redraw failed');
      for (const file of args.binding.files) {
        const record = args.translations.find((row) => row.id === file.regions[0].id);
        await writeFile(path.join(args.outputDir, file.relative), record.translation);
      }
      return { changed: args.binding.files.length, files: args.binding.files, issues: [] };
    } },
    ...serviceOverrides,
  }; let service = await createService(options);
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); });
  const settings = defaultSettings(); settings.connection.model = 'neutral-model'; settings.processImages = enabled; await service.saveSettings(settings);
  return { root, firstGame, get service() { return service; }, restart: async () => { await service.close(); service = await createService(options); }, calls, applications, nativeStages };
}
async function finish(service, projectId) {
  return eventually(async () => { const detail = await service.getProject({ projectId }); if (detail.status === 'paused') throw new Error(detail.lastError); return detail.status === 'completed' && detail; });
}

test('image opt-out runs native flow without calling OCR or redraw', async (t) => {
  const { service, firstGame, calls, applications } = await setup(t, { enabled: false });
  const p = await service.createProject({ gameDir: firstGame }); await service.startProject({ projectId: p.id });
  const done = await finish(service, p.id);
  assert.equal(done.total, 1); assert.equal(calls.length, 0); assert.equal(applications.length, 0);
});

test('archive engines receive image overlays before their native container is assembled', async t => {
  const f = await setup(t, { engine: 'KiriKiri/KAG' });
  const p = await f.service.createProject({ gameDir: f.firstGame });
  await f.service.startProject({ projectId: p.id });
  const done = await finish(f.service, p.id);
  assert.deepEqual(f.nativeStages, ['images', 'assemble']);
  assert.equal(f.applications.length, 0);
  assert.equal(await readFile(path.join(done.builds[0].path, 'www/img/system/button0.png'), 'utf8'), '译Start\nGame');
  assert.equal(await readFile(path.join(f.firstGame, 'www/img/system/button0.png'), 'utf8'), 'neutral-image-original');
});
test('enabled images enter the shared text workflow after start and patch the nested resource root only', async (t) => {
  const { service, firstGame, calls, applications } = await setup(t);
  const p = await service.createProject({ gameDir: firstGame });
  assert.equal(calls.length, 0); assert.equal(p.total, 1);
  await service.startProject({ projectId: p.id }); const done = await finish(service, p.id);
  assert.equal(calls.length, 1); assert.equal(calls[0].gameDir, path.join(firstGame, 'www'));
  assert.equal(done.total, 2); assert.equal(done.done, 2);
  assert.equal(applications[0].outputDir, path.join(done.builds[0].path, 'www'));
  assert(applications[0].translations.every((row) => row.id.startsWith('image:')));
  assert.equal(await readFile(path.join(firstGame, 'www', 'img/system/button0.png'), 'utf8'), 'neutral-image-original');
  assert.equal(await readFile(path.join(done.builds[0].path, 'www', 'img/system/button0.png'), 'utf8'), '译Start\nGame');
});
test('optional OCR failure preserves original pictures and continues the native game', async (t) => {
  const { service, firstGame } = await setup(t, { overridePrepare: async () => { throw new Error('vision input unsupported'); } });
  const p = await service.createProject({ gameDir: firstGame }); await service.startProject({ projectId: p.id }); const done = await finish(service, p.id);
  assert.equal(done.total, 1); assert(done.issues.some((issue) => issue.category === 'image-text' && issue.message.includes('保留原图')));
  assert.equal(await readFile(path.join(done.builds[0].path, 'www', 'img/system/button0.png'), 'utf8'), 'neutral-image-original');
});
test('image cancellation resumes at the next committed file instead of repeating prior OCR', async (t) => {
  let block = true, entered = false;
  const { service, firstGame, calls } = await setup(t, { imageCount: 2, overridePrepare: async ({ offset, signal }) => {
    if (offset !== 1 || !block) return;
    entered = true;
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } });
  const p = await service.createProject({ gameDir: firstGame }); await service.startProject({ projectId: p.id }); await eventually(() => entered);
  await service.pauseProject({ projectId: p.id }); await eventually(async () => (await service.getProject({ projectId: p.id })).tasks.some((task) => task.status === 'paused'));
  assert.equal((await service.listText({ projectId: p.id })).units.filter((unit) => unit.kind === 'image_text').length, 1);
  block = false; await service.startProject({ projectId: p.id }); const done = await finish(service, p.id);
  assert.equal(done.total, 3); assert.equal(calls.filter((call) => call.offset === 0).length, 1); assert.deepEqual(calls.map((call) => call.offset), [0, 1, 1]);
});
test('optional redraw failure records an issue while retaining the assembled originals', async (t) => {
  const { service, firstGame } = await setup(t, { failApply: true });
  const p = await service.createProject({ gameDir: firstGame }); await service.startProject({ projectId: p.id }); const done = await finish(service, p.id);
  assert(done.issues.some((issue) => issue.category === 'image-redraw'));
  assert.equal(await readFile(path.join(done.builds[0].path, 'www', 'img/system/button0.png'), 'utf8'), 'neutral-image-original');
});
test('a paused image task takes the replacement API key while retaining its committed file checkpoint', async (t) => {
  let block = true, entered = false;
  const seen = [];
  const { service, firstGame, calls } = await setup(t, { imageCount: 2, overridePrepare: async ({ offset, connection, signal }) => {
    seen.push([offset, connection.apiKey]);
    if (offset !== 1 || !block) return;
    entered = true;
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } });
  const initial = (await service.snapshot()).settings; initial.connection.apiKey = 'old-image-key'; await service.saveSettings(initial);
  const p = await service.createProject({ gameDir: firstGame }); await service.startProject({ projectId: p.id }); await eventually(() => entered);
  await service.pauseProject({ projectId: p.id }); await eventually(async () => (await service.getProject({ projectId: p.id })).tasks.some((task) => task.status === 'paused'));
  const replacement = (await service.snapshot()).settings; replacement.connection.apiKey = 'new-image-key'; await service.saveSettings(replacement);
  block = false; await service.startProject({ projectId: p.id }); await finish(service, p.id);
  assert.deepEqual(seen, [[0, 'old-image-key'], [1, 'old-image-key'], [1, 'new-image-key']]);
  assert.equal(calls.filter((call) => call.offset === 0).length, 1);
});

test('failed image retry preserves committed files and human records', async t => {
  for (const scenario of ['same-model', 'restart', 'cancel', 'wrong-file', 'duplicate', 'source-change', 'empty-success', 'repeat-failure']) await t.test(scenario, async child => {
    let stage = 'first', entered = false, block = scenario === 'cancel', acceptedId;
    const invocations = [], requests = [];
    const f = await setup(child, { imageCount: 2, overridePrepare: async args => {
      invocations.push({ stage, offset: args.offset, files: args.inventory.map(item => item.file) });
      if (stage !== 'first' && block) {
        entered = true;
        await new Promise((_, reject) => args.signal.addEventListener('abort', () => reject(new Error('neutral cancellation')), { once: true }));
      }
      const result = await prepareImages({ ...args, dedupe: false });
      if (stage !== 'first' && result.units.length && scenario === 'wrong-file') {
        result.binding.files[0].relative = 'img/system/unrequested.png';
        result.units[0].context.file = 'img/system/unrequested.png';
      }
      if (stage !== 'first' && result.units.length && scenario === 'duplicate') {
        result.units[0].id = acceptedId;
        result.binding.files[0].regions[0].id = acceptedId;
      }
      return result;
    } });
    const files = ['img/system/button0.png', 'img/system/button1.png'];
    const originals = [];
    for (const [index, file] of files.entries()) {
      const marker = await sharp({ create: { width: 80, height: 16, channels: 3, background: index ? '#0000ff' : '#111111' } }).png().toBuffer();
      const bytes = await sharp({ create: { width: 128, height: 48, channels: 3, background: '#eeeeee' } })
        .composite([{ input: marker, left: 20, top: 16 }]).png().toBuffer();
      await writeFile(path.join(f.firstGame, 'www', file), bytes); originals.push(bytes);
    }
    child.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      const image = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(part => part.type === 'image_url');
      const pixels = await sharp(Buffer.from(image.image_url.url.split(',')[1], 'base64')).removeAlpha().raw().toBuffer();
      const name = pixels[(24 * 128 + 64) * 3 + 2] > 200 ? 'B' : 'A';
      requests.push({ stage, name, model: body.model });
      const failed = name === 'B' && (stage === 'first' || scenario === 'repeat-failure' && stage === 'retry');
      const regions = name === 'A' && scenario === 'empty-success' ? [] : [{ source: `Start ${name}`, box: { left: 8, top: 8, width: 112, height: 32 } }];
      return new Response(JSON.stringify({ id: 'neutral', object: 'chat.completion', created: 0, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: failed ? 'invalid neutral OCR' : JSON.stringify({ regions }) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { headers: { 'Content-Type': 'application/json' } });
    });
    const settings = (await f.service.snapshot()).settings;
    settings.connection.baseUrl = 'http://127.0.0.1:1/v1'; settings.proofreading = false;
    await f.service.saveSettings(settings);
    const p = await f.service.createProject({ gameDir: f.firstGame });
    await f.service.startProject({ projectId: p.id });
    const first = await finish(f.service, p.id);
    const readState = () => {
      const db = new DatabaseSync(path.join(first.workspaceDir, 'pinhao.sqlite'), { readOnly: true });
      try { return { project: JSON.parse(db.prepare('SELECT body FROM projects WHERE id=?').get(p.id).body),
        units: db.prepare('SELECT body FROM units WHERE project_id=? ORDER BY position').all(p.id).map(row => JSON.parse(row.body)),
        revisions: db.prepare('SELECT unit_id,revision,body FROM revisions WHERE project_id=? ORDER BY unit_id,revision').all(p.id).map(row => ({ id: row.unit_id, revision: row.revision, ...JSON.parse(row.body) })),
        tasks: db.prepare('SELECT body FROM tasks WHERE project_id=?').all(p.id).map(row => JSON.parse(row.body)) }; }
      finally { db.close(); }
    };
    const imageA = readState().units.find(unit => unit.kind === 'image_text');
    if (scenario !== 'empty-success') {
      assert.equal(imageA.context.file, files[0]); acceptedId = imageA.legacyId;
      await f.service.saveText({ projectId: p.id, unitId: imageA.id, translation: '\u4eba\u5de5\u7532', notes: 'neutral-human-note', expectedRevision: imageA.revision, action: 'confirm' });
    }
    const before = readState(), acceptedFile = before.project.imageBinding.files[0];
    assert.equal(acceptedFile.relative, files[0]);
    assert.deepEqual(requests.map(item => item.name), ['A', 'B', 'B']);
    const failedHash = sha256(originals[1]);
    originals[1] = await sharp(originals[1]).png({ compressionLevel: 0 }).toBuffer();
    assert.notEqual(sha256(originals[1]), failedHash);
    await writeFile(path.join(f.firstGame, 'www', files[1]), originals[1]);
    if (scenario === 'source-change') {
      originals[0] = await sharp(originals[0]).png({ compressionLevel: 0 }).toBuffer();
      await writeFile(path.join(f.firstGame, 'www', files[0]), originals[0]);
      assert.notEqual(sha256(originals[0]), acceptedFile.sourceHash);
      // Only the font name table is needed: baseline rejection must precede rendering.
      const font = Buffer.alloc(48); font.writeUInt16BE(1, 4); font.write('name', 12);
      font.writeUInt32BE(28, 20); font.writeUInt32BE(20, 24); font.writeUInt16BE(1, 30); font.writeUInt16BE(18, 32);
      font.writeUInt16BE(3, 34); font.writeUInt16BE(1, 40); font.writeUInt16BE(2, 42); font.writeUInt16BE(88, 46);
      const fontPath = path.join(f.root, 'neutral-name-table.ttf'); await writeFile(fontPath, font);
      const redraw = await applyImageText({ outputDir: path.join(f.firstGame, 'www'), binding: before.project.imageBinding,
        translations: [{ id: acceptedId, translation: '\u4eba\u5de5\u7532' }], fontPath });
      assert.equal(redraw.changed, 0); assert.equal(redraw.issues[0].code, 'IMAGE_BASELINE_CHANGED');
    }
    if (scenario === 'restart') {
      await f.restart(); await wait(); assert.equal(requests.length, 3);
    }
    stage = 'retry';
    await f.service.startProject({ projectId: p.id, mode: 'translation' });
    if (scenario === 'cancel') {
      await eventually(async () => entered || (await f.service.getProject({ projectId: p.id })).status === 'completed');
      assert(entered, 'explicit retry must enter the remaining-image task');
      await f.service.pauseProject({ projectId: p.id });
      await eventually(() => readState().tasks.some(task => task.kind === 'image-ocr' && task.status === 'paused'));
      assert.deepEqual(readState().units, before.units);
      const interrupted = readState().tasks.find(task => task.kind === 'image-ocr' && task.status === 'paused');
      await f.restart(); await wait(); assert.equal(requests.length, 3);
      block = false; await f.service.startProject({ projectId: p.id, mode: 'translation' });
      await finish(f.service, p.id);
      assert.equal(readState().tasks.find(task => task.id === interrupted.id).status, 'succeeded');
    } else await finish(f.service, p.id);
    assert(invocations.some(call => call.stage === 'retry'), 'explicit new round must retry failed B');
    assert(invocations.filter(call => call.stage === 'retry').every(call => !call.files.includes(files[0])));
    if (scenario === 'repeat-failure') {
      const count = requests.length; await new Promise(resolve => setTimeout(resolve, 80)); assert.equal(requests.length, count);
      assert.equal(count, 5); stage = 'again';
      await f.service.startProject({ projectId: p.id, mode: 'translation' }); await finish(f.service, p.id);
    }
    const after = readState(), rejected = ['wrong-file', 'duplicate'].includes(scenario);
    const imageB = after.units.find(unit => unit.context?.file === files[1]);
    assert.deepEqual(after.units.filter(unit => unit.id !== imageB?.id), before.units);
    assert.deepEqual(after.revisions.filter(row => row.id !== imageB?.id), before.revisions);
    assert.deepEqual(after.project.imageBinding.files.find(file => file.relative === files[0]), acceptedFile);
    for (const [index, file] of files.entries()) assert.deepEqual(await readFile(path.join(f.firstGame, 'www', file)), originals[index]);
    if (rejected) {
      assert.equal(imageB, undefined);
      assert.equal(after.project.imageBinding.files.length, 1);
      assert(after.tasks.some(task => task.kind === 'image-ocr' && task.status === 'skipped'));
    } else {
      assert(imageB, 'recovered B must be appended');
      assert.equal(imageB.context.imageSourceHash, sha256(originals[1]));
      assert.equal(after.project.imageBinding.files.find(file => file.relative === files[1]).sourceHash, sha256(originals[1]));
    }
    assert.equal(requests.filter(item => item.name === 'A').length, 1);
    assert(requests.every(item => item.model === settings.connection.model));
  });
});

test('automatic adaptation pause parks queued images before a new round', async t => {
  let decryptions = 0, read, preparedEarly = false;
  const f = await setup(t, { serviceOverrides: {
    secrets: { encrypt: value => value, decrypt: value => { if (++decryptions === 2) throw new Error('Neutral adaptation credential read failed'); return value; } },
    adapterLab: { dispatch: async () => null, describeVerificationCapabilities: async () => ({ fingerprint: 'neutral-capabilities' }) },
    coverageScanner: async () => ({ completeness: 'partial', needsAdaptation: true, unitCount: 1, summary: { unresolvedCandidates: 1 },
      triggers: ['suspected-omission'], resources: [{ file: 'extra.json', kind: 'display-text-candidate', units: 0 }] }),
    onChanged: () => { if (read && !f.calls.length && read().project.imagesPrepared) preparedEarly = true; },
  } });
  await writeFile(path.join(f.firstGame, 'www/extra.json'), '{"text":"Neutral extra"}');
  const settings = (await f.service.snapshot()).settings; settings.concurrency = 1; settings.proofreading = false;
  settings.roles.technical = { useShared: false, connection: { baseUrl: 'http://127.0.0.1:1/v1', model: 'neutral-technical', apiKey: 'neutral-key' } };
  await f.service.saveSettings(settings);
  const p = await f.service.createProject({ gameDir: f.firstGame });
  read = () => {
    const db = new DatabaseSync(path.join(p.workspaceDir, 'pinhao.sqlite'), { readOnly: true });
    try { return { project: JSON.parse(db.prepare('SELECT body FROM projects WHERE id=?').get(p.id).body),
      tasks: db.prepare('SELECT body FROM tasks WHERE project_id=?').all(p.id).map(row => JSON.parse(row.body)) }; }
    finally { db.close(); }
  };
  assert.equal(read().project.prepared, true);
  await f.service.startProject({ projectId: p.id, mode: 'all' });
  await eventually(() => read().project.status === 'paused');
  const old = read().tasks.find(task => task.kind === 'image-ocr');
  assert.equal(decryptions, 2); assert.equal(old.status, 'queued'); assert.equal(old.attempts, 0);
  assert(!read().project.acceptance?.pendingIntegration); assert.equal(f.calls.length, 0);
  await f.service.continueAvailableText({ projectId: p.id, mode: 'translation' }); const done = await finish(f.service, p.id);
  const parked = read().tasks.find(task => task.id === old.id);
  assert.equal(parked.attempts, 0, 'obsolete queued image task must not be claimed by a new round');
  assert.equal(parked.status, 'cancelled'); assert.equal(preparedEarly, false);
  assert.equal(f.calls.length, 1); assert.equal(read().project.imagesPrepared, true);
  assert(!done.issues.some(issue => issue.category === 'image-text' && issue.message.includes('轮次不一致')));
});
