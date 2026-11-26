import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { resolveGameImport } from '../../apps/desktop/electron/game-import.mjs';
import { sha256 } from '../exchange/index.mjs';
import { applyImageText } from '../images/index.mjs';
import { createService } from './service.mjs';
import { createStore } from './workspace-store.mjs';

async function verifyWriteback(t, engine, extension, encoding) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rgss-'));
  const bundled = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundled).then(() => bundled, () => process.platform === 'win32' ? 'python' : 'python3');
  const gameDir = path.join(root, 'game'), database = `Data/Actors.${extension}`;
  const originalText = '港', finalText = '中文中文中文';
  const controls = String.raw`\V[1]\N[1]\C[2]`;
  const profile = path.join(root, 'profile');
  const open = () => createService({ dataDir: profile, worker: productWorker({ pythonPath,
    workerPath: path.resolve('adapters/python/worker.py'), toolkitPath: path.resolve('kits/workbench-tutorial/toolkit') }) });
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { stdout } = await promisify(execFile)(pythonPath, ['-B', '-c', `
import sys
from pathlib import Path
sys.path[:0] = ['adapters/python', 'kits/workbench-tutorial/toolkit']
from test_worker import ruby_game
from test_rgss_display import encoded_actors
game_dir, engine, database, encoding, source, final = sys.argv[1:]
game = ruby_game(Path(game_dir), engine)
label = encoding.encode('ascii')
(game / database).write_bytes(encoded_actors(source.encode('cp932'), label))
print(encoded_actors(final.encode('cp932'), label).hex())
`, gameDir, engine, database, encoding, originalText + controls, finalText + controls], { windowsHide: true });
  const expectedBytes = Buffer.from(stdout.trim(), 'hex');
  const originalHash = sha256(await readFile(path.join(gameDir, database)));
  service = await open();
  let project = await service.beginProject({ gameDir });
  const projectId = project.id, deadline = Date.now() + 60000;
  while (project.status === 'preparing' && Date.now() < deadline) {
    await delay(25);
    project = await service.getProject({ projectId });
  }
  assert.equal(project.status, 'ready', project.lastError);
  assert.equal(project.engine, engine);
  const { units } = await service.listText({ projectId });
  const actor = units.find(unit => unit.kind === 'database_name' && unit.context.file === database);
  assert.ok(actor);
  const placeholders = '{{CTRL0001}}{{CTRL0002}}{{CTRL0003}}';
  assert.equal(actor.source, originalText + placeholders);
  const final = await service.saveText({ projectId, unitId: actor.id, expectedRevision: actor.revision,
    action: 'confirm', translation: finalText + placeholders });
  await service.close();
  service = await open();
  assert.equal((await service.reconnectProject({ workspaceDir: project.workspaceDir })).id, projectId);
  const restored = (await service.listText({ projectId })).units.find(unit => unit.id === actor.id);
  assert.equal(restored.translation, finalText + placeholders);
  assert.equal(restored.status, 'proofread');
  assert.equal(restored.confirmation.source, 'human');
  assert.equal(restored.revision, final.revision);

  const product = await service.buildProject({ projectId, outputDir: path.join(root, 'localized') });
  const finalDatabase = path.join(product.path, database);
  assert.deepEqual(await readFile(finalDatabase), expectedBytes);
  await service.saveText({ projectId, unitId: actor.id, expectedRevision: restored.revision,
    action: 'confirm', translation: '𠀀' + placeholders });
  const refused = path.join(root, 'refused');
  await assert.rejects(service.buildProject({ projectId, outputDir: refused }), error => {
    assert.ok(error.message.includes(encoding), error.message);
    assert.match(error.message, /U\+20000/);
    return true;
  });
  await assert.rejects(access(refused), { code: 'ENOENT' });
  assert.deepEqual(await readFile(finalDatabase), expectedBytes);
  assert.equal(sha256(await readFile(path.join(gameDir, database))), originalHash);
}

for (const [engine, extension, encoding] of [
  ['XP', 'rxdata', 'CP932'],
  ['VX', 'rvdata', 'Windows-31J'],
  ['VX Ace', 'rvdata2', 'CP932'],
]) {
  test(`reopened ${engine} exports its human final in ${encoding} and rejects an unrepresentable revision`,
    { timeout: 120000 }, t => verifyWriteback(t, engine, extension, encoding));
}

// Independent of the Python archive reader and writer. Keep names in wire order.
function readV3(bytes) {
  assert.deepEqual(bytes.subarray(0, 8), Buffer.from('RGSSAD\0\x03', 'latin1'));
  const tableKey = (Math.imul(bytes.readUInt32LE(8), 9) + 3) >>> 0;
  let cursor = 12;
  const word = () => {
    const value = (bytes.readUInt32LE(cursor) ^ tableKey) >>> 0;
    cursor += 4;
    return value;
  };
  const files = new Map();
  for (let offset = word(); offset; offset = word()) {
    const length = word(), key = word(), nameSize = word();
    const nameBytes = Buffer.from(bytes.subarray(cursor, cursor + nameSize));
    for (let i = 0; i < nameSize; i++) nameBytes[i] ^= tableKey >>> (i % 4 * 8);
    cursor += nameSize;
    assert.ok(offset + length <= bytes.length);
    const data = Buffer.from(bytes.subarray(offset, offset + length));
    let state = key;
    for (let i = 0; i < length; i++) {
      data[i] ^= state >>> (i % 4 * 8);
      if (i % 4 === 3) state = (Math.imul(state, 7) + 3) >>> 0;
    }
    files.set(nameBytes.toString('utf8'), data);
  }
  return files;
}

test('desktop RGSS3A export seals reopened human edits, startup slot and font, and preserves the previous build on failure', { timeout: 120000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ace-'));
  const gameDir = path.join(root, 'game'), archive = 'Story.rgss3a', startup = 'Data/Boot.rvdata2', db = 'Data/Actors.rvdata2';
  const image = 'Graphics/System/Counter.png', imageId = 'image:counter';
  const fontPath = path.join(root, 'ui.ttf'), originalPath = path.join(gameDir, archive);
  const bundled = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundled).then(() => bundled, () => process.platform === 'win32' ? 'python' : 'python3');
  let service, interrupt = false, imageConflict = false, expectedImage;
  const open = () => createService({ dataDir: path.join(root, 'profile'), defaultFontPath: fontPath,
    worker: productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'), toolkitPath: path.resolve('kits/workbench-tutorial/toolkit') }),
    imageTools: { async applyImageText(args) {
      const target = path.join(args.outputDir, image);
      assert.equal(args.translations.find(row => row.id === imageId)?.translation, '2');
      assert.equal(sha256(await readFile(target)), args.binding.files[0].sourceHash);
      await assert.rejects(access(path.join(args.outputDir, archive)), { code: 'ENOENT' });
      // Use a deterministic bitmap for the confirmed counter label. In the conflict
      // case another stage already changed the image; exercise the real baseline check.
      await writeFile(target, expectedImage);
      if (imageConflict) return applyImageText(args);
      return { changed: 1, files: [{ file: image, changed: 1 }], issues: [] };
    } },
    runtimeVerifier: async ({ phase }) => { if (interrupt && phase === 'product') throw new Error('simulated publication interruption'); } });
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { stdout } = await promisify(execFile)(pythonPath, ['-B', '-c', String.raw`
import json, struct, sys, zlib
from pathlib import Path
sys.path[:0] = ['adapters/python', 'kits/workbench-tutorial/toolkit']
from test_worker import ruby_game, ruby_value, font_fixture
from test_rgss_display import encoded_actors, LABELS, WINDOW
from test_rpgmaker import archive_v3
root, archive, startup, db, image = Path(sys.argv[1]), *sys.argv[2:]
game = root / 'game'
source = ruby_game(root / 'source', 'VX Ace')
(game / 'Data').mkdir(parents=True)
controls = br'\V[1]\N[1]\C[2]'
def actors(name):
    return encoded_actors(name.encode('cp932') + controls, b'Windows-31J')
def scripts(label, prefix=b''):
    return b'\x04\x08' + ruby_value([[42, 'Labels', zlib.compress(LABELS.replace('Buy goods', label).encode())],
        [17, 'Draw', zlib.compress(WINDOW.encode())], [91, 'Main', zlib.compress(prefix + b"p 'archive startup'\n")]])
(source / db).write_bytes(actors('港'))
(source / startup).write_bytes(scripts('Buy goods'))
files = [(p.relative_to(source).as_posix(), p.read_bytes()) for p in sorted((source / 'Data').glob('*'), reverse=True)]
files.append((r'Graphics\Pictures\背景.bin', bytes(range(256)) * 259))
def counter(glyph):
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data))
    pixels = b''.join(b'\0' + bytes(0 if x < 8 and glyph[y] & (128 >> x) else 255 for x in range(16)) for y in range(8))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>2I5B', 16, 8, 8, 0, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))
files.append((image, counter([8, 24, 8, 8, 8, 8, 28, 0])))
archive_v3(game / archive, files)
(game / startup).write_bytes(b'shadowed draft')
(game / 'Game.exe').write_bytes(b'neutral launcher')
(game / 'Game.ini').write_bytes(b'[Game]\r\nScripts=Data\\Boot.rvdata2\r\n')
(game / 'readme.txt').write_bytes(b'loose only')
font_fixture(root / 'ui.ttf')
bootstrap = b"eval(File.open('PinHaoLocalization.rb', 'rb') { |file| file.read }, TOPLEVEL_BINDING, 'PinHaoLocalization.rb')\n"
print(json.dumps([actors('中文').hex(), scripts('购物', bootstrap).hex(), counter([28, 34, 2, 4, 8, 16, 62, 0]).hex()]))
`, root, archive, startup, db, image], { windowsHide: true });
  const [actors, scripts, redraw] = JSON.parse(stdout).map(hex => Buffer.from(hex, 'hex'));
  expectedImage = redraw;
  const original = await readFile(originalPath), expected = readV3(original);
  const imageHash = sha256(expected.get(image));
  expected.set(image, redraw);
  expected.set(db, actors);
  expected.set(startup, scripts);
  service = await open();
  let project = await service.beginProject(await resolveGameImport(originalPath));
  const projectId = project.id, deadline = Date.now() + 60000;
  while (project.status === 'preparing' && Date.now() < deadline) {
    await delay(25);
    project = await service.getProject({ projectId });
  }
  assert.equal(project.status, 'ready', project.lastError);
  assert.equal(project.rgssArchiveVersion, 3);
  const { units } = await service.listText({ projectId });
  const edits = [[units.find(u => u.kind === 'database_name' && u.context.file === db), '中文{{CTRL0001}}{{CTRL0002}}{{CTRL0003}}'],
    [units.find(u => u.kind === 'script_display' && u.source === 'Buy goods'), '购物']];
  for (const [unit, translation] of edits) {
    assert.ok(unit);
    await service.saveText({ projectId, unitId: unit.id, action: 'confirm', expectedRevision: unit.revision, translation });
  }
  await service.close();
  // Seed an existing OCR location without a vision request. The image translation
  // still goes through the ordinary human confirmation and service build paths.
  const store = createStore(path.join(root, 'profile'));
  try {
    const box = { left: 0, top: 0, width: 8, height: 8 };
    const binding = { format: 'pinhao-images-1', files: [{ relative: image, format: 'png', sourceHash: imageHash,
      width: 16, height: 8, regions: [{ id: imageId, source: '1', box }] }] };
    store.patchProject(projectId, { imagesPrepared: true, imageBinding: binding });
    store.putUnit(projectId, { id: imageId, legacyId: imageId, kind: 'image_text', source: '1', translation: '1',
      sourceHash: sha256('1'), tokens: [], context: { file: image, region: box }, revision: 0, status: 'pending' },
    store.counts(projectId).total);
  } finally { store.close(); }
  service = await open();
  assert.equal((await service.reconnectProject({ workspaceDir: project.workspaceDir })).id, projectId);
  await service.saveSettings({ ...(await service.snapshot()).settings, processImages: true });
  await service.saveText({ projectId, unitId: imageId, expectedRevision: 0, action: 'confirm', translation: '2' });
  const restored = (await service.listText({ projectId })).units;
  for (const [unit, translation] of edits) {
    const saved = restored.find(u => u.id === unit.id);
    assert.equal(saved.confirmation.source, 'human');
    assert.equal(saved.translation, translation);
  }
  await assert.rejects(service.buildProject({ projectId, rgssArchiveMode: 'original' }), { code: 'RGSS_ARCHIVE_ASSIST_CONFLICT' });
  const loose = await service.buildProject({ projectId, outputDir: path.join(root, 'loose') });
  assert.equal(loose.rgssArchiveMode, 'loose');
  assert.equal(loose.assistance.status, 'installed');
  assert.deepEqual(await readFile(path.join(loose.path, db)), actors);
  await assert.rejects(access(path.join(loose.path, archive)), { code: 'ENOENT' });

  await service.setAssistEnabled({ projectId, enabled: false });
  const product = await service.buildProject({ projectId, outputDir: path.join(root, 'packed') });
  const bytes = await readFile(path.join(product.path, archive));
  assert.equal(product.rgssArchive.sha256, sha256(bytes));
  assert.equal(product.rgssArchive.originalSha256, sha256(original));
  assert.deepEqual(product.rgssArchive.changedMembers.sort(), [db, startup, image].sort());
  assert.deepEqual([...readV3(bytes)], [...expected]);
  for (const file of [db, startup, image, 'Graphics/Pictures/背景.bin']) {
    await assert.rejects(access(path.join(product.path, file)), { code: 'ENOENT' });
  }
  assert.deepEqual(await readFile(path.join(product.path, 'Fonts/PinHaoChinese.ttf')), await readFile(fontPath));
  assert.match(await readFile(path.join(product.path, 'PinHaoLocalization.rb'), 'utf8'), /PinHaoChinese/);
  assert.equal(await readFile(path.join(product.path, 'readme.txt'), 'utf8'), 'loose only');
  assert.equal(product.launchPath, path.join(product.path, 'Game.exe'));
  imageConflict = true;
  const conflicted = path.join(root, 'image-conflict');
  await assert.rejects(service.buildProject({ projectId, outputDir: conflicted }), { code: 'RGSS_ARCHIVE_IMAGE_CONFLICT' });
  await assert.rejects(access(conflicted), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(product.path, archive)), bytes);
  assert.deepEqual(await readFile(originalPath), original);
  imageConflict = false;
  interrupt = true;
  const failed = path.join(root, 'interrupted');
  await assert.rejects(service.buildProject({ projectId, outputDir: failed }), /simulated publication interruption/);
  await assert.rejects(access(failed), { code: 'ENOENT' });
  interrupt = false;
  const foreign = Buffer.from(original);
  foreign[foreign.length - 1] ^= 1;
  await writeFile(originalPath, foreign);
  await assert.rejects(service.buildProject({ projectId }), { code: 'RGSS_ARCHIVE_SOURCE_CHANGED' });
  assert.deepEqual(await readFile(originalPath), foreign);
  assert.deepEqual(await readFile(path.join(product.path, archive)), bytes);
  await writeFile(originalPath, original);
  assert.equal((await service.buildProject({ projectId })).id, product.id);
  assert.equal(await readFile(path.join(gameDir, startup), 'utf8'), 'shadowed draft');
});
