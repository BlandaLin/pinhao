import path from 'node:path';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync, constants } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createStore as createDatabaseStore, readProjectRecord } from './store.mjs';
import { PROJECT_LAYOUT, readProjectWorkspace } from './project-layout.mjs';
import { emptyTextEvidenceQuality, summarizeTextRequests } from './usage.mjs';

const projectMethods = ['counts', 'hasUnits', 'unitVersion', 'unitChangesSince', 'taskByFingerprint', 'taskStats', 'diagnosticStats',
  'taskSummaries', 'buildSummaries', 'latestBuild', 'units', 'unitsInSyncGroup', 'unitIndex', 'unitProgress', 'page', 'unit', 'revision', 'unchangedRevisionSpans',
  'findIssue', 'issuePage', 'issueSummary', 'issueVersion', 'openIssuesByCategory'];
const emptyCounts = () => ({ total: 0, proofread: 0, translated: 0, skipped: 0, needsEvidence: 0 });
const catalogProject = value => Object.fromEntries(['id', 'name', 'gameDir', 'workspaceDir', 'engine', 'createdAt'].filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const samePath = (first, second) => typeof first === 'string' && typeof second === 'string' && path.relative(first, second) === '';
const carryoverError = (code, cause) => Object.assign(new Error(code, { cause }), { code });
const fileIdentity = file => {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.ino === 0n) throw carryoverError('workspace-identity');
  return `${stat.dev}:${stat.ino}`;
};

function readCarryoverLocation(head) {
  if (!head) throw carryoverError('workspace-unavailable');
  const directory = realpathSync(head.workspaceDir);
  const marker = path.join(directory, 'pinhao-project.json'), file = path.join(directory, 'pinhao.sqlite');
  fileIdentity(marker);
  const identity = fileIdentity(file);
  const metadata = JSON.parse(readFileSync(marker, 'utf8'));
  if (!samePath(directory, head.workspaceDir) || !samePath(realpathSync(file), file)
    || metadata.id !== head.id || metadata.format !== PROJECT_LAYOUT || !samePath(metadata.gameDir, head.gameDir)) {
    throw carryoverError('workspace-identity');
  }
  return { file, identity };
}

/** The application owns an index; each project owns all growing work and recovery data. */
export function createStore(dataDir) {
  const catalog = createDatabaseStore(dataDir, { fileName: 'catalog.sqlite' });
  catalog.db.exec('CREATE TABLE IF NOT EXISTS carryover_project_files(id TEXT PRIMARY KEY, identity TEXT NOT NULL)');
  const registeredFile = catalog.db.prepare('SELECT identity FROM carryover_project_files WHERE id=?');
  const pinFile = catalog.db.prepare('INSERT INTO carryover_project_files VALUES(?,?)');
  const removePin = catalog.db.prepare('DELETE FROM carryover_project_files WHERE id=?');
  const opened = new Map(), openedFiles = new Map(), owners = new Map(), heads = new Map(), failures = new Map();
  const writerSeats = new Set();
  const carryoverWatchers = new Set();
  let transactionId;
  const committed = id => {
    if (!transactionId) for (const watcher of carryoverWatchers) watcher(id);
  };
  const ids = () => catalog.ids('projects');
  const headFor = id => {
    const version = catalog.rowVersion('projects', id), cached = heads.get(id);
    if (cached?.version === version) return cached.value;
    const value = catalog.one('projects', id);
    heads.set(id, { version, value }); return value;
  };
  const rememberOpen = (id, local, identity) => {
    opened.set(id, local);
    openedFiles.set(id, identity);
  };
  const register = (project, identity) => catalog.transaction(() => {
    catalog.put('projects', catalogProject(project));
    pinFile.run(project.id, identity);
  });
  const get = (id, required = false) => {
    const head = headFor(id);
    if (!head) {
      if (required) throw new Error('工程未登记，请重新导入游戏');
      return undefined;
    }
    if (!existsSync(path.join(head.workspaceDir, 'pinhao.sqlite'))) {
      failures.delete(id);
      if (required) throw Object.assign(new Error(`工程目录无法访问，请重新连接磁盘：${head.workspaceDir}`), { code: 'PROJECT_LOCATION_UNAVAILABLE' });
      return undefined;
    }
    if (!opened.has(id)) {
      try {
        const identity = fileIdentity(path.join(head.workspaceDir, 'pinhao.sqlite'));
        rememberOpen(id, createDatabaseStore(head.workspaceDir, { expectedProjectId: id }), identity);
        failures.delete(id);
      } catch (error) {
        if (!error.code?.startsWith('ERR_SQLITE') && !['PROJECT_DATABASE_INVALID', 'workspace-identity', 'EACCES', 'EPERM', 'EIO', 'ENOENT', 'ENOTDIR', 'EROFS'].includes(error.code)) throw error;
        failures.set(id, { code: error.code, message: error.message });
        if (required) throw Object.assign(new Error(`工程数据库无法读取，原文件已保留：${head.workspaceDir}；${error.message}`, { cause: error }), { code: 'PROJECT_DATABASE_UNAVAILABLE' });
        return undefined;
      }
    }
    return opened.get(id);
  };
  const writable = id => {
    if (transactionId && transactionId !== id) throw new Error('一个事务只能修改同一个工程');
    return get(id, true);
  };
  const carryoverLocation = id => {
    const location = readCarryoverLocation(headFor(id));
    const pinned = registeredFile.get(id)?.identity ?? openedFiles.get(id);
    if (pinned && pinned !== location.identity) throw carryoverError('workspace-identity');
    return location;
  };
  const openCarryoverReader = (id, { immediate = false } = {}) => {
    const location = carryoverLocation(id), url = pathToFileURL(location.file);
    url.searchParams.set('mode', immediate ? 'rw' : 'ro');
    const db = new DatabaseSync(url, { readOnly: !immediate });
    try {
      // SQLite needs a writer-capable handle to reserve the WAL writer seat. The authorizer
      // permits queries and transaction control only, including on that connection.
      db.setAuthorizer((action, name) => [constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION,
        constants.SQLITE_TRANSACTION].includes(action) || action === constants.SQLITE_PRAGMA && name === 'data_version'
        ? constants.SQLITE_OK : constants.SQLITE_DENY);
      const checkLocation = () => {
        const current = carryoverLocation(id);
        if (current.identity !== location.identity || !samePath(current.file, location.file)) throw carryoverError('workspace-identity');
      };
      const statements = new Map();
      const prepare = sql => {
        if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
        return statements.get(sql);
      };
      const unit = unitId => {
        const row = prepare('SELECT body FROM units WHERE project_id=? AND id=?').get(id, unitId);
        return row && JSON.parse(row.body);
      };
      const revision = (unitId, number) => {
        const row = prepare('SELECT body FROM revisions WHERE project_id=? AND unit_id=? AND revision=?').get(id, unitId, number);
        return row && JSON.parse(row.body);
      };
      checkLocation();
      return {
        ...location, checkLocation,
        dataVersion: () => prepare('PRAGMA data_version').get().data_version,
        snapshot(action) {
          checkLocation();
          db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
          try {
            const project = readProjectRecord(db, id), head = headFor(id);
            if (project?.id !== id || project.storageLayout !== PROJECT_LAYOUT
              || !samePath(project.workspaceDir, head?.workspaceDir) || !samePath(project.gameDir, head?.gameDir)) {
              throw carryoverError('workspace-identity');
            }
            return action({ project, unit, revision, finalized: () => prepare(
              `SELECT body FROM units WHERE project_id=? AND json_extract(body,'$.status')='proofread'
               AND json_extract(body,'$.confirmation.source')='human' ORDER BY position`).iterate(id) });
          } finally { db.exec('ROLLBACK'); }
        },
        close: () => db.close(),
      };
    } catch (error) { db.close(); throw error; }
  };
  const remember = (table, projectId, value) => {
    if (value?.id) owners.set(`${table}:${value.id}`, projectId);
    return value;
  };
  const locate = (table, id) => {
    const known = owners.get(`${table}:${id}`), prior = known && get(known)?.one(table, id);
    if (prior) return { projectId: known, store: get(known), value: prior };
    for (const projectId of ids()) {
      const store = get(projectId), value = store?.one(table, id);
      if (value) { remember(table, projectId, value); return { projectId, store, value }; }
    }
    return undefined;
  };
  const unavailable = head => ({ ...head, status: 'paused', stage: failures.has(head.id) ? '工程数据库无法读取' : '工程目录无法访问', unavailable: true,
    lastError: failures.has(head.id) ? `工程数据库无法读取，原文件已保留：${head.workspaceDir}；${failures.get(head.id).message}` : `请重新连接工程所在磁盘：${head.workspaceDir}` });
  const api = {
    db: catalog.db,
    openCarryoverReader,
    registeredProjectIds: ids,
    watchCarryoverCommits(watcher) {
      carryoverWatchers.add(watcher);
      return () => carryoverWatchers.delete(watcher);
    },
    carryoverUnitJournal: (id, identity) => {
      const local = opened.get(id);
      if (!local || openedFiles.get(id) !== identity) return undefined;
      return { owner: local, version: local.unitVersion(id), changesSince: version => local.unitChangesSince(id, version) };
    },
    checkCarryoverTarget(id) {
      const location = carryoverLocation(id);
      if (opened.has(id) && openedFiles.get(id) !== location.identity) throw carryoverError('workspace-identity');
      return location;
    },
    withCarryoverWriterSeats(sourceId, targetId, action) {
      const sequence = [sourceId, targetId].sort();
      if (sourceId === targetId || sequence.some(id => writerSeats.has(id)) || transactionId) throw carryoverError('writer-busy');
      for (const id of sequence) writerSeats.add(id);
      try { return action(); }
      finally { for (const id of sequence) writerSeats.delete(id); }
    },
    carryoverDecisions: (id, unitId) => get(id, true).carryoverDecisions(id, unitId),
    putCarryoverDecision: (id, decision) => writable(id).putCarryoverDecision(id, decision),
    one(table, id) {
      if (table === 'settings') return catalog.one(table, id);
      if (table === 'projects') {
        const head = headFor(id);
        return head && (get(id)?.one(table, id) ?? unavailable(head));
      }
      return locate(table, id)?.value;
    },
    put(table, value, projectId) {
      if (table === 'settings') return catalog.put(table, value);
      if (table !== 'projects') {
        if (!projectId) throw new Error('工程记录必须指定所属工程');
        remember(table, projectId, value); return writable(projectId).put(table, value, projectId);
      }
      const head = headFor(value.id);
      if (head && path.resolve(head.workspaceDir) !== path.resolve(value.workspaceDir)) throw new Error('工程位置不能通过修改记录静默变更');
      if (!head) {
        if (!value.workspaceDir) throw new Error('新工程需要独立工作目录');
        const local = createDatabaseStore(value.workspaceDir);
        try {
          local.put('projects', value);
          const identity = fileIdentity(path.join(value.workspaceDir, 'pinhao.sqlite'));
          register(value, identity);
          rememberOpen(value.id, local, identity);
        } catch (error) { local.close(); throw error; }
        return;
      }
      const result = writable(value.id).put('projects', value);
      committed(value.id);
      return result;
    },
    async reconnectProject({ workspaceDir }) {
      const identity = await readProjectWorkspace(workspaceDir);
      const check = project => {
        if (project?.id !== identity.id || project.storageLayout !== PROJECT_LAYOUT) throw new Error('工程数据库身份或布局不符，只能重新连接当前版本创建的工程');
        if (path.resolve(project.workspaceDir ?? '') !== identity.workspaceDir) throw new Error('工程目录已移动，本轮不支持移动后继续制作，请将工程放回原路径后重新连接');
        if (path.resolve(project.gameDir ?? '') !== identity.gameDir) throw new Error('原游戏路径与工程记录不一致，请将原游戏放回原路径');
      };
      // Explicit reconnection is the only preflight read; normal project access uses one connection.
      const inspection = new DatabaseSync(path.join(identity.workspaceDir, 'pinhao.sqlite'), { readOnly: true });
      try { const row = inspection.prepare('SELECT body FROM projects WHERE id=?').get(identity.id); check(row && JSON.parse(row.body)); }
      finally { inspection.close(); }
      const head = headFor(identity.id);
      if (head && path.resolve(head.workspaceDir) !== identity.workspaceDir) throw new Error('已有同一身份的工程登记在其他位置，请先处理冲突，不能覆盖登记');
      if (opened.has(identity.id)) return get(identity.id).one('projects', identity.id);
      const fileId = fileIdentity(path.join(identity.workspaceDir, 'pinhao.sqlite'));
      const local = createDatabaseStore(identity.workspaceDir, { expectedProjectId: identity.id });
      try {
        const project = local.one('projects', identity.id); check(project);
        if (!head) register(project, fileId);
        rememberOpen(identity.id, local, fileId); failures.delete(identity.id); heads.delete(identity.id);
        return project;
      } catch (error) { local.close(); throw error; }
    },
    patchProject(id, patch) {
      const result = writable(id).patchProject(id, patch);
      committed(id);
      return result;
    },
    rowVersion(table, id) {
      if (table === 'settings') return catalog.rowVersion(table, id);
      if (table === 'projects') {
        const local = get(id);
        return local ? `available:${local.rowVersion(table, id)}` : `unavailable:${catalog.rowVersion(table, id)}:${JSON.stringify(failures.get(id))}`;
      }
      return locate(table, id)?.store.rowVersion(table, id) ?? 0;
    },
    ids(table) { return table === 'projects' || table === 'settings' ? catalog.ids(table) : ids().flatMap(id => get(id)?.ids(table) ?? []); },
    all(table, projectId) {
      if (table === 'projects' || table === 'settings') return api.ids(table).map(id => api.one(table, id));
      const values = projectId ? get(projectId)?.all(table, projectId) ?? [] : ids().flatMap(id => get(id)?.all(table, id) ?? []);
      for (const value of values) if (projectId) remember(table, projectId, value);
      return values;
    },
    tasks(projectId, options) {
      const values = projectId ? get(projectId)?.tasks(projectId, options) ?? [] : ids().flatMap(id => get(id)?.tasks(id, options) ?? []);
      for (const value of values) remember('tasks', value.projectId ?? projectId, value);
      return values;
    },
    putUnit(id, unit, position) {
      const result = writable(id).putUnit(id, unit, position);
      committed(id);
      return result;
    },
    addRevision: (id, unit) => writable(id).addRevision(id, unit),
    putTask(id, task) { remember('tasks', id, task); return writable(id).putTask(id, task); },
    putReviewPage(id, ...args) { return writable(id).putReviewPage(id, ...args); },
    reserveTextSend: (id, intent) => writable(id).reserveTextSend(id, intent),
    observeTextRequest: (id, patch) => writable(id).observeTextRequest(id, patch),
    backfillTextRequests: (id, history) => writable(id).backfillTextRequests(id, history),
    textRequestUsage: (id, logicalStepId) => get(id)?.textRequestUsage(id, logicalStepId) ?? { ...summarizeTextRequests([]), ...emptyTextEvidenceQuality() },
    textRequestEntries: id => get(id)?.textRequestEntries(id) ?? [],
    textRequestAwaiting: (id, logicalStepId) => get(id)?.textRequestAwaiting(id, logicalStepId) ?? [],
    acknowledgeTextRequests: (id, requestIds) => writable(id).acknowledgeTextRequests(id, requestIds),
    taskOrder: id => locate('tasks', id)?.store.taskOrder(id),
    removeBuild: (id, buildId) => writable(id).removeBuild(id, buildId),
    transaction(id, action) {
      const local = get(id, true);
      const result = local.transaction(() => {
        transactionId = id;
        try { return action(); }
        finally { transactionId = undefined; }
      });
      committed(id);
      return result;
    },
    removeProject(id) {
      opened.get(id)?.close(); opened.delete(id); openedFiles.delete(id);
      catalog.transaction(() => { catalog.removeProject(id); removePin.run(id); });
      heads.delete(id); failures.delete(id);
      for (const [key, owner] of owners) if (owner === id) owners.delete(key);
    },
    compact: ({ projectId, ...options } = {}) => projectId ? get(projectId, true).compact(options) : catalog.compact(options),
    close() { for (const local of opened.values()) local.close(); opened.clear(); openedFiles.clear(); owners.clear(); heads.clear(); failures.clear(); carryoverWatchers.clear(); catalog.close(); },
  };
  for (const method of projectMethods) api[method] = (id, ...args) => {
    const local = get(id);
    if (local) return local[method](id, ...args);
    if (method === 'unchangedRevisionSpans') return new Map();
    if (method === 'counts') return emptyCounts();
    if (method === 'unitVersion') return 0;
    if (method === 'hasUnits') return false;
    if (method === 'page') return { total: 0, units: [] };
    if (method === 'issuePage') return { total: 0, issues: [] };
    if (method === 'issueSummary') return { total: 0, resolved: 0, information: 0, outstandingTotal: 0, outstanding: 0, wolfEncoding: 0 };
    if (method === 'issueVersion') return 0;
    if (method === 'taskSummaries') return { total: 0, tasks: [] };
    if (method === 'taskStats') return { counts: { total: 0 }, timing: {}, lanes: { adaptation: {}, text: {} } };
    if (method === 'diagnosticStats') return { tasks: { total: 0 }, requests: { total: 0, byRole: {} }, failures: [], batchSize: { byRole: {} } };
    if (method === 'unitProgress') return args[0] === undefined ? [] : undefined;
    return ['units', 'unitsInSyncGroup', 'unitIndex', 'buildSummaries', 'openIssuesByCategory'].includes(method) ? [] : undefined;
  };
  return api;
}
