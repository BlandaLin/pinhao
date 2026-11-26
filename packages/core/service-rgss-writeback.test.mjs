import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256 } from '../exchange/index.mjs';
import { createService } from './service.mjs';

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
