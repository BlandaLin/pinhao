import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { installAssistPlugin, assistPluginSource } from './assist.mjs';
import { commitAssistFiles } from './assist-install.mjs';
import { outputManifest, verifyOutput } from '../core/output-manifest.mjs';

const sha = raw => createHash('sha256').update(raw).digest('hex');
async function tree(root) {
  const result = {};
  async function visit(directory, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name, file = path.join(directory, entry.name);
      result[name] = entry.isDirectory() ? 'directory' : (await readFile(file)).toString('hex');
      if (entry.isDirectory()) await visit(file, name + '/');
    }
  }
  await visit(root);
  return result;
}
async function fixture(t, engine = 'MV', prefix = '') {
  const root = await mkdtemp(path.join(process.env.PINHAO_TEST_TMP || path.resolve('local'), 'w07-preservation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = path.join(root, prefix), plugin = path.join(content, 'js/plugins/PinhaoAssist.js');
  const list = path.join(content, 'js/plugins.js'), directory = path.join(content, '.pinhao-assist-js-install');
  await mkdir(path.dirname(plugin), { recursive: true }); await mkdir(path.join(content, 'data'));
  await writeFile(path.join(content, 'data/System.json'), '{}');
  await writeFile(path.join(content, 'js', engine === 'MZ' ? 'rmmz_core.js' : 'rpg_core.js'), '');
  await writeFile(list, 'var $plugins = [];\r\n// neutral manual configuration\r\n');
  return { root, content, plugin, list, directory, receipt: path.join(directory, 'receipt.json'),
    backup: hash => path.join(directory, 'backups', hash + '.bin') };
}
async function conflict(f, options) {
  const before = await tree(f.root), result = await installAssistPlugin(f.root, options);
  assert.equal(result.supported, false);
  assert.equal(result.installationError.code, 'ASSIST_INSTALL_CONFLICT');
  assert.deepEqual(await tree(f.root), before);
}

for (const [engine, prefix] of [['MV', ''], ['MZ', ''], ['MV', 'www']]) {
  test(`${engine}/${prefix || 'root'} keeps permanent originals and is byte-idempotent`, async t => {
    const f = await fixture(t, engine, prefix), original = await readFile(f.list);
    assert.equal((await installAssistPlugin(f.root)).supported, true);
    const record = JSON.parse(await readFile(f.receipt));
    assert.equal(record.schema, 'pinhao-rpgmaker-js-assist-v1');
    assert.equal(record.installedSha256, sha(assistPluginSource));
    assert.deepEqual(record.backups, [{ pluginSha256: null, pluginsSha256: sha(original) }]);
    assert.deepEqual(await readFile(f.backup(sha(original))), original);
    assert.ok(!JSON.stringify(record).includes(f.root));
    const before = await tree(f.root), proof = await outputManifest(f.root);
    await installAssistPlugin(f.root);
    assert.deepEqual(await tree(f.root), before);
    assert.equal((await verifyOutput(f.root, proof)).valid, true);
  });
}
test('unknown same-name plugin is not overwritten or adopted', async t => {
  const f = await fixture(t); await writeFile(f.plugin, '// neutral unknown plugin'); await conflict(f);
});
test('an official source without a receipt can migrate only when installation changes', async t => {
  const f = await fixture(t), original = await readFile(f.list);
  await writeFile(f.plugin, assistPluginSource);
  await installAssistPlugin(f.root);
  assert.deepEqual(await readFile(f.backup(sha(assistPluginSource))), Buffer.from(assistPluginSource));
  assert.deepEqual(await readFile(f.backup(sha(original))), original);
});
test('receipt-less fully current output remains untouched', async t => {
  const f = await fixture(t); await installAssistPlugin(f.root);
  await rm(f.directory, { recursive: true });
  const before = await tree(f.root), proof = await outputManifest(f.root);
  await installAssistPlugin(f.root);
  assert.deepEqual(await tree(f.root), before);
  assert.equal((await verifyOutput(f.root, proof)).valid, true);
});
test('registered prior version upgrades with exact prior plugin and list recoverable', async t => {
  const f = await fixture(t), old = Buffer.from('// neutral registered prior version'), original = await readFile(f.list);
  await writeFile(f.plugin, old); await mkdir(path.join(f.directory, 'backups'), { recursive: true });
  await writeFile(f.backup(sha(original)), original);
  await writeFile(f.receipt, JSON.stringify({ schema: 'pinhao-rpgmaker-js-assist-v1', installedSha256: sha(old),
    backups: [{ pluginSha256: null, pluginsSha256: sha(original) }] }));
  await installAssistPlugin(f.root);
  assert.equal(await readFile(f.plugin, 'utf8'), assistPluginSource);
  assert.deepEqual(await readFile(f.backup(sha(old))), old);
  assert.deepEqual(await readFile(f.backup(sha(original))), original);
  assert.equal(JSON.parse(await readFile(f.receipt)).backups.length, 2);
});
for (const damage of ['plugin', 'receipt-json', 'receipt-schema', 'receipt-binding', 'receipt-backups', 'receipt-missing', 'backup-missing', 'backup-corrupt']) {
  test(`conflict preserves every existing byte for ${damage}`, async t => {
    const f = await fixture(t); await installAssistPlugin(f.root);
    const record = JSON.parse(await readFile(f.receipt)), backup = f.backup(record.backups[0].pluginsSha256);
    if (damage === 'plugin') await writeFile(f.plugin, '// neutral human modification');
    if (damage === 'receipt-json') await writeFile(f.receipt, '{invalid');
    if (damage === 'receipt-schema') await writeFile(f.receipt, JSON.stringify({ ...record, schema: 'other' }));
    if (damage === 'receipt-binding') await writeFile(f.receipt, JSON.stringify({ ...record, installedSha256: '0'.repeat(64) }));
    if (damage === 'receipt-backups') await writeFile(f.receipt, JSON.stringify({ ...record, backups: [{ pluginSha256: '../invalid', pluginsSha256: record.backups[0].pluginsSha256 }] }));
    if (damage === 'receipt-missing') await unlink(f.receipt);
    if (damage === 'backup-missing') await unlink(backup);
    if (damage === 'backup-corrupt') await writeFile(backup, 'neutral corrupt backup');
    await conflict(f);
  });
}
test('upgrade fault after new backup creation rolls back and keeps all old backups', async t => {
  const f = await fixture(t); await installAssistPlugin(f.root);
  const record = JSON.parse(await readFile(f.receipt)), original = await readFile(f.backup(record.backups[0].pluginsSha256));
  await writeFile(f.list, Buffer.concat([original, Buffer.from('\n// new manual note\n')]));
  const before = await tree(f.root); let fault = false;
  const result = await installAssistPlugin(f.root, { commit: entries => commitAssistFiles(entries, {
    replace: async (source, target) => {
      if (!fault && target === f.receipt) { fault = true; throw new Error('neutral receipt publish failure'); }
      await rename(source, target);
    },
  }) });
  assert.equal(fault, true);
  assert.equal(result.status, 'install_failed'); assert.equal(result.restored, true);
  assert.deepEqual(await tree(f.root), before);
});
test('new files carry absent expectations and plugin carries captured bytes', async t => {
  const f = await fixture(t); let captured;
  await installAssistPlugin(f.root, { commit: async entries => { captured = entries; return { status: 'installed' }; } });
  assert.ok(captured.length >= 4);
  for (const entry of captured) assert.ok(Object.hasOwn(entry, 'expected'));
  assert.equal(captured.find(entry => entry.file === f.plugin).expected, null);
  assert.equal(captured.find(entry => entry.file === f.receipt).expected, null);
  await writeFile(f.plugin, assistPluginSource);
  await installAssistPlugin(f.root, { commit: async entries => { captured = entries; return { status: 'installed' }; } });
  assert.deepEqual(captured.find(entry => entry.file === f.plugin).expected, Buffer.from(assistPluginSource));
});
test('failed first install leaves no stale metadata and can retry', async t => {
  const f = await fixture(t), before = await tree(f.root);
  const result = await installAssistPlugin(f.root, { commit: entries => commitAssistFiles(entries, {
    replace: async (source, target) => {
      if (target === f.receipt) throw new Error('neutral first receipt failure');
      await rename(source, target);
    },
  }) });
  assert.equal(result.restored, true);
  assert.deepEqual(await tree(f.root), before);
  assert.equal((await installAssistPlugin(f.root)).supported, true);
});
test('failed install retains externally edited plugin and its permanent recovery bytes', async t => {
  const f = await fixture(t), original = await readFile(f.list);
  await assert.rejects(installAssistPlugin(f.root, { commit: entries => commitAssistFiles(entries, {
    replace: async (source, target) => {
      if (target === f.list) { await writeFile(f.plugin, '// external edit'); throw new Error('neutral list failure'); }
      await rename(source, target);
    },
  }) }), { code: 'ASSIST_INSTALL_RECOVERY_REQUIRED' });
  assert.equal(await readFile(f.plugin, 'utf8'), '// external edit');
  assert.deepEqual(await readFile(f.backup(sha(original))), original);
});
