import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from '../exchange/index.mjs';
import { createService } from './service.mjs';

const file = 'dialogue.tres';
const oldTranslation = '请在渡口等我。';
const workFile = project => path.join(project.workspaceDir, 'pinhao.sqlite');

function position({
  id = 'opening', source = 'Wait at the ferry.', speaker = 'keeper', branch = 'has_pass',
  purpose = 'dialogue', meaning = 'A request to wait', controls = {}, identities, kind = 'message', syncGroup,
} = {}) {
  return { id, source, speaker, branch, purpose, meaning, controls, identities, kind, syncGroup };
}

async function fixture(t) {
  const parent = process.env.PINHAO_SERVICE_TEST_TEMP ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'carry-'));
  const dataDir = path.join(root, 'data'), versions = new Map();
  const services = new Set(), extracts = new Map();
  let gameCount = 0, requests = 0;
  const worker = async (command, input) => {
    if (command === 'catalog') return { engines: [] };
    if (command === 'probe') return { engine: 'Godot' };
    if (['validate', 'roundtrip'].includes(command)) return { ok: true };
    assert.equal(command, 'extract');
    const { workspaceDir, gameDir } = input, positions = versions.get(gameDir);
    extracts.set(gameDir, (extracts.get(gameDir) ?? 0) + 1);
    const bytes = await readFile(path.join(gameDir, file)), resourceHash = sha256(bytes);
    const units = [], natives = {};
    for (const row of positions) {
      const { id, source, speaker, branch, purpose, meaning, controls, identities, kind, syncGroup } = row;
      // These offsets vary by edition. The object, record and player-visible field do not.
      const locator = { file, field: 'text', offset: bytes.length,
        ...(identities ? { parameterIdentities: identities } : {}) };
      const facts = Object.fromEntries(['origin', 'blockKey', 'recordKey', 'recordLocator', 'speaker', 'branchPath']
        .map(field => [field, { basis: 'godot-scene-property', locator }]));
      const descriptor = { origin: { engine: 'godot', carrier: file, member: file, objectKey: 'ferry' },
        blockKey: 'ferry', recordKey: id, recordLocator: { kind: 'json', pointer: `/lines/${id}/text`,
          recordPointer: `/lines/${id}`, position: 'text' },
        speaker: { namespace: 'declared-character', key: speaker, label: speaker, scope: 'record' },
        branchPath: [{ condition: branch, arm: 'true' }], facts };
      const context = { file, field: 'text', displayPurpose: purpose, meaning,
        ...(identities ? { siteKind: 'format-template', parameterIdentities: identities } : {}) };
      units.push({ id, kind, source, file, tokens: source.match(/\{\{[^{}]+\}\}/gu) ?? [], context });
      natives[id] = { id, kind, source, file, controls, ...(syncGroup ? { sync_group: syncGroup } : {}),
        contexts: [{ ...context, native_source_context: descriptor }] };
    }
    await mkdir(path.join(workspaceDir, 'technical'), { recursive: true });
    await writeFile(path.join(workspaceDir, 'manifest.json'), JSON.stringify({
      engine: 'Godot', units: natives, files: { [file]: { sha256: resourceHash } },
    }));
    await writeFile(path.join(workspaceDir, 'technical', 'product-source.json'), JSON.stringify({ sourceFiles: { [file]: resourceHash } }));
    return { engine: 'Godot', units, workspaceDir, sourceFingerprint: resourceHash };
  };
  const open = async () => {
    const service = await createService({ dataDir, worker, scriptTools: null, deferCatalog: true,
      provider: () => { requests++; assert.fail('Carryover should not request a model'); } });
    services.add(service);
    return service;
  };
  const close = async service => { services.delete(service); await service.close(); };
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    assert.equal(requests, 0);
  });
  const game = async (service, name, positions = [position()]) => {
    const gameDir = path.join(root, String(++gameCount), name);
    await mkdir(gameDir, { recursive: true });
    await writeFile(path.join(gameDir, file), `[gd_resource format=3]\n; edition ${'x'.repeat(gameCount)}\n[resource]\n`);
    versions.set(gameDir, positions);
    const started = await service.beginProject({ gameDir, name, sourceLanguage: 'en' });
    for (let attempt = 0; attempt < 300; attempt++) {
      const project = await service.getProject({ projectId: started.id });
      if (project.status !== 'preparing') {
        assert.equal(project.status, 'ready', project.lastError);
        const sourceFingerprint = withDatabase(workFile(project), database => database.prepare(
          "SELECT json_extract(body, '$.sourceFingerprint') AS fingerprint FROM projects WHERE id=?").get(project.id).fingerprint, { readOnly: true });
        return { ...project, sourceFingerprint, units: (await service.listText({ projectId: project.id })).units };
      }
      await delay(15);
    }
    assert.fail('The synthetic game did not finish preparation');
  };
  return { root, dataDir, extracts, open, close, game, service: await open(), indexFile: path.join(dataDir, 'version-carryover.sqlite') };
}

const readUnit = async (service, project, index = 0) => (await service.listText({ projectId: project.id })).units[index];
const edit = async (service, project, translation, action = 'confirm', index = 0, notes) => {
  const unit = await readUnit(service, project, index);
  return service.saveText({ projectId: project.id, unitId: unit.id, expectedRevision: unit.revision, translation, action, notes });
};
const bind = (service, source, target) => service.bindVersionCarryover({ projectId: target.id, sourceProjectId: source.id });
const preview = async (service, project, index = 0) => {
  const unitId = project.units[index].id;
  const result = await service.previewVersionCarryover({ projectId: project.id, unitId });
  return result.items.find(item => item.unitId === unitId);
};
const action = (service, project, item, method = 'applyVersionCarryover') =>
  service[method]({ projectId: project.id, unitId: item.unitId, token: item.token });

function withDatabase(filePath, work, options = {}) {
  const database = new DatabaseSync(filePath, options);
  try { return work(database); }
  finally { database.close(); }
}

function targetState(project) {
  return withDatabase(workFile(project), database => ({
    units: database.prepare('SELECT * FROM units ORDER BY id').all(),
    history: database.prepare('SELECT * FROM revisions ORDER BY unit_id, revision').all(),
    receipts: database.prepare('SELECT * FROM version_carryover_decisions ORDER BY rowid').all(),
  }), { readOnly: true });
}

function patchRecord(project, table, id, patch) {
  withDatabase(workFile(project), database => {
    const body = JSON.parse(database.prepare(`SELECT body FROM ${table} WHERE id = ?`).get(id).body);
    database.prepare(`UPDATE ${table} SET body = ? WHERE id = ?`).run(JSON.stringify({ ...body, ...patch }), id);
  });
}

async function pair(t, { sourceRows, targetRows, translation = oldTranslation, targetName = 'New release', establish = true } = {}) {
  const f = await fixture(t);
  const source = await f.game(f.service, 'Original release', sourceRows), target = await f.game(f.service, targetName, targetRows);
  const confirmed = await edit(f.service, source, translation);
  assert.equal(confirmed.status, 'proofread');
  assert.equal(confirmed.confirmation.source, 'human');
  if (establish) await bind(f.service, source, target);
  return { ...f, source, target, confirmed };
}

function indexRows(f) {
  return withDatabase(f.indexFile, database => database.prepare('SELECT * FROM carryover_entries').all(), { readOnly: true });
}

async function expectBlocked(f, service, reason, item) {
  const before = targetState(f.target);
  const row = item ?? await preview(service, f.target);
  assert.ok(row, 'Expected the selected workbench row to include a carryover reason');
  if (item) {
    const result = await action(service, f.target, row);
    assert.equal(result.status, 'blocked');
    assert.equal(result.count, 0);
    if (reason) assert.equal(result.reason, reason);
  } else {
    assert.equal(row.status, 'blocked');
    assert.equal(row.token, undefined);
    assert.ok(row.reason, 'Blocked rows explain why the translation is ineligible');
    if (reason) assert.equal(row.reason, reason);
    const directAttempt = await action(service, f.target, { ...row, token: '0'.repeat(64) });
    assert.equal(directAttempt.status, 'blocked');
    assert.equal(directAttempt.count, 0);
  }
  assert.deepEqual(targetState(f.target), before);
}

test('a pre-projection human confirmation remains eligible after the native syntax is recovered', async t => {
  const f = await fixture(t);
  const source = await f.game(f.service, 'Previous edition', [position()]);
  const target = await f.game(f.service, 'New edition', [position()]);
  const original = await readUnit(f.service, source);
  patchRecord(source, 'units', original.id, { context: { ...original.context, protectedControlSyntax: 'rpgmaker-v1' } });
  const saved = await edit(f.service, source, oldTranslation);
  patchRecord(source, 'units', saved.id, { context: { ...saved.context, syntax: 'godot_plain', syntaxVersion: 1,
    protectedControlSyntax: 'godot_plain-v1' } });
  await bind(f.service, source, target);
  assert.equal((await preview(f.service, target)).sourceTranslation, oldTranslation);
});

test('explicitly bound editions with different names and resource hashes carry one current human final, exactly once', async t => {
  const f = await pair(t, { establish: false });
  assert.notEqual(f.source.name, f.target.name);
  assert.notEqual(f.source.sourceFingerprint, f.target.sourceFingerprint);
  assert.equal(f.confirmed.confirmation.carryover.revision, 1);
  assert.equal(f.confirmed.confirmation.carryover.targetLanguage, 'zh-Hans');
  assert.equal(f.confirmed.confirmation.carryover.translationHash, sha256(oldTranslation));
  assert.match(f.confirmed.confirmation.carryover.semanticSignature, /^[\da-f]{64}$/u);
  assert.equal((await readUnit(f.service, f.target)).revision, 0);
  const { binding } = await bind(f.service, f.source, f.target);
  assert.match(binding.lineageId, /^[\da-f-]{36}$/u);
  assert.equal(binding.sourceProjectId, f.source.id);
  assert.equal(binding.targetProjectId, f.target.id);
  assert.equal(typeof binding.method, 'string');
  assert.equal(binding.revision, 1);
  const item = await preview(f.service, f.target);
  assert.equal(item.status, 'pending', JSON.stringify(item));
  assert.equal(item.sourceTranslation, oldTranslation);
  assert.equal(item.sourceFingerprint, f.source.sourceFingerprint);
  const rows = indexRows(f);
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes(oldTranslation), false);
  assert.ok(JSON.stringify(rows).includes(sha256(oldTranslation)));
  const before = targetState(f.target);
  assert.equal(before.receipts.length, 0);
  const result = await action(f.service, f.target, item);
  assert.equal(result.status, 'adopted');
  assert.equal(result.count, 1);
  const unit = await readUnit(f.service, f.target);
  assert.equal(unit.translation, oldTranslation);
  assert.equal(unit.status, 'translated');
  assert.equal(unit.revision, 1);
  assert.equal(unit.confirmation, undefined);
  const after = targetState(f.target);
  assert.equal(after.history.length - before.history.length, 1);
  assert.equal(after.receipts.length, 1);
  for (const expected of [f.source.id, f.source.sourceFingerprint, f.confirmed.id, sha256(oldTranslation), sha256(unit.source)]) {
    assert.ok(JSON.stringify(after.receipts).includes(expected), expected);
  }
  assert.equal((await action(f.service, f.target, item)).count, 0);
  assert.deepEqual(targetState(f.target), after);
});

test('same title, identical source and same relative position cannot create a game lineage', async t => {
  const f = await fixture(t);
  const source = await f.game(f.service, 'Identically named game'), target = await f.game(f.service, 'Identically named game');
  await edit(f.service, source, oldTranslation);
  assert.equal(source.name, target.name);
  const before = targetState(target);
  await assert.rejects(async () => bind(f.service, target, target), { code: 'INVALID_CARRYOVER_BINDING' });
  await assert.rejects(async () => bind(f.service, { id: 'unknown-project' }, target), { code: 'INVALID_CARRYOVER_BINDING' });
  const result = await f.service.previewVersionCarryover({ projectId: target.id, unitId: target.units[0].id });
  assert.equal(result.binding, null);
  assert.ok(result.items.every(item => item.status !== 'pending' && !item.token));
  assert.deepEqual(targetState(target), before);
});

test('a temporarily disconnected source neither changes the target nor recreates the offline workspace, then recovers', async t => {
  const f = await pair(t), item = await preview(f.service, f.target);
  assert.equal(item.status, 'pending');
  await f.close(f.service);
  const disconnected = path.join(f.root, 'disconnected');
  await rename(f.source.workspaceDir, disconnected);
  const service = await f.open();
  await expectBlocked(f, service, 'source-unavailable');
  await expectBlocked(f, service, 'source-unavailable', item);
  await assert.rejects(stat(f.source.workspaceDir), { code: 'ENOENT' });
  await rename(disconnected, f.source.workspaceDir);
  assert.equal((await preview(service, f.target)).sourceTranslation, oldTranslation);
});

test('a replaced source path or shared database file is rejected without touching either source or target records', async t => {
  const f = await pair(t), item = await preview(f.service, f.target);
  await f.close(f.service);
  const sourceFile = workFile(f.source), preserved = path.join(f.root, 'original-source.sqlite');
  await rename(sourceFile, preserved);
  await writeFile(sourceFile, 'unreadable source project database');
  const unreadable = await f.open();
  await expectBlocked(f, unreadable, 'source-unavailable', item);
  assert.equal(await readFile(sourceFile, 'utf8'), 'unreadable source project database');
  await f.close(unreadable);
  await copyFile(workFile(f.target), sourceFile);
  const replaced = await f.open();
  await expectBlocked(f, replaced, 'source-unavailable');
  await expectBlocked(f, replaced, 'source-unavailable', item);
  await f.close(replaced);
  await rm(sourceFile);
  await link(workFile(f.target), sourceFile);
  const shared = await f.open();
  await expectBlocked(f, shared, 'source-unavailable');
  await expectBlocked(f, shared, 'source-unavailable', item);
  await f.close(shared);
  await rm(sourceFile);
  await rename(preserved, sourceFile);
  assert.equal((await preview(await f.open(), f.target)).sourceTranslation, oldTranslation);
});

test('revoked, downgraded, changed or superseded source confirmation produces zero target writes', async t => {
  for (const [name, revoke] of Object.entries({
    revoked: (f) => patchRecord(f.source, 'units', f.confirmed.id, { confirmation: undefined }),
    downgraded: (f) => patchRecord(f.source, 'units', f.confirmed.id, { status: 'translated' }),
    changed: (f) => edit(f.service, f.source, '请到岸边等我。', 'save'),
    'unrecorded text change': (f) => patchRecord(f.source, 'units', f.confirmed.id, { translation: '我已离开。' }),
    deleted: (f) => withDatabase(workFile(f.source), database => database.prepare('DELETE FROM units WHERE id = ?').run(f.confirmed.id)),
    superseded: (f) => edit(f.service, f.source, oldTranslation),
    'effective language changed': (f) => patchRecord(f.source, 'projects', f.source.id, { targetLanguage: 'ja' }),
  })) await t.test(name, async t => {
    const f = await pair(t), item = await preview(f.service, f.target);
    assert.equal(item.status, 'pending');
    await revoke(f);
    await expectBlocked(f, f.service, 'source-stale', item);
    if (name !== 'superseded') assert.equal(indexRows(f).length, 0);
  });
});

test('legacy, external, model and frozen-button results cannot replace a current human confirmation', async t => {
  for (const [name, confirmation] of Object.entries({
    legacy: { source: 'human', confirmedAt: new Date().toISOString() },
    external: { source: 'external', stage: 'proofreading' },
    model: { source: 'model' },
    frozen: { source: 'button-equivalence' },
  })) await t.test(name, async t => {
    const f = await pair(t);
    patchRecord(f.source, 'units', f.confirmed.id, { confirmation });
    await expectBlocked(f, f.service, 'no-source');
  });
});

test('same source with changed meaning, actor, branch, or display purpose leaves every target field untouched', async t => {
  for (const options of [{ meaning: 'An order to leave' }, { speaker: 'courier' }, { branch: 'lost_pass' }, { purpose: 'announcement' }]) {
    await t.test(JSON.stringify(options), async t => {
      const f = await pair(t, { targetRows: [position(options)] });
      await expectBlocked(f, f.service, 'semantic-mismatch');
    });
  }
});

test('a matching token or format slot cannot authorize a changed binding to a different argument', async t => {
  const controls = {
    old: { '{{CTRL0}}': '\\C[1]', '{{CTRL1}}': '\\C[2]' },
    swapped: { '{{CTRL0}}': '\\C[2]', '{{CTRL1}}': '\\C[1]' },
  };
  for (const { label, sourceRow, targetRow, translation } of [
    { label: 'ordered controls',
      sourceRow: position({ source: 'Wait {{CTRL0}} here {{CTRL1}}.', controls: controls.old }),
      targetRow: position({ source: 'Wait {{CTRL0}} here {{CTRL1}}.', controls: controls.swapped }),
      translation: '请{{CTRL0}}在这里等{{CTRL1}}。' },
    { label: 'format arguments',
      sourceRow: position({ source: 'Wait for {0:N2} at {1}.', identities: { 0: 'duration', 1: 'ferry' } }),
      targetRow: position({ source: 'Wait for {0:N2} at {1}.', identities: { 0: 'ferry', 1: 'duration' } }),
      translation: '请在{1}等{0:N2}。' },
    { label: 'repeated format argument',
      sourceRow: position({ source: 'Wait for {0:N2}.', identities: { 0: 'duration' } }),
      targetRow: position({ source: 'Wait for {0:N2}.', identities: { 0: 'duration' } }),
      translation: '等待{0:N2}，还要等{0:N2}。' },
  ]) await t.test(label, async t => {
    const f = await pair(t, { sourceRows: [sourceRow], targetRows: [targetRow], translation });
    await expectBlocked(f, f.service, 'binding-mismatch');
  });
});

test('target finalization, manual locks, text edits, and notes-only edits block automatic carryover', async t => {
  for (const [name, protect] of Object.entries({
    finalization: f => edit(f.service, f.target, '请到这里等我。'),
    'manual lock': f => patchRecord(f.target, 'units', f.target.units[0].id, { manualLock: true }),
    'text edit': f => edit(f.service, f.target, '我会在这里。', 'save'),
    'notes edit': f => edit(f.service, f.target, f.target.units[0].source, 'save', 0, '用户术语待核对'),
  })) await t.test(name, async t => {
    const f = await pair(t);
    await protect(f);
    await expectBlocked(f, f.service, 'target-edited');
  });
});

test('the existing target terminology rules reject incompatible term and name locks without creating a receipt', async t => {
  for (const { kind, category } of [{ kind: 'database_name', category: 'term' }, { kind: 'character_name', category: 'name' }]) {
    await t.test(category, async t => {
      const rows = [position({ source: 'Moonstone', kind, purpose: category })];
      const f = await pair(t, { sourceRows: rows, targetRows: rows, translation: '月石' });
      patchRecord(f.target, 'projects', f.target.id, { nameGlossary: { targetLanguage: 'zh-Hans', entries: [{
        id: 'manual-moonstone', source: 'Moonstone', translation: '月辉石', category, status: 'confirmed',
        locked: true, identityProven: true, ...(category === 'name' ? { scope: { identity: 'character:moonstone' } } : {}),
      }] } });
      await expectBlocked(f, f.service, 'terminology-conflict');
    });
  }
});

test('synchronized positions commit all peer revisions together or leave all of them untouched', async t => {
  const rows = [position(), position({ id: 'shadow' })].map(row => ({ ...row, syncGroup: 'visible-and-shadow' }));
  for (const complete of [false, true]) await t.test(complete ? 'all pass' : 'one lacks a final', async t => {
    const f = await pair(t, { sourceRows: rows, targetRows: rows });
    if (!complete) return expectBlocked(f, f.service, 'sync-group');
    await edit(f.service, f.source, oldTranslation, 'confirm', 1);
    const item = await preview(f.service, f.target);
    assert.equal(item.status, 'pending');
    assert.equal((await action(f.service, f.target, item)).count, 2);
    const units = (await f.service.listText({ projectId: f.target.id })).units;
    assert.deepEqual(units.map(({ revision, status, translation }) => [revision, status, translation]),
      Array(2).fill([1, 'translated', oldTranslation]));
    assert.equal(targetState(f.target).receipts.length, 2);
  });
});

test('source revocation wins before locking, and a competing writer cannot revoke during target commit', async t => {
  await t.test('source writer already holds an uncommitted revocation', async t => {
    const f = await pair(t), item = await preview(f.service, f.target);
    const writer = new DatabaseSync(workFile(f.source));
    try {
      writer.exec('BEGIN IMMEDIATE');
      const revoked = { ...f.confirmed, status: 'translated', confirmation: undefined };
      writer.prepare('UPDATE units SET body = ? WHERE id = ?').run(JSON.stringify(revoked), revoked.id);
      await expectBlocked(f, f.service, undefined, item);
      writer.exec('COMMIT');
      await expectBlocked(f, f.service, undefined, item);
    } finally { writer.close(); }
  });
  await t.test('target owns the commit with the source still protected', async t => {
    const f = await pair(t), item = await preview(f.service, f.target);
    const writer = new DatabaseSync(workFile(f.source));
    const original = DatabaseSync.prototype.exec;
    const writerPath = withDatabase(workFile(f.target), database => database.location(), { readOnly: true });
    const lockErrors = [];
    let targetCommits = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql.trim().toUpperCase() === 'COMMIT' && this.location() === writerPath) {
        targetCommits++;
        try {
          original.call(writer, 'BEGIN IMMEDIATE');
          original.call(writer, 'ROLLBACK');
          lockErrors.push(undefined);
        } catch (error) { lockErrors.push(error); }
      }
      return original.call(this, sql);
    };
    try {
      assert.equal((await action(f.service, f.target, item)).count, 1);
      assert.equal(targetCommits, 1);
      assert.equal(lockErrors.length, 1);
      assert.match(lockErrors[0]?.message ?? '', /locked|busy/iu);
      original.call(writer, 'BEGIN IMMEDIATE');
      original.call(writer, 'ROLLBACK');
    } finally { DatabaseSync.prototype.exec = original; writer.close(); }
  });
  await t.test('a competing source commit can make a previously unique position ambiguous', async t => {
    const f = await pair(t), item = await preview(f.service, f.target);
    const writer = new DatabaseSync(workFile(f.source));
    const original = DatabaseSync.prototype.exec;
    let inserted = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (!inserted && sql === 'BEGIN IMMEDIATE' && this.location() === writer.location()) {
        inserted = true;
        const duplicate = { ...f.confirmed, id: `${f.confirmed.id}-competing` };
        original.call(writer, 'BEGIN IMMEDIATE');
        writer.prepare('INSERT INTO units VALUES(?,?,?,?)').run(f.source.id, duplicate.id, 98, JSON.stringify(duplicate));
        writer.prepare('INSERT INTO revisions SELECT project_id,?,revision,body FROM revisions WHERE project_id=? AND unit_id=?')
          .run(duplicate.id, f.source.id, f.confirmed.id);
        original.call(writer, 'COMMIT');
      }
      return original.call(this, sql);
    };
    try { await expectBlocked(f, f.service, 'source-stale', item); }
    finally { DatabaseSync.prototype.exec = original; writer.close(); }
    assert.equal(inserted, true);
    await expectBlocked(f, f.service, 'ambiguous');
  });
});

test('a corrupt index is rebuilt by reading registered online sources, and injected index text never reaches the target', async t => {
  const f = await pair(t), item = await preview(f.service, f.target);
  const before = targetState(f.target), extracts = [...f.extracts.entries()];
  const forged = '篡改后的索引文字不应交付';
  const prepare = DatabaseSync.prototype.prepare;
  let substitutions = 0;
  DatabaseSync.prototype.prepare = function (query) {
    const statement = prepare.call(this, query);
    if (query.includes('SELECT evidence FROM carryover_entries')) {
      const all = statement.all.bind(statement);
      // Inject the disallowed body after index integrity checks, at the candidate read.
      statement.all = (...args) => all(...args).map(row => {
        substitutions++;
        return { ...row, evidence: JSON.stringify({ ...JSON.parse(row.evidence), translation: forged, translationHash: sha256(forged) }) };
      });
    }
    return statement;
  };
  try { await expectBlocked(f, f.service, 'source-stale', item); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(substitutions, 1);
  withDatabase(f.indexFile, database => database.prepare(
    "UPDATE carryover_entries SET evidence = json_set(evidence, '$.translation', ?, '$.translationHash', ?)").run(forged, sha256(forged)));
  assert.equal((await preview(f.service, f.target)).sourceTranslation, oldTranslation);
  assert.deepEqual(targetState(f.target), before);
  await f.close(f.service);
  await writeFile(f.indexFile, 'deliberately damaged local derived index');
  const service = await f.open();
  const previewed = await preview(service, f.target);
  assert.equal(previewed.status, 'pending');
  assert.equal(previewed.sourceTranslation, oldTranslation);
  assert.deepEqual([...f.extracts.entries()], extracts);
  assert.equal(indexRows(f).length, 1);
  assert.equal(JSON.stringify(indexRows(f)).includes(forged), false);
  assert.deepEqual(withDatabase(f.indexFile, database => database.prepare('PRAGMA integrity_check').all(), { readOnly: true })
    .map(row => row.integrity_check), ['ok']);
  assert.deepEqual(targetState(f.target), before);
});

test('manual rejection survives a restart, and a later source revocation marks an adopted result invalid without replacing it', async t => {
  const rows = [position(), position({ id: 'second', source: 'Take the ferry alone.' })];
  const f = await pair(t, { sourceRows: rows, targetRows: rows });
  await edit(f.service, f.source, '独自乘渡轮。', 'confirm', 1);
  const accepted = await preview(f.service, f.target), rejected = await preview(f.service, f.target, 1);
  assert.equal((await action(f.service, f.target, accepted)).count, 1);
  assert.equal((await action(f.service, f.target, rejected, 'rejectVersionCarryover')).status, 'rejected');
  const state = targetState(f.target);
  assert.equal(state.receipts.length, 2);
  assert.equal(state.history.length, 3);
  await f.close(f.service);
  const service = await f.open(), projectId = f.target.id;
  const page = await service.versionCarryoverDetails({ projectId, offset: 0, limit: 1 });
  const second = await service.versionCarryoverDetails({ projectId, offset: 1, limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(second.total, 2);
  assert.deepEqual([...page.items, ...second.items].map(item => item.status).sort(), ['adopted', 'rejected']);
  assert.equal(page.summaries[0].adopted, 1);
  assert.equal(page.summaries[0].rejected, 1);
  assert.equal((await preview(service, f.target, 1)).status, 'rejected');
  const third = await f.game(service, 'Third release', rows);
  await bind(service, f.target, third);
  assert.equal((await preview(service, third)).status, 'blocked');
  await edit(service, f.source, '我在码头等你。', 'save');
  const invalid = await service.versionCarryoverDetails({ projectId, limit: 2 });
  assert.equal(invalid.items.find(item => item.unitId === accepted.unitId).status, 'invalid');
  assert.equal(invalid.summaries[0].invalid, 1);
  assert.deepEqual(targetState(f.target), state);
  assert.equal((await readUnit(service, f.target)).translation, oldTranslation);
  await edit(service, f.target, oldTranslation);
  assert.equal((await preview(service, third)).status, 'pending');
});
