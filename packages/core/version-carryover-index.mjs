import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CARRYOVER_RULE_VERSION, carryoverIndexBasis, carryoverLanguage, carryoverSourceRow } from './version-carryover-proof.mjs';

const schema = `
  CREATE TABLE carryover_partitions (
    lineage_id TEXT NOT NULL, source_project_id TEXT NOT NULL, source_fingerprint TEXT, target_language TEXT,
    available INTEGER NOT NULL CHECK(available IN (0,1)), PRIMARY KEY(lineage_id, source_project_id)
  ) STRICT;
  CREATE TABLE carryover_entries (
    lineage_id TEXT NOT NULL, source_project_id TEXT NOT NULL, source_fingerprint TEXT NOT NULL,
    target_language TEXT NOT NULL, source_unit_id TEXT NOT NULL, rule_version INTEGER NOT NULL,
    location_key TEXT NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence)),
    PRIMARY KEY(lineage_id, source_project_id, source_fingerprint, target_language, source_unit_id, rule_version)
  ) STRICT;
  CREATE INDEX carryover_by_location ON carryover_entries(lineage_id, source_project_id, location_key);
`;
const partitionKey = ({ lineageId, sourceProjectId }) => JSON.stringify([lineageId, sourceProjectId]);
const partitionArgs = ({ lineageId, sourceProjectId }) => [lineageId, sourceProjectId];
const fileStamp = file => {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('Invalid carryover index file');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
};
const transaction = (db, action) => {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
};

export function createVersionCarryoverIndex({ dataDir, store, contextualize }) {
  const file = path.join(dataDir, 'version-carryover.sqlite');
  const readers = new Map(), cursors = new Map(), activeBindings = new Map();
  let db, stamp, dataVersion;
  const closeReader = id => { readers.get(id)?.close(); readers.delete(id); };
  const close = () => {
    for (const id of readers.keys()) closeReader(id);
    cursors.clear();
    db?.close(); db = undefined;
  };
  const openSource = binding => {
    const { sourceProjectId, sourceIdentity } = binding;
    let reader = readers.get(sourceProjectId);
    try {
      if (reader) reader.checkLocation();
    } catch { closeReader(sourceProjectId); reader = undefined; }
    if (!reader) {
      reader = store.openCarryoverReader(sourceProjectId);
      readers.set(sourceProjectId, reader);
    }
    if (reader.identity !== sourceIdentity) throw new Error('Carryover source identity changed');
    return reader;
  };
  const identify = database => {
    stamp = fileStamp(file);
    dataVersion = database.prepare('PRAGMA data_version').get().data_version;
  };
  const mark = (database, binding, project) => database.prepare(`
    INSERT INTO carryover_partitions VALUES(?,?,?,?,?) ON CONFLICT(lineage_id,source_project_id)
    DO UPDATE SET source_fingerprint=excluded.source_fingerprint,target_language=excluded.target_language,available=excluded.available
  `).run(...partitionArgs(binding), project?.sourceFingerprint ?? null, project ? carryoverLanguage(project) ?? null : null, Number(Boolean(project)));
  const collect = (binding, reader, snapshot, readVersion, journal) => {
    const { project, unit, revision } = snapshot;
    const key = partitionKey(binding), previous = cursors.get(key);
    const basis = carryoverIndexBasis(project);
    let changed;
    if (previous?.reader === reader && previous.basis === basis) {
      if (previous.readVersion === readVersion && previous.journal?.version === journal?.version) return;
      if (previous.journal && journal?.owner === previous.journal.owner) {
        changed = journal.changesSince(previous.journal.version);
        if (!changed?.length && previous.readVersion !== readVersion) changed = undefined;
      }
    }
    const rows = [];
    const units = changed ? changed.map(unit) : (function* () {
      for (const row of snapshot.finalized()) yield JSON.parse(row.body);
    })();
    for (const candidate of units) {
      if (candidate?.status !== 'proofread' || candidate.confirmation?.source !== 'human') continue;
      const evidence = carryoverSourceRow(project, candidate, revision(candidate.id, candidate.revision));
      if (evidence) rows.push(evidence);
    }
    return { key, rows, changed, project, cursor: { reader, basis, readVersion, journal } };
  };
  const writePartition = (database, binding, state) => {
    const { changed, rows = [], project } = state ?? {};
    const clear = database.prepare(`DELETE FROM carryover_entries WHERE lineage_id=? AND source_project_id=?${changed ? ' AND source_unit_id=?' : ''}`);
    if (changed) for (const id of changed) clear.run(...partitionArgs(binding), id);
    else clear.run(...partitionArgs(binding));
    const insert = database.prepare('INSERT INTO carryover_entries VALUES(?,?,?,?,?,?,?,?)');
    for (const evidence of rows) insert.run(binding.lineageId, evidence.sourceProjectId, evidence.sourceFingerprint, evidence.effectiveTargetLanguage,
      evidence.sourceUnitId, CARRYOVER_RULE_VERSION, evidence.locationKey, JSON.stringify(evidence));
    mark(database, binding, project);
    if (!changed && rows.length !== database.prepare('SELECT count(*) AS total FROM carryover_entries WHERE lineage_id=? AND source_project_id=?')
      .get(...partitionArgs(binding)).total) throw new Error('Incomplete carryover partition');
  };
  const sourceSnapshot = (reader, binding, action) => {
    const readVersion = reader.dataVersion();
    const journal = store.carryoverUnitJournal(binding.sourceProjectId, reader.identity);
    const result = reader.snapshot(snapshot => action({ ...snapshot, project: contextualize(snapshot.project) }, readVersion, journal));
    return { result, stable: readVersion === reader.dataVersion() };
  };
  const registeredBindings = () => {
    const bindings = new Map();
    for (const id of store.registeredProjectIds()) {
      let inspection;
      try {
        inspection = store.openCarryoverReader(id);
        const binding = inspection.snapshot(({ project }) => project.versionCarryoverBinding);
        if (binding?.targetProjectId === id && binding.targetIdentity === inspection.identity
          && binding.sourceProjectId !== id && binding.sourceIdentity !== inspection.identity && binding.lineageId) {
          bindings.set(partitionKey(binding), binding);
        }
      } catch { /* An inaccessible target can be read when reconnected. */ }
      finally { inspection?.close(); }
    }
    return bindings.values();
  };
  const rebuild = () => {
    close();
    const shadow = `${file}.${randomUUID()}.tmp`;
    let replacement;
    try {
      replacement = new DatabaseSync(shadow);
      replacement.exec(schema);
      let expected = 0;
      transaction(replacement, () => {
        for (const binding of registeredBindings()) {
          activeBindings.set(partitionKey(binding), binding);
          let reader, state, stable;
          try {
            reader = openSource(binding);
            ({ result: state, stable } = sourceSnapshot(reader, binding, (snapshot, version, journal) =>
              collect(binding, reader, snapshot, version, journal)));
          } catch { /* An offline or unreadable source has a deliberately unavailable partition. */ }
          writePartition(replacement, binding, state);
          if (state && stable) cursors.set(state.key, state.cursor);
          expected += state?.rows.length ?? 0;
        }
      });
      const rows = replacement.prepare('SELECT count(*) AS total FROM carryover_entries').get().total;
      const check = replacement.prepare('PRAGMA integrity_check').all();
      if (rows !== expected || check.length !== 1 || check[0].integrity_check !== 'ok') throw new Error('Invalid carryover index shadow');
      replacement.close(); replacement = undefined;
      renameSync(shadow, file);
      db = new DatabaseSync(file);
      identify(db);
    } finally {
      replacement?.close();
      rmSync(shadow, { force: true });
    }
  };
  const ensure = () => {
    try {
      if (db && stamp === fileStamp(file) && dataVersion === db.prepare('PRAGMA data_version').get().data_version) return;
    } catch { /* Restore a missing or damaged derived index from the registered workspaces. */ }
    rebuild();
  };
  const unavailable = binding => {
    cursors.delete(partitionKey(binding));
    transaction(db, () => writePartition(db, binding));
    identify(db);
  };
  const indexOperation = action => {
    try { return action(); }
    catch (cause) { throw Object.assign(new Error('Carryover index could not be read or updated', { cause }), { indexFailure: true }); }
  };
  const read = (binding, action) => {
    ensure();
    activeBindings.set(partitionKey(binding), binding);
    let reader;
    try {
      reader = openSource(binding);
      const { result, stable } = sourceSnapshot(reader, binding, (snapshot, version, journal) => {
        const state = collect(binding, reader, snapshot, version, journal);
        const rowsAt = indexOperation(() => {
          if (state) {
            transaction(db, () => writePartition(db, binding, state));
            identify(db);
          }
          return db.prepare('SELECT evidence FROM carryover_entries WHERE lineage_id=? AND source_project_id=? AND location_key=? ORDER BY source_unit_id');
        });
        return { state, value: action(snapshot,
          key => indexOperation(() => rowsAt.all(...partitionArgs(binding), key).map(row => JSON.parse(row.evidence))),
          () => reader.dataVersion() === version) };
      });
      if (result.state && stable) cursors.set(result.state.key, result.state.cursor);
      if (!stable) cursors.delete(partitionKey(binding));
      return result.value;
    } catch (error) {
      if (error.indexFailure) throw error;
      if (reader) closeReader(binding.sourceProjectId);
      indexOperation(() => unavailable(binding));
      return undefined;
    }
  };
  const readWithRepair = (binding, action) => {
    try { return read(binding, action); }
    catch (error) {
      if (!error.indexFailure) throw error;
      rebuild();
      return read(binding, action);
    }
  };
  return {
    read: readWithRepair,
    tracksSource(projectId) {
      for (const binding of activeBindings.values()) if (binding.sourceProjectId === projectId) return true;
      return false;
    },
    refreshSource(projectId) {
      for (const binding of activeBindings.values()) {
        if (binding.sourceProjectId !== projectId) continue;
        try { readWithRepair(binding, () => {}); }
        catch { /* The next explicit read will try again. */ }
      }
    },
    removeProject() { activeBindings.clear(); close(); },
    close() { activeBindings.clear(); close(); },
  };
}
