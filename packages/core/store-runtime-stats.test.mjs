import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './store.mjs';
import { estimateProgress } from './progress.mjs';
import { createProjectViews } from './service/project-views.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-task-stats-'));
  const store = createStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const task = (index, status = 'queued', patch = {}) => ({ id: `task-${index}`, fingerprint: `fingerprint-${index}`,
    role: 'translation', status, unitIds: [`unit-${index}`], ...patch });
  return { root, store, task };
}

test('runtime counts cover the full queue while taskSummaries keeps its small page', async t => {
  const { store, task } = await fixture(t);
  for (let index = 0; index < 25; index++) store.putTask('project', task(index));
  assert.equal(store.taskSummaries('project').tasks.length, 8);
  const stats = store.taskStats('project');
  assert.equal(stats.counts.queued, 25);
  assert.equal(stats.counts.total, 25);
  assert.equal(store.taskStats('project'), stats);
  store.putTask('project', task(0, 'running', { startedAt: '2026-10-23T00:00:00.000Z' }));
  assert.equal(store.taskStats('project').counts.running, 1);
  assert.equal(store.taskStats('project').counts.queued, 24);
});

test('two unchanged 50,000-unit project summaries share one estimate and retain live progress inputs', async t => {
  const { store, task } = await fixture(t);
  const project = { id: 'project', status: 'running' }, settings = { proofreading: true };
  const total = 50_000;
  store.transaction(() => {
    for (let i = 0; i < total; i++) store.putUnit(project.id, { id: String(i), status: i ? 'translated' : 'pending' }, i);
  });
  let traversals = 0, visited = 0;
  const readUnits = store.unitProgress;
  t.mock.method(store, 'unitProgress', (id, key) => {
    const units = readUnits(id, key);
    if (key === undefined) units[Symbol.iterator] = function* () {
      traversals++;
      for (const unit of Array.prototype.values.call(this)) { visited++; yield unit; }
    };
    return units;
  });
  const views = createProjectViews({ projectState: { store, requiredProject: () => project },
    connections: { getSettings: () => settings }, nativeRuntime: {}, slots: { count: 0 }, building: new Map() });
  const read = () => views.detail(project.id, { summaryOnly: true }).progress;
  const first = read();
  assert.equal(first.remaining, 1);
  assert.deepEqual(read(), first);
  assert.deepEqual({ traversals, visited }, { traversals: 1, visited: total });

  t.mock.timers.enable({ apis: ['Date'], now: 60_000 });
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
  store.putTask(project.id, task(0, 'running', { startedAt: 60_000, unitIds: ids,
    commitSummary: { committed: 20, remaining: 0, unitIds: ids }, requestHistory: [{ artifact: { sentAt: 0 }, finishedAt: 60_000 }] }));
  assert.equal(read().etaMs, 3000);
  t.mock.timers.tick(600_000);
  assert.equal(read().etaAt, new Date(Date.now() + 3000).toISOString());
  assert.equal(traversals, 2, 'wall-clock ETA moves without rescanning the units');
  t.mock.timers.tick(1);
  assert.match(read().line, /10 分钟/);
  project.status = 'paused';
  assert.equal(read().etaAt, null);
  project.textRound = { phase: 'scene' };
  assert.equal(read().phaseLabel, '场景校对中');
  delete project.textRound;
  store.putUnit(project.id, { id: '0', status: 'translated' }, 0);
  assert.equal(read().done, total);
  assert.match(read().phaseLabel, /继续校对/);
  settings.proofreading = false;
  assert.match(read().phaseLabel, /可生成成品/);
});

test('timing projection retains actual send intervals but no source or credential material', async t => {
  const { store, task } = await fixture(t);
  store.putTask('project', task(1, 'succeeded', { commitSummary: { committed: 1, remaining: 0 },
    input: [{ source: 'PRIVATE_SOURCE' }], connection: { apiKey: 'PRIVATE_KEY' },
    requestHistory: [{ id: 'request', status: 'received', finishedAt: '2026-10-23T00:01:00.000Z',
      artifact: { sentAt: '2026-10-23T00:00:00.000Z' }, rawUsage: { privateData: 'PRIVATE_USAGE' } }] }));
  const stats = store.taskStats('project');
  assert.deepEqual(stats.timing.translation.unitIds, ['unit-1']);
  assert.deepEqual(stats.timing.translation.intervals, [[Date.parse('2026-10-23T00:00:00.000Z'), Date.parse('2026-10-23T00:01:00.000Z')]]);
  assert.doesNotMatch(JSON.stringify(stats), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(store.diagnosticStats('project')), /PRIVATE_/);
});

test('formal partial receipt credit agrees between warm, reopened and pure progress views', async t => {
  const { root, store, task } = await fixture(t);
  const delivered = Array.from({ length: 40 }, (_, index) => ({ id: `line-${index}`, status: 'translated' }));
  const pending = Array.from({ length: 40 }, (_, index) => ({ id: `remaining-${index}`, status: 'pending' }));
  const receipt = task(1, 'paused', { unitIds: [...delivered, ...pending].map(unit => unit.id),
    commitSummary: { committed: 40, remaining: 40, unitIds: delivered.map(unit => unit.id) },
    requestHistory: [{ artifact: { sentAt: 0 }, finishedAt: 60000 }] });
  store.putTask('project', receipt);
  const warm = store.taskStats('project');
  assert.deepEqual(warm.timing.translation.unitIds, delivered.map(unit => unit.id));
  assert.equal(warm.timing.translation.creditIncomplete, false);
  const pure = estimateProgress([...delivered, ...pending], [receipt]);
  assert.equal(pure.throughput, 40);
  assert.equal(pure.etaMs, 60000);
  const reopened = createStore(root);
  try {
    const cold = reopened.taskStats('project');
    assert.deepEqual(cold, warm, 'SQL and in-memory projections preserve the same receipt');
    assert.equal(estimateProgress([...delivered, ...pending], [], { taskStats: cold }).etaMs, pure.etaMs);
    store.putTask('project', { ...receipt, commitSummary: { committed: 40, remaining: 40 } });
    assert.equal(reopened.taskStats('project').timing.translation.creditIncomplete, true);
    assert.equal(estimateProgress([...delivered, ...pending], [], { taskStats: reopened.taskStats('project') }).etaMs, null);
  } finally { reopened.close(); }
});

test('diagnostics distinguish pre-send replanning, cancellation and failed sent requests', async t => {
  const { store, task } = await fixture(t);
  store.putTask('project', task(1, 'paused', { requestCount: 6, requestHistory: [
    { id: 'stale', status: 'failed', code: 'PRESEND_STALE', requested: 16 },
    { id: 'cancel', status: 'cancelled', requested: 3, transportRequests: 1 },
    { id: 'timeout', status: 'failed', code: 'ETIMEDOUT', category: 'timeout', requested: 2, transportRequests: 1 },
    { id: 'received', status: 'received', requested: 4, transportRequests: 1 },
  ] }));
  const result = store.diagnosticStats('project');
  assert.equal(result.requests.total, 6);
  assert.equal(result.requests.retained, 4);
  assert.equal(result.requests.historyLimited, true);
  assert.deepEqual(result.requests.byRole.translation, { total: 6, retained: 4, received: 1, failed: 1, cancelled: 1,
    presendStale: 1, sent: 3, timeout: 1, formatError: 0, truncated: 0, evidenceQueries: 0 });
  assert.equal(result.batchSize.byRole.translation.mean, 3);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].code, 'ETIMEDOUT');
});

test('rollback, external commits and deletion invalidate derived task statistics', async t => {
  const { root, store, task } = await fixture(t);
  store.putTask('project', task(1));
  assert.equal(store.taskStats('project').counts.queued, 1);
  assert.throws(() => store.transaction(() => { store.putTask('project', task(1, 'running')); throw new Error('rollback'); }), /rollback/);
  assert.equal(store.taskStats('project').counts.running, 0);
  const external = createStore(root);
  try { external.putTask('project', task(2, 'running')); } finally { external.close(); }
  assert.equal(store.taskStats('project').counts.running, 1);
  store.removeProject('project');
  assert.equal(store.taskStats('project').counts.total, 0);
});
