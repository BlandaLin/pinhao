import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { sha256 } from '../exchange/index.mjs';
import { createService } from './service.mjs';
import { createStore } from './workspace-store.mjs';

const bundled = path.resolve('local/runtime/python/python.exe');
const python = process.env.PINHAO_PYTHON ?? await access(bundled).then(() => bundled, () => process.platform === 'win32' ? 'python' : 'python3');
const available = await access(process.env.PINHAO_WOLFTL ?? 'local/dependencies/wolftl/WolfTL.exe').then(() => true, () => false);

test('WOLF desktop export maps encoding losses to human finals, reopens decisions and verifies physical fields',
  { timeout: 120000, skip: !available && 'fixed WolfTL codec is not configured' }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wolf-'));
    const gameDir = path.join(root, 'game');
    const map = 'Data/MapData/Harbor/Arrival.mps', other = 'Data/MapData/Tower/Arrival.mps';
    const db = 'Data/BasicData/Items.dat', schema = 'Data/BasicData/Items.project', media = 'Data/tide.bin';
    const { stdout } = await promisify(execFile)(python, ['-B', '-c', `
import json, sys
from pathlib import Path
sys.path.insert(0, 'adapters/python')
from test_wolf_maps import make_game, sample_map, sample_database
game, harbor, db, schema, media = Path(sys.argv[1]), *sys.argv[2:]
make_game(game)
(game / harbor).write_bytes(sample_map('出港@12?', 'cp932'))
dat, project = sample_database('地図', 'cp932')
(game / db).write_bytes(dat)
(game / schema).write_bytes(project)
(game / media).write_bytes(bytes(range(256)))
print(json.dumps([sample_map('東京@12?', 'cp932').hex(), sample_map('汉字?').hex()]))
`, gameDir, map, db, schema, media], { windowsHide: true });
    const [expectedMap, expectedUnicode] = JSON.parse(stdout).map(hex => Buffer.from(hex, 'hex'));
    const tracked = [map, other, db, schema, media, 'Data/BasicData/Game.dat', 'Data/BasicData/CommonEvent.dat'];
    const original = new Map(await Promise.all(tracked.map(async file => [file, await readFile(path.join(gameDir, file))])));
    const open = () => createService({ dataDir: path.join(root, 'profile'), worker: productWorker({
      workerPath: path.resolve('adapters/python/worker.py'), toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), pythonPath: python,
    }) });
    let service = await open();
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    let project = await service.beginProject({ gameDir });
    const projectId = project.id;
    const deadline = Date.now() + 60000;
    while (project.status === 'preparing' && Date.now() < deadline) {
      await delay(30);
      project = await service.getProject({ projectId });
    }
    assert.equal(project.status, 'ready', project.lastError);
    assert.equal(project.engine, 'WOLF');
    const units = (await service.listText({ projectId })).units;
    const unit = source => { const found = units.find(row => row.source === source); assert.ok(found, source); return found; };
    const save = (row, translation, checkWolfEncoding = false) => service.saveText({ projectId,
      unitId: row.id, expectedRevision: row.revision, action: 'confirm', translation, checkWolfEncoding });
    const build = name => service.buildProject({ projectId, outputDir: path.join(root, name) });
    const readUnit = async id => {
      const { units: current } = await service.listText({ projectId, unitId: id });
      assert.deepEqual(current.map(row => row.id), [id]);
      return current[0];
    };
    const previous = await build('previous');
    const harbor = await save(unit('出港{{CTRL0001}}?'), '汉?{{CTRL0001}}');
    const item = await save(unit('地図'), '〜𠀀?');
    const unicode = await save(unit('The lamp is lit.'), '汉字?');
    await assert.rejects(build('blocked'), { code: 'WOLF_TEXT_ENCODING' });
    await assert.rejects(access(path.join(root, 'blocked')), { code: 'ENOENT' });
    assert.deepEqual(await readFile(path.join(previous.path, map)), original.get(map));
    project = await service.getProject({ projectId });
    const issues = project.issues.filter(row => row.category === 'wolf-encoding' && !row.resolvedAt);
    assert.equal(issues.length, 2);
    for (const [edited, file, pointer, chars] of [
      [harbor, map, '/events/0/pages/0/list/0/stringArgs/0', [[0, '汉', 'U+6C49']]],
      [item, db, '/types/0/data/0/data/0/value', [[0, '〜', 'U+301C'], [1, '𠀀', 'U+20000']]],
    ]) {
      const issue = issues.find(issue => issue.unitId === edited.id);
      assert.equal(issue.revision, edited.revision);
      assert.equal(issue.wolfEncoding.physicalFile, file);
      assert.equal(issue.wolfEncoding.legacyId, edited.legacyId);
      assert.equal(issue.wolfEncoding.pointer, pointer);
      assert.deepEqual(issue.wolfEncoding.characters.map(ch => [ch.offset, ch.character, ch.codePoint]), chars);
      assert.equal((await readUnit(edited.id)).confirmation.source, 'human');
    }
    const profileDir = path.join(root, 'profile');
    const inspection = createStore(profileDir);
    let workbenchDir;
    try {
      const record = inspection.one('projects', projectId);
      workbenchDir = record.workbenchDir;
      assert.notEqual(record.adaptationRequest?.kind, 'build-repair');
    } finally { inspection.close(); }
    await assert.rejects(save(harbor, '𠀀{{CTRL0001}}?', true), { code: 'WOLF_REPLACEMENT_REJECTED' });
    const unchanged = await readUnit(harbor.id);
    assert.equal(unchanged.revision, harbor.revision);
    assert.equal(unchanged.translation, harbor.translation);
    assert.deepEqual(unchanged.confirmation, harbor.confirmation);
    const corrected = await save(harbor, '東京{{CTRL0001}}?', true);
    const decide = revision => service.setWolfExportDecision({ projectId, unitId: item.id, expectedRevision: revision, useSource: true });
    await assert.rejects(decide(item.revision - 1));
    const accepted = await decide(item.revision);
    assert.equal(accepted.wolfExportDecision.sourceHash, item.sourceHash);
    assert.equal(accepted.wolfExportDecision.revision, item.revision);
    await service.close();
    // Exercise the pre-registry workspace format. Only frozen evidence may be
    // reconstructed on reopen, including the paired database used by the decision.
    const source = path.join(workbenchDir, 'technical', 'product-source.json');
    const metadata = JSON.parse(await readFile(source, 'utf8'));
    const registry = metadata.wolfResources;
    delete metadata.wolfResources;
    await writeFile(source, JSON.stringify(metadata));
    const legacy = createStore(profileDir);
    try {
      const record = legacy.one('projects', projectId);
      delete record.wolfNative;
      legacy.put('projects', record);
    } finally { legacy.close(); }
    service = await open();
    assert.equal((await service.reconnectProject({ workspaceDir: project.workspaceDir })).id, projectId);
    assert.deepEqual(JSON.parse(await readFile(source, 'utf8')).wolfResources, registry);
    for (const final of [corrected, item, unicode]) {
      const restored = await readUnit(final.id);
      assert.equal(restored.translation, final.translation);
      assert.equal(restored.revision, final.revision);
      assert.equal(restored.confirmation.source, 'human');
    }
    assert.deepEqual((await readUnit(item.id)).wolfExportDecision, accepted.wolfExportDecision);
    const product = await build('accepted');
    const expected = new Map(original).set(map, expectedMap).set(other, expectedUnicode);
    for (const [file, bytes] of expected) assert.deepEqual(await readFile(path.join(product.path, file)), bytes, file);
    assert.deepEqual(product.wolfExportDecisions.map(row => [row.unitId, row.revision, row.sourceHash]), [[item.id, item.revision, item.sourceHash]]);
    await assert.rejects(build('previous'), { code: 'OUTPUT_EXISTS' });
    for (const [file, bytes] of original) assert.deepEqual(await readFile(path.join(previous.path, file)), bytes, file);
    const revised = await save(item, '汉𠀀?');
    assert.ok(revised.revision > item.revision);
    await assert.rejects(build('stale'), { code: 'WOLF_TEXT_ENCODING' });
    await assert.rejects(access(path.join(root, 'stale')), { code: 'ENOENT' });
    assert.equal((await readUnit(item.id)).translation, '汉𠀀?');
    await decide(revised.revision);
    const frozen = path.join(workbenchDir, 'native-baseline', schema);
    const contents = await readFile(frozen);
    await writeFile(frozen, Buffer.concat([contents, Buffer.from([1])]));
    await assert.rejects(build('changed-baseline'), error => {
      assert.notEqual(error.code, 'WOLF_TEXT_ENCODING');
      return true;
    });
    await assert.rejects(access(path.join(root, 'changed-baseline')), { code: 'ENOENT' });
    for (const [file, bytes] of expected) assert.deepEqual(await readFile(path.join(product.path, file)), bytes, file);
    for (const [file, bytes] of original) assert.equal(sha256(await readFile(path.join(gameDir, file))), sha256(bytes), file);
  });
