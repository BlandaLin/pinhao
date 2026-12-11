import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { translationTaskCredit } from './progress.mjs';
import { runTextRequestBudget } from './provider.mjs';
import { emptyTextEvidenceQuality, mergeTextRequest, summarizeTextRequests, textRequestAwaiting, textSendStopReason,
  TEXT_SEND_BUDGET_VERSION, validLegacyTextSendPlan } from './usage.mjs';
import { summarizeReviewCoverage } from './completion-report.mjs';
import { isAutomationProtected } from './review-contract.mjs';
import { mergeReviewPage } from './review-round.mjs';

const sceneReceiptFields = ['input', 'reviewReadIds', 'reviewPageReceipts', 'legacyReviewedUnitIds',
  'promptVersion', 'targetLanguage', 'candidateReadBindings', 'reviewScenePages', 'reviewPage', 'logicalStepId', 'textBudgetVersion'];

// 这些表达式文本必须与 units_projection 索引定义逐字一致，SQLite 才能把它们当作索引列求值
// （表达式索引按 SQL 文本匹配），从而把状态筛选、计数和轻量投影变成只读索引的覆盖扫描。
const JSON_STATUS = "json_extract(body,'$.status')";
const JSON_KIND = "json_extract(body,'$.kind')";
const JSON_REVISION = "json_extract(body,'$.revision')";
const JSON_SOURCE_HASH = "json_extract(body,'$.sourceHash')";
const JSON_REVIEW_STATUS = "json_extract(body,'$.review.status')";
const JSON_SYNC_GROUP = "json_extract(body,'$.context.syncGroup')";
// Compare decoded strings byte-for-byte, numbers as doubles, and keep absent and JSON null distinct.
const issueKey = (json, path) => `CASE json_type(${json},'${path}')
  WHEN 'text' THEN CAST(json_extract(${json},'${path}') AS BLOB)
  WHEN 'integer' THEN CAST(json_extract(${json},'${path}') AS REAL)
  WHEN 'real' THEN json_extract(${json},'${path}') ELSE ${json}->'${path}' END`;
const issueFields = ['category', 'message', 'unitId', 'taskId'];
const issueColumn = field => issueKey('body', `$.${field}`);
const issueMatch = (field, parameter) => `${issueColumn(field)} IS ${issueKey(parameter, '$')}`;
const issueTruthy = field => `(COALESCE(json_extract(body,'$.${field}'),'') NOT IN ('',0))`;
const ISSUE_RESOLVED = issueTruthy('resolvedAt');
const ISSUE_WOLF = issueTruthy('wolfEncoding');
const ISSUE_INFO = `(json_extract(body,'$.severity') IS 'info')`;
const issueFilters = {
  outstanding: `${ISSUE_RESOLVED}=0 AND ${ISSUE_INFO}=0 AND ${ISSUE_WOLF}=0`,
  information: `${ISSUE_RESOLVED}=0 AND ${ISSUE_INFO}=1`,
  resolved: `${ISSUE_RESOLVED}=1`,
  'wolf-encoding': `${ISSUE_RESOLVED}=0 AND ${ISSUE_WOLF}=1`,
};
const issueScopeFields = ['unitId', 'revision', 'sourceHash', 'sourceFingerprint'];
const issueStringSet = parameter => `SELECT CAST(value AS BLOB) FROM json_each(${parameter})`;
const countProjection = ({ status, reviewStatus } = {}) => ({
  proofread: Number(status === 'proofread' && reviewStatus !== 'needs_evidence'),
  translated: Number(status === 'translated' || status === 'proofread' && reviewStatus === 'needs_evidence'),
  skipped: Number(status === 'skipped'), pending: Number(status === 'pending'), needsEvidence: Number(reviewStatus === 'needs_evidence'),
});

const taskProjection = task => ({ id: task.id, role: task.role, kind: task.kind, status: task.status,
  unitIds: task.unitIds ?? [], startedAt: task.startedAt, finishedAt: task.finishedAt,
  commitSummary: task.commitSummary && { committed: task.commitSummary.committed, remaining: task.commitSummary.remaining,
    unitIds: task.commitSummary.unitIds, creditIncomplete: task.commitSummary.creditIncomplete },
  requestCount: task.requestCount ?? task.requestHistory?.length ?? 0,
  requests: (task.requestHistory ?? []).map(request => ({ id: request.id, status: request.status, code: request.code,
    category: request.category, requested: request.requested, evidenceQuery: request.evidenceQuery,
    finishReason: request.finishReason,
    transportRequests: request.transportRequests, startedAt: request.startedAt, finishedAt: request.finishedAt,
    sentAt: request.artifact?.sentAt, responseAt: request.artifact?.responseAt })) });
const taskCounts = rows => {
  const counts = { total: 0, queued: 0, running: 0, paused: 0, succeeded: 0, skipped: 0, cancelled: 0 };
  for (const row of rows) { counts.total++; counts[row.status] = (counts[row.status] ?? 0) + 1; }
  return counts;
};
const epoch = value => typeof value === 'number' ? value : Date.parse(value);
const resourceKeys = new Set(['inventory', 'coverage']);
const projectParts = value => [false, true].map(resources => Object.fromEntries(
  Object.entries(value).filter(([key]) => resourceKeys.has(key) === resources)));
const projectSelect = 'SELECT p.body,r.body AS resources FROM projects p LEFT JOIN project_resources r ON r.id=p.id';
const projectRecord = row => row && ({ ...JSON.parse(row.body), ...JSON.parse(row.resources ?? '{}') });
export const readProjectRecord = (db, id) => projectRecord(db.prepare(`${projectSelect} WHERE p.id=?`).get(id));

function runtimeStats(rows) {
  const timing = { translation: { unitIds: [], intervals: [], creditIncomplete: false }, proofreading: { unitIds: [], intervals: [] } };
  let latestRunningAt;
  for (const row of rows) {
    if (row.status === 'running' && Number.isFinite(epoch(row.startedAt))) latestRunningAt = Math.max(latestRunningAt ?? 0, epoch(row.startedAt));
    const target = row.kind === 'glossary' ? undefined : timing[row.role];
    if (!target) continue;
    if (row.role === 'translation') {
      const credit = translationTaskCredit(row);
      target.unitIds.push(...credit.unitIds);
      target.creditIncomplete ||= credit.incomplete;
    } else if (row.status === 'succeeded') target.unitIds.push(...row.unitIds);
    for (const request of row.requests) {
      const start = epoch(request.sentAt), end = epoch(request.finishedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) target.intervals.push([start, end]);
    }
  }
  for (const value of Object.values(timing)) value.unitIds = [...new Set(value.unitIds)];
  return { counts: taskCounts(rows), timing, latestRunningAt, lanes: {
    adaptation: taskCounts(rows.filter(row => row.kind === 'adaptation')),
    text: taskCounts(rows.filter(row => ['translation', 'proofreading'].includes(row.role))),
  } };
}

function diagnosticStats(rows) {
  const byRole = {}, failures = new Map(), batches = {};
  for (const row of rows) {
    const role = row.kind === 'glossary' ? 'glossary' : row.role;
    const group = byRole[role] ??= { total: 0, retained: 0, received: 0, failed: 0, cancelled: 0,
      presendStale: 0, sent: 0, timeout: 0, formatError: 0, truncated: 0, evidenceQueries: 0 };
    group.total += row.requestCount;
    for (const request of row.requests) {
      group.retained++;
      if (request.status === 'received') group.received++;
      else if (request.status === 'cancelled') group.cancelled++;
      else if (request.status === 'failed' && request.code !== 'PRESEND_STALE') group.failed++;
      if (request.code === 'PRESEND_STALE') group.presendStale++;
      if (request.sentAt || request.transportRequests > 0) {
        group.sent++;
        if (Number.isFinite(request.requested) && request.requested > 0) (batches[role] ??= []).push(request.requested);
      }
      if (request.category === 'timeout' || ['ETIMEDOUT', 'TECHNICAL_REQUEST_TIMEOUT'].includes(request.code)) group.timeout++;
      if (request.category === 'response_structure' || ['INVALID_RESPONSE', 'INVALID_REVIEW'].includes(request.code)) group.formatError++;
      if (request.category === 'output_truncated' || request.finishReason === 'length') group.truncated++;
      if (request.evidenceQuery) group.evidenceQueries++;
      if (request.status === 'failed' && request.code !== 'PRESEND_STALE') {
        const item = { role, kind: row.kind ?? null, code: request.code ?? null, category: request.category ?? null };
        const key = JSON.stringify(item), previous = failures.get(key);
        failures.set(key, { ...item, count: (previous?.count ?? 0) + 1 });
      }
    }
  }
  const distributions = Object.fromEntries(Object.entries(batches).map(([role, sizes]) => {
    const sorted = sizes.sort((a, b) => a - b), distribution = {};
    for (const size of sorted) distribution[size] = (distribution[size] ?? 0) + 1;
    return [role, { n: sorted.length, mean: Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)),
      median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1), distribution }];
  }));
  const total = Object.values(byRole).reduce((sum, value) => sum + value.total, 0);
  const retained = Object.values(byRole).reduce((sum, value) => sum + value.retained, 0);
  return { tasks: taskCounts(rows), requests: { total, retained, historyLimited: retained < total, byRole },
    failures: [...failures.values()], batchSize: { basis: 'sent-targets-retained-history', byRole: distributions } };
}

export function createStore(dataDir, { fileName = 'pinhao.sqlite', expectedProjectId } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, fileName), { timeout: 5000 });
  try {
  // Registered work must prove its identity before schema setup can alter an existing file.
  if (expectedProjectId !== undefined) {
    try {
      const row = db.prepare('SELECT body FROM projects WHERE id=?').get(expectedProjectId);
      if (!row || JSON.parse(row.body).id !== expectedProjectId) throw new Error('工程身份与登记记录不一致');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_resources'").get()) {
        const resources = db.prepare('SELECT body FROM project_resources WHERE id=?').get(expectedProjectId);
        if (resources) JSON.parse(resources.body);
      }
    } catch (cause) { throw Object.assign(new Error(`工程数据库无法读取或身份不符：${cause.message}`, { cause }), { code: 'PROJECT_DATABASE_INVALID' }); }
  }
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS units (project_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project_id,id));
    CREATE INDEX IF NOT EXISTS units_project_position ON units(project_id,position);
    CREATE INDEX IF NOT EXISTS units_project_sync_group ON units(project_id,${JSON_SYNC_GROUP},position) WHERE ${JSON_SYNC_GROUP} IS NOT NULL;
    CREATE TABLE IF NOT EXISTS revisions (project_id TEXT NOT NULL, unit_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project_id,unit_id,revision));
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS tasks_fingerprint ON tasks(project_id,fingerprint);
    CREATE INDEX IF NOT EXISTS tasks_status_project ON tasks(json_extract(body,'$.status'),project_id);
    CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);
    CREATE INDEX IF NOT EXISTS tasks_project_review_round ON tasks(project_id,json_extract(body,'$.reviewRoundId'));
    CREATE INDEX IF NOT EXISTS tasks_project_text_owner ON tasks(project_id,json_extract(body,'$.logicalStepId'),
      json_extract(body,'$.reviewRoundId'),json_extract(body,'$.textBudgetVersion'))
      WHERE json_extract(body,'$.logicalStepId') IS NOT NULL AND json_extract(body,'$.parentLogicalStepId') IS NULL;
    CREATE TABLE IF NOT EXISTS issues (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS issues_duplicate ON issues(project_id,${issueFields.map(issueColumn).join(',')});
    CREATE INDEX IF NOT EXISTS issues_project ON issues(project_id);
    CREATE INDEX IF NOT EXISTS issues_project_unit ON issues(project_id,${issueColumn('unitId')});
    CREATE TABLE IF NOT EXISTS builds (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS imports (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS acceptance_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS acceptance_pending ON acceptance_receipts(project_id,json_extract(body,'$.status'));
  `);
  if (fileName === 'pinhao.sqlite') db.exec(`
    CREATE TABLE IF NOT EXISTS version_carryover_decisions (
      project_id TEXT NOT NULL, unit_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(project_id, id)
    );
    CREATE INDEX IF NOT EXISTS version_carryover_decisions_unit ON version_carryover_decisions(project_id, unit_id);
    CREATE TABLE IF NOT EXISTS text_request_ledger (
      project_id TEXT NOT NULL, request_id TEXT NOT NULL, logical_id TEXT, body TEXT NOT NULL, awaiting INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS text_request_ledger_logical ON text_request_ledger(project_id, logical_id);
    CREATE INDEX IF NOT EXISTS text_request_ledger_parent ON text_request_ledger(project_id,json_extract(body,'$.parentLogicalStepId'));
    CREATE TABLE IF NOT EXISTS text_send_budgets (
      project_id TEXT NOT NULL, logical_id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(project_id, logical_id)
    );
  `);
  if (fileName === 'pinhao.sqlite') {
    const hasAwaiting = () => db.prepare('PRAGMA table_info(text_request_ledger)').all().some(column => column.name === 'awaiting');
    if (!hasAwaiting()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!hasAwaiting()) {
          db.exec('ALTER TABLE text_request_ledger ADD COLUMN awaiting INTEGER NOT NULL DEFAULT 0');
          const update = db.prepare('UPDATE text_request_ledger SET awaiting=1 WHERE rowid=?');
          for (const row of db.prepare('SELECT rowid,body FROM text_request_ledger').iterate()) {
            if (textRequestAwaiting(JSON.parse(row.body))) update.run(row.rowid);
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    db.exec('CREATE INDEX IF NOT EXISTS text_request_ledger_awaiting ON text_request_ledger(project_id) WHERE awaiting=1');
  }
  // Cold extraction facts have one owner in the same database; progress never rewrites them.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_resources'").get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS project_resources(id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,body TEXT NOT NULL)');
      for (const row of db.prepare('SELECT id,body FROM projects').all()) {
        const [header, resources] = projectParts(JSON.parse(row.body));
        if (!Object.keys(resources).length) continue;
        db.prepare('INSERT INTO project_resources(id,body) VALUES(?,?)').run(row.id, JSON.stringify(resources));
        db.prepare('UPDATE projects SET body=? WHERE id=?').run(JSON.stringify(header), row.id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
  }
  // 覆盖索引即迁移：状态/kind/修订/原文哈希从 body 抽成索引键，不需要新表、回填或触发器，
  // 旧库打开后自动建一次（21243 行约 70 ms），派生数据不会与实际行漂移。
  // 建索引失败（磁盘不足、库被占）时只是退回旧执行计划：查询与结果完全一致，仅速度变慢，下次打开重试。
  let projectionReady;
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS units_projection ON units(project_id,${JSON_STATUS},position,${JSON_KIND},${JSON_REVISION},${JSON_SOURCE_HASH},id)`);
    projectionReady = true;
  } catch { projectionReady = undefined; /* 派生索引缺失不影响正确性，首次查询时再探测一次 */ }
  const statements = new Map();
  const prepare = sql => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  const parse = (rows) => rows.map((r) => JSON.parse(r.body));
  // 索引是否可用只探测一次：缺失时 unitIndex 不带 INDEXED BY，退回旧计划但结果一致。
  const haveProjection = () => {
    projectionReady ??= Boolean(prepare("SELECT 1 AS found FROM sqlite_master WHERE type='index' AND name='units_projection'").get());
    return projectionReady;
  };
  const buildProjection = `json_patch('{}',json_object(
    'id',id,'path',json_extract(body,'$.path'),'createdAt',json_extract(body,'$.createdAt'),
    'changed',json_extract(body,'$.changed'),'checks',json_extract(body,'$.checks'),
    'launchPath',json_extract(body,'$.launchPath'),'launchArgs',json_extract(body,'$.launchArgs'),
    'wolfExportDecisions',json_extract(body,'$.wolfExportDecisions'),'assistance',json_extract(body,'$.assistance')))`;
  const countCache = new Map(), versions = new Map(), unitChanges = new Map(), taskViews = new Map();
  const reviewCoverageCache = new Map(), issueSummaries = new Map();
  const unitChangeFloor = 4096, unitChangeCeiling = 65536;
  // 变更日志上限随项目规模缩放（约两个整轮）。21k 单元的整轮改动不再溢出成
  // unitChangesSince()=null，调用方因此不必回落全量 store.units()（22 MB / 约 160 ms 一次）。
  // 只读计数缓存、不额外查库：缓存未建立时退回 4096，与旧行为一致，不会引入新的 COUNT 查询。
  const journalLimit = id => Math.min(unitChangeCeiling, Math.max(unitChangeFloor, (countCache.get(id)?.total ?? 0) * 2));
  let serial = 0, externalEpoch = 0;
  let dataVersion = prepare('PRAGMA data_version').get().data_version;
  let transactionChanges;
  const versionKey = (table, id) => JSON.stringify([table, id]);
  const syncExternal = () => {
    const next = prepare('PRAGMA data_version').get().data_version;
    if (next !== dataVersion) {
      dataVersion = next; externalEpoch = ++serial;
      countCache.clear(); versions.clear(); unitChanges.clear(); taskViews.clear();
    }
  };
  const touch = (table, id) => {
    const key = versionKey(table, id);
    versions.set(key, ++serial);
    transactionChanges?.add(key);
  };
  const issueVersion = id => {
    syncExternal();
    return versions.get(versionKey('projectIssues', id)) ?? externalEpoch;
  };
  const issueSummary = projectId => {
    const version = issueVersion(projectId);
    const cached = issueSummaries.get(projectId);
    if (cached?.version === version) return cached.summary;
    const row = prepare(`SELECT COUNT(*) AS total, SUM(${ISSUE_RESOLVED}) AS resolved,
      SUM(${ISSUE_RESOLVED}=0 AND ${ISSUE_INFO}=1) AS information,
      SUM(${ISSUE_RESOLVED}=0 AND ${ISSUE_INFO}=0) AS outstandingTotal,
      SUM(${ISSUE_RESOLVED}=0 AND ${ISSUE_INFO}=0 AND ${ISSUE_WOLF}=0) AS outstanding,
      SUM(${ISSUE_RESOLVED}=0 AND ${ISSUE_WOLF}=1) AS wolfEncoding
      FROM issues WHERE project_id=?`).get(projectId);
    const summary = Object.fromEntries(Object.entries(row).map(([key, count]) => [key, count ?? 0]));
    issueSummaries.set(projectId, { version, summary });
    return summary;
  };
  const issuePage = (projectId, { offset, limit, filter, ...scope }) => {
    const group = Object.hasOwn(issueFilters, filter) ? filter : undefined;
    const filters = group ? [issueFilters[group]] : [];
    const fields = issueScopeFields.filter(field => scope[field] !== undefined);
    const params = { $project: projectId };
    for (const field of fields) {
      const parameter = `$${field}`;
      filters.push(issueMatch(field, parameter));
      params[parameter] = JSON.stringify(scope[field]);
    }
    const where = ['project_id=$project', ...filters].join(' AND ');
    const summaryKey = group === 'wolf-encoding' ? 'wolfEncoding' : group ?? 'total';
    const total = fields.length
      ? prepare(`SELECT COUNT(*) AS total FROM issues WHERE ${where}`).get(params).total
      : issueSummary(projectId)[summaryKey];
    if (offset >= total) return { total, issues: [] };
    const rows = prepare(`SELECT body FROM issues WHERE ${where} ORDER BY rowid LIMIT $limit OFFSET $offset`)
      .all({ ...params, $limit: limit, $offset: offset });
    return { total, issues: parse(rows) };
  };
  const counts = (id, { reviewCoverage = false } = {}) => {
    syncExternal();
    if (!countCache.has(id)) {
      // Review questions affect the display projection only; persisted task states still own scheduling.
      const row = prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN ${JSON_STATUS}='proofread' AND COALESCE(${JSON_REVIEW_STATUS},'')<>'needs_evidence' THEN 1 ELSE 0 END) AS proofread,
        SUM(CASE WHEN ${JSON_STATUS}='translated' OR (${JSON_STATUS}='proofread' AND ${JSON_REVIEW_STATUS}='needs_evidence') THEN 1 ELSE 0 END) AS translated,
        SUM(CASE WHEN ${JSON_STATUS}='skipped' THEN 1 ELSE 0 END) AS skipped,
        SUM(CASE WHEN ${JSON_STATUS}='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN ${JSON_REVIEW_STATUS}='needs_evidence' THEN 1 ELSE 0 END) AS needsEvidence
        FROM units WHERE project_id=?`).get(id);
      countCache.set(id, { total: row.total, proofread: row.proofread ?? 0, translated: row.translated ?? 0, skipped: row.skipped ?? 0,
        pending: row.pending ?? 0, needsEvidence: row.needsEvidence ?? 0 });
    }
    const { pending, ...result } = countCache.get(id);
    if (reviewCoverage) {
      const version = versions.get(versionKey('units', id)) ?? externalEpoch;
      if (reviewCoverageCache.get(id)?.version !== version) {
        const units = parse(prepare(`SELECT json_object('id', id, 'status', ${JSON_STATUS},
          'revision', ${JSON_REVISION}, 'sourceHash', ${JSON_SOURCE_HASH},
          'locked', json_extract(body,'$.locked'), 'manualLock', json_extract(body,'$.manualLock'),
          'confirmation', json_extract(body,'$.confirmation'), 'review', json_object('status', ${JSON_REVIEW_STATUS}),
          'reviewCoverage', json_extract(body,'$.reviewCoverage')) AS body
          FROM units WHERE project_id=? AND (${JSON_STATUS}='proofread' OR ${JSON_REVIEW_STATUS}='needs_evidence'
          OR json_extract(body,'$.reviewCoverage') IS NOT NULL OR json_type(body,'$.locked') NOT IN ('false','null')
          OR json_type(body,'$.manualLock') NOT IN ('false','null') OR json_extract(body,'$.confirmation') IS NOT NULL)`).all(id));
        reviewCoverageCache.set(id, { version, counts: summarizeReviewCoverage(units) });
      }
      result.reviewCoverage = { ...reviewCoverageCache.get(id).counts };
    }
    return result;
  };
  const one = (table, id) => {
    if (table === 'projects') return projectRecord(prepare(`${projectSelect} WHERE p.id=?`).get(id));
    const row = prepare(`SELECT body FROM ${table} WHERE id=?`).get(id);
    return row ? JSON.parse(row.body) : undefined;
  };
  const projectWrite = action => {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT project_write' : 'BEGIN IMMEDIATE');
    try { const result = action(); db.exec(nested ? 'RELEASE project_write' : 'COMMIT'); return result; }
    catch (error) {
      db.exec(nested ? 'ROLLBACK TO project_write; RELEASE project_write' : 'ROLLBACK');
      throw error;
    }
  };
  const put = (table, value, projectId) => {
    if (table === 'projects') projectWrite(() => {
      const [header, resources] = projectParts(value);
      prepare('INSERT INTO projects(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(value.id, JSON.stringify(header));
      prepare('INSERT INTO project_resources(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(value.id, JSON.stringify(resources));
    });
    else if (projectId) prepare(`INSERT INTO ${table}(id,project_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, projectId, JSON.stringify(value));
    else prepare(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, JSON.stringify(value));
    touch(table, value.id);
    if (table === 'tasks') taskViews.clear();
    if (table === 'issues') touch('projectIssues', projectId);
  };
  const patchBody = (table, id, patch) => {
    const set = [], remove = [];
    for (const [key, value] of Object.entries(patch)) {
      const pointer = '$.' + JSON.stringify(key), encoded = JSON.stringify(value);
      if (encoded === undefined) remove.push(pointer);
      else set.push(pointer, encoded);
    }
    if (!set.length && !remove.length) return { changes: 0 };
    let body = set.length ? `json_set(body,${Array.from({ length: set.length / 2 }, () => '?,json(?)').join(',')})` : 'body';
    if (remove.length) body = `json_remove(${body},${remove.map(() => '?').join(',')})`;
    return prepare(`UPDATE ${table} SET body=${body} WHERE id=?`).run(...set, ...remove, id);
  };
  const patchProject = (id, patch) => {
    syncExternal();
    const [header, resources] = projectParts(patch);
    if (!Object.keys(resources).length) {
      const result = patchBody('projects', id, header);
      if (result.changes) touch('projects', id);
      return result;
    }
    const result = projectWrite(() => {
      if (!prepare('SELECT 1 FROM projects WHERE id=?').get(id)) return { changes: 0 };
      patchBody('projects', id, header);
      prepare("INSERT INTO project_resources(id,body) VALUES(?,'{}') ON CONFLICT(id) DO NOTHING").run(id);
      return patchBody('project_resources', id, resources);
    });
    if (result.changes) touch('projects', id);
    return result;
  };
  const projectedTasks = projectId => {
    syncExternal();
    if (!taskViews.has(projectId)) {
      const rows = parse(prepare(`SELECT json_object('id',id,'role',json_extract(body,'$.role'),
        'kind',json_extract(body,'$.kind'),'status',json_extract(body,'$.status'),
        'unitIds',json_extract(body,'$.unitIds'),'commitSummary',json_extract(body,'$.commitSummary'),'startedAt',json_extract(body,'$.startedAt'),
        'finishedAt',json_extract(body,'$.finishedAt'),'requestCount',json_extract(body,'$.requestCount'),
        'requestHistory',json(COALESCE((SELECT json_group_array(json_object(
          'id',json_extract(r.value,'$.id'),'status',json_extract(r.value,'$.status'),'code',json_extract(r.value,'$.code'),
          'category',json_extract(r.value,'$.category'),'requested',json_extract(r.value,'$.requested'),
          'evidenceQuery',json_extract(r.value,'$.evidenceQuery'),'transportRequests',json_extract(r.value,'$.transportRequests'),
          'finishReason',json_extract(r.value,'$.finishReason'),
          'startedAt',json_extract(r.value,'$.startedAt'),'finishedAt',json_extract(r.value,'$.finishedAt'),
          'artifact',json_object('sentAt',json_extract(r.value,'$.artifact.sentAt'),'responseAt',json_extract(r.value,'$.artifact.responseAt'))))
          FROM json_each(tasks.body,'$.requestHistory') r),'[]'))) AS body
        FROM tasks WHERE project_id=? ORDER BY rowid`).all(projectId));
      taskViews.set(projectId, { rows: new Map(rows.map(row => [row.id, taskProjection(row)])) });
    }
    return taskViews.get(projectId);
  };
  const textRequestRows = (projectId, logicalStepId, awaitingOnly = false) => {
    if (awaitingOnly) {
      const open = 'SELECT body FROM text_request_ledger INDEXED BY text_request_ledger_awaiting WHERE project_id=? AND awaiting=1';
      return parse(logicalStepId === undefined ? prepare(`${open} ORDER BY rowid`).all(projectId)
        : prepare(`${open} AND (logical_id=? OR json_extract(body,'$.parentLogicalStepId')=?) ORDER BY rowid`).all(projectId, logicalStepId, logicalStepId));
    }
    if (logicalStepId === undefined) return parse(prepare('SELECT body FROM text_request_ledger WHERE project_id=? ORDER BY rowid').all(projectId));
    return parse(prepare(`SELECT body FROM (
      SELECT rowid,body FROM text_request_ledger WHERE project_id=? AND logical_id=?
      UNION ALL SELECT rowid,body FROM text_request_ledger WHERE project_id=?
        AND json_extract(body,'$.parentLogicalStepId')=? AND logical_id IS NOT ?
    ) ORDER BY rowid`).all(projectId, logicalStepId, projectId, logicalStepId, logicalStepId));
  };
  const textTaskBinding = (projectId, taskId) => taskId ? prepare(`SELECT
    json_extract(body,'$.logicalStepId') AS logicalStepId, json_extract(body,'$.parentLogicalStepId') AS parentLogicalStepId,
    json_extract(body,'$.parentLogicalStepIds') AS parentLogicalStepIds,
    json_extract(body,'$.reviewRoundId') AS reviewRoundId, json_extract(body,'$.textBudgetVersion') AS textBudgetVersion
    FROM tasks WHERE project_id=? AND id=?`).get(projectId, taskId) : undefined;
  const loadTextSendPlan = (projectId, logicalId) => {
    const row = prepare('SELECT body FROM text_send_budgets WHERE project_id=? AND logical_id=?').get(projectId, logicalId ?? null);
    return row && JSON.parse(row.body);
  };
  const textSendParents = (projectId, owner) => prepare(`SELECT DISTINCT json_extract(body,'$.reviewRoundId') AS roundId,
      json_extract(body,'$.textBudgetVersion') AS version, json_type(body,'$.reviewScenePages')='array' AS layout
      FROM tasks INDEXED BY tasks_project_text_owner WHERE project_id=? AND json_extract(body,'$.logicalStepId')=?
        AND json_extract(body,'$.logicalStepId') IS NOT NULL AND json_extract(body,'$.parentLogicalStepId') IS NULL`).all(projectId, owner);
  const validTextSendOwner = (projectId, task, owner) => {
    const plan = loadTextSendPlan(projectId, owner);
    if (plan !== undefined) return plan && validLegacyTextSendPlan(plan, task?.reviewRoundId);
    if (task?.textBudgetVersion != null && (task.textBudgetVersion !== TEXT_SEND_BUDGET_VERSION || !task.reviewRoundId)) return false;
    if (!task?.parentLogicalStepId) return true;
    if (!task.reviewRoundId || task.logicalStepId === owner) return false;
    const parents = textSendParents(projectId, owner);
    return parents.length > 0 && parents.every(parent => parent.roundId === task.reviewRoundId && parent.version === TEXT_SEND_BUDGET_VERSION);
  };
  const textSendOwners = (projectId, task, owner) => {
    if (!validTextSendOwner(projectId, task, owner)) return;
    if (task?.parentLogicalStepIds == null) return [owner];
    const parents = JSON.parse(task.parentLogicalStepIds);
    if (!task.reviewRoundId || !Array.isArray(parents) || parents.length < 2
      || new Set(parents).size !== parents.length || !parents.includes(owner)) return;
    for (const id of parents) {
      if (typeof id !== 'string' || !id) return;
      const records = textSendParents(projectId, id);
      const plan = loadTextSendPlan(projectId, id);
      if (!records.some(record => record.layout)
        || records.some(record => record.roundId !== task.reviewRoundId || record.version != null && record.version !== TEXT_SEND_BUDGET_VERSION)
        || plan !== undefined && (!plan || !validLegacyTextSendPlan(plan, task.reviewRoundId))) return;
    }
    return parents;
  };
  const loadTextRequest = (projectId, requestId) => {
    const row = prepare('SELECT body FROM text_request_ledger WHERE project_id=? AND request_id=?').get(projectId, requestId);
    return row && JSON.parse(row.body);
  };
  const overlappingTextSend = (projectId, owners, { requestId, stage, role, targetUnitIds }) => {
    const targets = new Set(targetUnitIds);
    return textRequestRows(projectId, undefined, true).some(entry => {
      if (entry.requestId === requestId) return false;
      const sameOwner = owners.some(owner => owner !== undefined && (entry.logicalStepId === owner || entry.parentLogicalStepId === owner));
      const sameStage = targets.size && (stage ?? role) && (entry.stage === (stage ?? role)
        || entry.stage == null && (entry.role == null || entry.role === (role ?? stage)));
      const owned = entry.targetUnitIds;
      return (sameOwner || sameStage) && (!Array.isArray(owned) || !owned.length || !targets.size || owned.some(id => targets.has(id)));
    });
  };
  // The index is a projection of the request body, updated with the same ledger write.
  const writeTextRequest = (projectId, entry) => prepare(`INSERT INTO text_request_ledger(project_id,request_id,logical_id,body,awaiting)
    VALUES(?,?,?,?,?) ON CONFLICT(project_id,request_id) DO UPDATE SET logical_id=excluded.logical_id,body=excluded.body,awaiting=excluded.awaiting
    WHERE body<>excluded.body OR awaiting<>excluded.awaiting`).run(projectId, entry.requestId, entry.logicalStepId ?? null, JSON.stringify(entry),
    Number(textRequestAwaiting(entry)));
  const observeTextRequest = (projectId, patch, binding) => {
    const prior = loadTextRequest(projectId, patch.requestId);
    const task = binding ?? textTaskBinding(projectId, patch.taskId ?? prior?.taskId);
    const entry = mergeTextRequest(prior, { ...patch, projectId, taskId: prior?.taskId ?? patch.taskId,
      logicalStepId: prior?.logicalStepId ?? patch.logicalStepId ?? task?.logicalStepId,
      parentLogicalStepId: prior?.parentLogicalStepId ?? task?.parentLogicalStepId ?? patch.parentLogicalStepId,
      reviewRoundId: prior?.reviewRoundId ?? task?.reviewRoundId ?? patch.reviewRoundId,
      role: prior?.role ?? patch.role, stage: prior?.stage ?? patch.stage, targetUnitIds: prior?.targetUnitIds ?? patch.targetUnitIds });
    writeTextRequest(projectId, entry);
    return entry;
  };
  const textEvidenceQuality = new Map();
  return {
    db, one, put, patchProject, counts,
    carryoverDecisions(projectId, unitId) {
      return parse(unitId === undefined
        ? prepare('SELECT body FROM version_carryover_decisions WHERE project_id=? ORDER BY rowid').all(projectId)
        : prepare('SELECT body FROM version_carryover_decisions WHERE project_id=? AND unit_id=? ORDER BY rowid').all(projectId, unitId));
    },
    putCarryoverDecision: (projectId, decision) => prepare('INSERT INTO version_carryover_decisions(project_id,unit_id,id,body) VALUES(?,?,?,?)')
      .run(projectId, decision.unitId, decision.id, JSON.stringify(decision)),
    reserveTextSend(projectId, { budget, reservation, ...intent }) {
      return projectWrite(() => {
        const { requestId, logicalStepId, taskId } = intent;
        const prior = loadTextRequest(projectId, requestId);
        const task = textTaskBinding(projectId, taskId);
        const owner = task?.parentLogicalStepId ?? logicalStepId;
        const owners = textSendOwners(projectId, task, owner);
        if ([prior?.logicalStepId, task?.logicalStepId].some(id => id && id !== logicalStepId)
            || prior?.taskId && prior.taskId !== taskId
            || prior?.logicalStepId && (prior.parentLogicalStepId ?? prior.logicalStepId) !== owner
            || prior?.reviewRoundId && prior.reviewRoundId !== task?.reviewRoundId
            || !owners) return { ok: false, reason: 'text-request-binding-mismatch' };
        const saved = prepare("SELECT body->'$.runConfig.textRequestBudget' AS budget FROM projects WHERE id=?").get(projectId)?.budget;
        let configured;
        try { configured = runTextRequestBudget(budget, saved == null ? undefined : JSON.parse(saved)); }
        catch (error) { return { ok: false, reason: error.stopReason ?? 'text-budget-invalid' }; }
        const checkLimits = configured.maxActualSends !== undefined || configured.maxTokens !== undefined || configured.maxCost !== undefined
          || intent.evidenceContinuation && configured.maxEvidenceContinuations !== undefined;
        const usage = !checkLimits ? [] : owners.length === 1 ? textRequestRows(projectId, owner)
          : [...new Map(owners.flatMap(id => textRequestRows(projectId, id)).map(entry => [entry.requestId, entry])).values()];
        const reason = overlappingTextSend(projectId, owners, intent) ? 'text-target-awaiting'
          : textSendStopReason(usage, prior, { ...intent, budget: configured, reservation })
            ?? (prior && textRequestAwaiting(prior) ? 'text-target-awaiting' : undefined);
        if (reason) return { ok: false, reason };
        observeTextRequest(projectId, { ...intent, reservation, intent: true }, task);
        return { ok: true };
      });
    },
    observeTextRequest: (projectId, patch) => projectWrite(() => observeTextRequest(projectId, patch)),
    backfillTextRequests(projectId, { entries, ...quality }) {
      projectWrite(() => {
        for (const entry of entries) {
          if (entry.projectId !== projectId) continue;
          const existing = loadTextRequest(projectId, entry.requestId);
          // A preflight journal is written before admission. When live SQLite survived, it
          // proves whether that index got a reservation. Artifact-only recovery stays pending.
          const sends = existing ? Object.fromEntries(Object.entries(entry.sends ?? {})
            .filter(([index, send]) => !send.journalOnly || existing.sends?.[index])) : entry.sends;
          const task = textTaskBinding(projectId, entry.taskId);
          const logicalStepId = entry.logicalStepId ?? (task ? task.logicalStepId ?? entry.taskId : undefined);
          observeTextRequest(projectId, { ...entry, logicalStepId, sends }, task);
        }
      });
      textEvidenceQuality.set(projectId, { ...emptyTextEvidenceQuality(), ...quality });
    },
    textRequestUsage: (projectId, logicalStepId) => ({ ...summarizeTextRequests(textRequestRows(projectId, logicalStepId)),
      ...(textEvidenceQuality.get(projectId) ?? emptyTextEvidenceQuality()) }),
    textRequestEntries: projectId => textRequestRows(projectId),
    textRequestAwaiting: (projectId, logicalStepId) => textRequestRows(projectId, logicalStepId, true),
    acknowledgeTextRequests(projectId, requestIds = []) {
      const ids = new Set(Array.isArray(requestIds) ? requestIds.filter(id => typeof id === 'string' && id) : []);
      if (!ids.size) return 0;
      let count = 0;
      projectWrite(() => {
        const acknowledgedAt = new Date().toISOString();
        for (const entry of textRequestRows(projectId, undefined, true)) {
          if (!ids.has(entry.requestId)) continue;
          writeTextRequest(projectId, { ...entry, userAcknowledged: true, userAcknowledgedAt: acknowledgedAt });
          count++;
        }
      });
      return count;
    },
    rowVersion: (table, id) => { syncExternal(); return versions.get(versionKey(table, id)) ?? externalEpoch; },
    unitVersion: id => { syncExternal(); return versions.get(versionKey('units', id)) ?? externalEpoch; },
    unitChangesSince: (id, version) => {
      syncExternal();
      const current = versions.get(versionKey('units', id)) ?? externalEpoch;
      if (version === current) return [];
      const journal = unitChanges.get(id);
      if (!journal || version < journal.floor || version > current) return null;
      return [...journal.changed].filter(([, updated]) => updated > version).map(([unitId]) => unitId);
    },
    hasUnits: id => { syncExternal(); return countCache.has(id) ? countCache.get(id).total > 0 : Boolean(prepare('SELECT 1 FROM units WHERE project_id=? LIMIT 1').get(id)); },
    ids: table => prepare(`SELECT id FROM ${table} ORDER BY rowid DESC`).all().map(row => row.id),
    removeProject: (projectId) => {
      syncExternal();
      for (const table of ['units', 'revisions', 'tasks', 'issues', 'builds', 'imports', 'acceptance_receipts']) prepare(`DELETE FROM ${table} WHERE project_id=?`).run(projectId);
      if (fileName === 'pinhao.sqlite') for (const table of ['text_request_ledger', 'text_send_budgets', 'version_carryover_decisions']) prepare(`DELETE FROM ${table} WHERE project_id=?`).run(projectId);
      textEvidenceQuality.delete(projectId);
      prepare('DELETE FROM projects WHERE id=?').run(projectId);
      countCache.delete(projectId);
      unitChanges.delete(projectId);
      taskViews.delete(projectId);
      touch('units', projectId); touch('projects', projectId); touch('projectIssues', projectId);
    },
    removeBuild: (projectId, id) => prepare('DELETE FROM builds WHERE project_id=? AND id=?').run(projectId, id),
    all: (table, projectId) => table === 'projects' ? prepare(`${projectSelect} ORDER BY p.rowid DESC`).all().map(projectRecord)
      : parse(projectId ? prepare(`SELECT body FROM ${table} WHERE project_id=? ORDER BY rowid`).all(projectId) : prepare(`SELECT body FROM ${table} ORDER BY rowid DESC`).all()),
    issueVersion, issueSummary, issuePage,
    openIssuesByCategory: (projectId, categories, unitIds) => {
      if (!categories.length || unitIds?.length === 0) return [];
      const scoped = unitIds?.every(id => typeof id === 'string');
      const rows = parse(prepare(`SELECT body FROM issues ${scoped ? 'INDEXED BY issues_project_unit' : 'INDEXED BY issues_duplicate'}
        WHERE project_id=$project AND ${ISSUE_RESOLVED}=0 AND ${issueColumn('category')} IN (${issueStringSet('$categories')})
        ${scoped ? `AND ${issueColumn('unitId')} IN (${issueStringSet('$units')})` : ''} ORDER BY rowid`)
        .all({ $project: projectId, $categories: JSON.stringify(categories), ...(scoped ? { $units: JSON.stringify(unitIds) } : {}) }));
      return unitIds && !scoped ? rows.filter(row => unitIds.includes(row.unitId)) : rows;
    },
    findIssue: (projectId, keys) => {
      const filters = issueFields.map(field => issueMatch(field, `$${field}`));
      const params = Object.fromEntries(issueFields.map(field => [`$${field}`, JSON.stringify(keys[field]) ?? null]));
      const row = prepare(`SELECT body FROM issues WHERE project_id=$project AND ${filters.join(' AND ')} ORDER BY rowid LIMIT 1`)
        .get({ $project: projectId, ...params });
      return row ? JSON.parse(row.body) : undefined;
    },
    tasks: (projectId, { statuses, reviewRoundId, sceneResultsOnly = false } = {}) => {
      if (statuses?.length === 0) return [];
      const clauses = [], args = [];
      if (projectId) { clauses.push('project_id=?'); args.push(projectId); }
      if (reviewRoundId) { clauses.push("json_extract(body,'$.reviewRoundId')=?"); args.push(reviewRoundId); }
      if (sceneResultsOnly) clauses.push("json_extract(body,'$.reviewStage')='scene'");
      if (statuses) { clauses.push(`json_extract(body,'$.status') IN (${statuses.map(() => '?').join(',')})`); args.push(...statuses); }
      const projection = sceneResultsOnly ? `json_object('id',id,'projectId',project_id,'status',json_extract(body,'$.status'),
        'reviewRoundId',json_extract(body,'$.reviewRoundId'),'reviewStage',json_extract(body,'$.reviewStage'),
        'reviewScopeId',json_extract(body,'$.reviewScopeId'),'reviewScopeVersion',json_extract(body,'$.reviewScopeVersion'),
         'unitIds',json_extract(body,'$.unitIds'),'candidateRecords',json_extract(body,'$.candidateRecords'),
         'reviewedUnitIds',json_extract(body,'$.reviewedUnitIds'),
         'reviewCandidate',json_object('reviewedIds',json_extract(body,'$.reviewCandidate.reviewedIds')),
         ${sceneReceiptFields.map(field => `'${field}',json_extract(body,'$.${field}')`).join(',')}) AS body` : 'body';
      const tasks = parse(prepare(`SELECT ${projection} FROM tasks${reviewRoundId ? ' INDEXED BY tasks_project_review_round' : statuses ? ' INDEXED BY tasks_status_project' : ''}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY rowid${projectId ? '' : ' DESC'}`).all(...args));
      if (sceneResultsOnly) for (const task of tasks) for (const field of sceneReceiptFields) if (task[field] === null) delete task[field];
      return tasks;
    },
    taskByFingerprint: (projectId, fingerprint) => {
      const row = prepare('SELECT body FROM tasks WHERE project_id=? AND fingerprint=?').get(projectId, fingerprint);
      return row ? JSON.parse(row.body) : undefined;
    },
    taskOrder: id => prepare('SELECT rowid FROM tasks WHERE id=?').get(id)?.rowid,
    taskStats: projectId => {
      const cached = projectedTasks(projectId);
      return cached.runtime ??= runtimeStats([...cached.rows.values()]);
    },
    diagnosticStats: projectId => {
      const cached = projectedTasks(projectId);
      return cached.diagnostic ??= diagnosticStats([...cached.rows.values()]);
    },
    taskSummaries: (projectId, { limit = 8 } = {}) => ({
      total: prepare('SELECT COUNT(*) AS total FROM tasks WHERE project_id=?').get(projectId).total,
      tasks: parse(prepare(`SELECT json_patch(json_object(
        'id',id,'role',json_extract(body,'$.role'),'kind',json_extract(body,'$.kind'),'status',json_extract(body,'$.status'),
        'unitIds',json_extract(body,'$.unitIds'),'attempts',json_extract(body,'$.attempts')),
        json_patch(CASE WHEN COALESCE(json_extract(body,'$.error'),'')<>'' THEN json_object('error',json_extract(body,'$.error')) ELSE '{}' END,
        CASE WHEN json_extract(body,'$.status') IN ('running','paused') AND json_array_length(body,'$.requestHistory')>0
          THEN json_object('progress',json_object(
            'receivedCharacters',COALESCE(json_extract(body,'$.requestHistory[#-1].receivedCharacters'),0),
            'textCharacters',json_extract(body,'$.requestHistory[#-1].textCharacters'),
            'reasoningCharacters',json_extract(body,'$.requestHistory[#-1].reasoningCharacters'),
            'checkpointed',COALESCE(json_array_length(body,'$.candidateRecords'),0),
            'requested',COALESCE(NULLIF(json_array_length(body,'$.unitIds'),0),json_array_length(body,'$.input'))))
          ELSE '{}' END)) AS body
        FROM tasks WHERE project_id=? ORDER BY rowid DESC LIMIT ?`).all(projectId, limit)).reverse(),
    }),
    buildSummaries: projectId => parse(prepare(`SELECT ${buildProjection} AS body FROM builds WHERE project_id=? ORDER BY rowid`).all(projectId)),
    latestBuild: (projectId, { summaryOnly = false } = {}) => {
      const row = prepare(`SELECT ${summaryOnly ? `${buildProjection} AS body` : 'body'} FROM builds WHERE project_id=? ORDER BY rowid DESC LIMIT 1`).get(projectId);
      return row ? JSON.parse(row.body) : undefined;
    },
    units: (id) => parse(prepare('SELECT body FROM units WHERE project_id=? ORDER BY position').all(id)),
    unitsInSyncGroup: (id, group) => ['string', 'number', 'boolean'].includes(typeof group)
      ? parse(prepare(`SELECT body FROM units WHERE project_id=? AND ${JSON_SYNC_GROUP}=json_extract(?,'$') ORDER BY position`).all(id, JSON.stringify(group)))
        .filter(unit => unit.context?.syncGroup === group)
      : [],
    unitProgress: (projectId, unitId) => {
      const sql = `SELECT id,CASE WHEN ${JSON_STATUS}='proofread' AND ${JSON_REVIEW_STATUS}='needs_evidence'
        THEN 'translated' ELSE ${JSON_STATUS} END AS status FROM units WHERE project_id=?`;
      const project = row => row && ({ id: row.id, status: row.status ?? undefined });
      return unitId === undefined ? prepare(`${sql} ORDER BY position`).all(projectId).map(project)
        : project(prepare(`${sql} AND id=?`).get(projectId, unitId));
    },
    // 轻量投影：只从 units_projection 覆盖索引取规划所需字段，完全不读 body（unit body 中 context 占 67.8%）。
    // 返回 [{ id, status, kind, revision, sourceHash, position }]，按 position 升序，缺失字段按 JSON.parse 口径为 undefined。
    // statuses 传字符串或数组；空数组返回 []；limit 传负数表示不限制。
    // 强制 INDEXED BY：不加时规划器为省排序会改用 units_project_position 并整行回表（同数据 41 ms → 9.9 ms）。
    unitIndex: (projectId, { statuses, limit = -1, offset = 0 } = {}) => {
      syncExternal();
      const wanted = typeof statuses === 'string' ? [statuses] : statuses;
      if (wanted && !wanted.length) return [];
      const clauses = ['project_id=?'], args = [projectId];
      if (wanted?.length) { clauses.push(`${JSON_STATUS} IN (${wanted.map(() => '?').join(',')})`); args.push(...wanted); }
      return prepare(`SELECT id,${JSON_STATUS} AS status,${JSON_KIND} AS kind,${JSON_REVISION} AS revision,${JSON_SOURCE_HASH} AS sourceHash,position
        FROM units${haveProjection() ? ' INDEXED BY units_projection' : ''} WHERE ${clauses.join(' AND ')} ORDER BY position LIMIT ? OFFSET ?`).all(...args, limit, offset)
        .map(row => ({ id: row.id, status: row.status ?? undefined, kind: row.kind ?? undefined, revision: row.revision ?? undefined, sourceHash: row.sourceHash ?? undefined, position: row.position }));
    },
    page: (id, { offset, limit, search, filter }) => {
      const clauses = ['project_id=?'];
      const args = [id];
      if (search) { clauses.push(`(instr(lower(json_extract(body,'$.source')),lower(?))>0 OR instr(lower(json_extract(body,'$.translation')),lower(?))>0 OR instr(lower(json_extract(body,'$.notes')),lower(?))>0 OR instr(id,?)>0)`); args.push(search, search, search, search); }
      if (filter && filter !== 'all') {
        if (filter === 'changed') clauses.push(`json_extract(body,'$.translation')<>json_extract(body,'$.source')`);
        else if (filter === 'untranslated') clauses.push(`json_extract(body,'$.status') IN ('pending','skipped')`);
        else if (filter === 'needs_evidence') clauses.push(`${JSON_REVIEW_STATUS}='needs_evidence'`);
        else if (filter === 'proofread') clauses.push(`${JSON_STATUS}='proofread' AND COALESCE(${JSON_REVIEW_STATUS},'')<>'needs_evidence'`);
        else if (filter === 'translated') clauses.push(`(${JSON_STATUS}='translated' OR (${JSON_STATUS}='proofread' AND ${JSON_REVIEW_STATUS}='needs_evidence'))`);
        else { clauses.push(`json_extract(body,'$.status')=?`); args.push(filter); }
      }
      const where = clauses.join(' AND ');
      let total;
      if (!search && (!filter || ['all', 'pending', 'translated', 'proofread', 'skipped', 'untranslated', 'needs_evidence'].includes(filter))) {
        counts(id);
        const current = countCache.get(id);
        total = filter === 'untranslated' ? current.pending + current.skipped : current[!filter || filter === 'all' ? 'total' : filter === 'needs_evidence' ? 'needsEvidence' : filter];
      } else total = prepare(`SELECT COUNT(*) AS total FROM units WHERE ${where}`).get(...args).total;
      const units = total === 0 ? [] : parse(prepare(`SELECT body FROM units WHERE ${where} ORDER BY position LIMIT ? OFFSET ?`).all(...args, limit, offset));
      return { total, units };
    },
    unit: (projectId, id) => { const row = prepare('SELECT body FROM units WHERE project_id=? AND id=?').get(projectId, id); return row ? JSON.parse(row.body) : undefined; },
    putUnit: (projectId, unit, position = 0) => {
      syncExternal();
      const previousVersion = versions.get(versionKey('units', projectId)) ?? externalEpoch;
      const cached = countCache.get(projectId);
      const previous = cached ? prepare(`SELECT ${JSON_STATUS} AS status,${JSON_REVIEW_STATUS} AS reviewStatus FROM units WHERE project_id=? AND id=?`).get(projectId, unit.id) : undefined;
      const result = prepare('INSERT INTO units(project_id,id,position,body) VALUES(?,?,?,?) ON CONFLICT(project_id,id) DO UPDATE SET body=excluded.body').run(projectId, unit.id, position, JSON.stringify(unit));
      if (cached) {
        if (!previous) cached.total++;
        const before = countProjection(previous), after = countProjection({ status: unit.status, reviewStatus: unit.review?.status });
        for (const key of Object.keys(after)) cached[key] += after[key] - before[key];
      }
      touch('units', projectId);
      let journal = unitChanges.get(projectId);
      if (!journal) { journal = { floor: previousVersion, changed: new Map() }; unitChanges.set(projectId, journal); }
      journal.changed.delete(unit.id);
      journal.changed.set(unit.id, serial);
      if (journal.changed.size > journalLimit(projectId)) {
        const [oldestId, oldestVersion] = journal.changed.entries().next().value;
        journal.changed.delete(oldestId); journal.floor = oldestVersion;
      }
      return result;
    },
    unchangedRevisionSpans(projectId, units) {
      // Follow only consecutive equal revisions. A missing revision or a change
      // followed by a revert must break the evidence chain.
      const rows = prepare(`WITH RECURSIVE span(id, revision, material) AS (
        SELECT value->>'id', value->>'revision', value FROM json_each(?)
        UNION ALL
        SELECT span.id, r.revision, span.material FROM span
        JOIN revisions r ON r.project_id=? AND r.unit_id=span.id AND r.revision=span.revision-1
        WHERE r.revision>=0 AND r.body->>'sourceHash' IS span.material->>'sourceHash'
          AND r.body->>'translation' IS span.material->>'translation'
          AND json_type(r.body,'$.sourceHash') IS json_type(span.material,'$.sourceHash')
          AND json_type(r.body,'$.translation') IS json_type(span.material,'$.translation')
      ) SELECT id, min(revision) AS first, max(revision) AS last FROM span GROUP BY id`)
        .all(JSON.stringify(units.map(({ id, revision, sourceHash, translation }) => ({ id, revision, sourceHash, translation }))), projectId);
      return new Map(rows.map(({ id, first, last }) => [id, { first, last }]));
    },
    revision: (projectId, id, revision) => { const row = prepare('SELECT body FROM revisions WHERE project_id=? AND unit_id=? AND revision=?').get(projectId, id, revision); return row ? JSON.parse(row.body) : undefined; },
    addRevision: (projectId, unit) => prepare('INSERT INTO revisions(project_id,unit_id,revision,body) VALUES(?,?,?,?)').run(projectId, unit.id, unit.revision,
      JSON.stringify({ translation: unit.translation, notes: unit.notes, sourceHash: unit.sourceHash, confirmation: unit.confirmation?.carryover })),
    putTask: (projectId, task) => {
      syncExternal();
      const result = prepare('INSERT INTO tasks(id,project_id,fingerprint,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,body=excluded.body').run(task.id, projectId, task.fingerprint, JSON.stringify(task));
      const cached = taskViews.get(projectId);
      if (cached) {
        const projected = taskProjection(task);
        if (JSON.stringify(cached.rows.get(task.id)) !== JSON.stringify(projected)) {
          cached.rows.set(task.id, projected); cached.runtime = undefined; cached.diagnostic = undefined;
        }
      }
      return result;
    },
    putReviewPage(projectId, task, receipt, assertFresh) {
      const write = () => {
        const previous = this.one('tasks', task.id);
        const pointer = this.one('projects', projectId)?.textRound;
        if (!previous || previous.projectId !== projectId || previous.reviewRoundId !== receipt.roundId
          || previous.reviewScopeVersion !== receipt.scopeVersion) {
          throw Object.assign(new Error('校对页所属范围已更新'), { code: 'PRESEND_STALE' });
        }
        const merged = mergeReviewPage(previous, task, receipt);
        if (merged === previous) return previous;
        if (['stale', 'cancelled'].includes(previous.status) || pointer?.id !== receipt.roundId || pointer.phase !== previous.reviewStage)
          throw Object.assign(new Error('校对页所属范围已更新'), { code: 'PRESEND_STALE' });
        assertFresh?.();
        if (receipt.targets.some(({ id, sourceHash, revision }) => {
          const unit = this.unit(projectId, id);
          return !unit || unit.sourceHash !== sourceHash || unit.revision !== revision || isAutomationProtected(unit);
        })) throw Object.assign(new Error('校对页目标已更新'), { code: 'PRESEND_STALE' });
        this.putTask(projectId, merged);
        return merged;
      };
      return transactionChanges ? write() : this.transaction(write);
    },
    transaction: (fn) => {
      db.exec('BEGIN IMMEDIATE'); transactionChanges = new Set();
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) {
        db.exec('ROLLBACK'); countCache.clear(); taskViews.clear();
        for (const key of transactionChanges) {
          versions.set(key, ++serial);
          const [table, id] = JSON.parse(key);
          if (table === 'units') unitChanges.delete(id);
        }
        throw error;
      } finally { transactionChanges = undefined; }
    },
    // 维护入口，不在热路径调用：删除项目只做 DELETE，612 MB 空洞要靠这里回收。
    // mode='full' 执行 VACUUM（整库重写，需与库同量级的临时空间，必须由调用方在空闲时、库外无事务时触发）；
    compact: ({ mode = 'full' } = {}) => {
      syncExternal();
      if (transactionChanges) throw new Error('compact() 不能在事务中执行');
      try { prepare('PRAGMA wal_checkpoint(PASSIVE)').get(); } catch { /* 有读者时退化为不检查点，不影响压缩本身 */ }
      const freelist = () => prepare('PRAGMA freelist_count').get().freelist_count;
      const before = freelist();
      if (mode === 'full') db.exec('VACUUM');
      else throw new Error(`未知的压缩模式：${mode}`);
      countCache.clear();
      return { mode, freelistBefore: before, freelistAfter: freelist() };
    },
    close: () => { countCache.clear(); versions.clear(); unitChanges.clear(); taskViews.clear(); statements.clear(); db.close(); },
  };
  } catch (error) { if (db.isOpen) db.close(); throw error; }
}
