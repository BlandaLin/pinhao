import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dshModelCapacity, dshCompactionConfig, runDshAdaptation, verifiedDshRuntime, DSH_BACKEND_VERSION } from './dsh-runner.mjs';
import { readAdaptationState } from './adaptation.mjs';
import { runAdaptationPool } from './adaptation-pool.mjs';
import { createDshToolBridge } from './dsh-tool-bridge.mjs';
import { createEvidenceStore } from './adaptation/evidence.mjs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from './dsh-tools-plugin/index.mjs';
import fs from 'node:fs/promises';

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const cleanup = (t, root) => t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
async function runnerFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-dsh-contract-')); cleanup(t, root);
  const gameDir = path.join(root, 'game'), workspaceDir = path.join(root, 'work');
  await mkdir(gameDir); await mkdir(workspaceDir); await writeFile(path.join(gameDir, 'story.txt'), 'A complete sentence.');
  const launches = [], sessions = [];
  const session = id => ({ run: async () => ({ events: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'FIXTURE_STOP', message: 'Stop this local contract fixture' } } } }] }) });
  const options = { project: { id: 'project', engine: 'KAG', sourceFingerprint: 'source-identity', workspaceDir: root },
    connection: { baseUrl: 'https://not-used.invalid/v1', model: 'model-a', apiKey: 'local-fixture-only' },
    gameDir, workspaceDir, statePath: path.join(workspaceDir, 'progress.jsonl'), coverage: { needsAdaptation: true },
    requestContext: { adaptationRequestId: 'request' }, lab: { listTools: async () => [], tryRecipes: async () => null },
    dsh: { relayFactory: undefined, harnessFactory: async launch => {
      launches.push(launch);
      return { start: async () => {}, close: async () => {},
        session: id => { sessions.push({ method: 'new', id }); return session(id); },
        resumeSession: async id => { sessions.push({ method: 'resume', id }); return session(id); } };
    }, relayFactory: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'job-token', model: 'model-a', failure: () => null, close: async () => {} }) } };
  return { options, launches, sessions };
}

function memoryRunner(t, f, step = async () => ({})) {
  const originalServer = http.createServer, originalFetch = globalThis.fetch, env = { ...process.env };
  const routes = new Map(), handlers = new Map(), tools = new Map(), views = [];
  let port = 12000, calls = 0, turns = 0, present;
  http.createServer = fn => {
    const s = new EventEmitter(), p = port++; routes.set(p, fn);
    s.listen = (_p, _h, cb) => cb(); s.address = () => ({ port: p });
    s.close = () => {}; s.closeIdleConnections = () => {}; return s;
  };
  syncBuiltinESMExports();
  globalThis.fetch = async (url, init) => new Promise(resolve => {
    const u = new URL(url), input = { url: u.pathname, method: init.method, headers: init.headers,
      async *[Symbol.asyncIterator]() { if (init.body) yield Buffer.from(init.body); } };
    const output = { headersSent: false, destroyed: false,
      writeHead(status) { this.headersSent = true; this.status = status; }, flushHeaders() {}, once() {}, removeListener() {},
      end(body) { const value = JSON.parse(body); if (value.decision) views.push(value.decision);
        resolve(new Response(body, { status: this.status })); } };
    routes.get(Number(u.port))(input, output);
  });
  t.after(() => {
    http.createServer = originalServer; syncBuiltinESMExports(); globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });
  const invoke = (name, args) => tools.get(name).execute(args, { callId: `call-${calls}`, rootCallId: null,
    agent: { id: process.env.PINHAO_DSH_SESSION_ID, session: { seq: calls } } });
  f.options.dsh.relayFactory = async options => {
    present = options.onModelPresented;
    return { baseUrl: 'http://unused', apiKey: 'fake', model: f.options.connection.model, failure: () => null, close: async () => {} };
  };
  f.options.dsh.harnessFactory = async launch => {
    Object.assign(process.env, launch.env);
    const session = { run: async (prompt, { onNotification } = {}) => {
      if (++turns > 45) throw Object.assign(new Error('Synthetic test guard'), { code: 'W02_TEST_GUARD' });
      let interval = {};
      await handlers.get('agent/pre-step')({ agent: { id: launch.env.PINHAO_DSH_SESSION_ID } }, async () => {
        calls++; interval = await step({ calls, invoke, present, prompt, notify: onNotification });
      });
      return { events: [], ...interval };
    } };
    return { start: async () => apply({ tools: { register: tool => tools.set(tool.name, tool) },
      llm: { listProviders: () => [{ id: 'pinhao-relay' }], resolveCallConfig: async () => {} },
      on: (name, handler) => { handlers.set(name, handler); return () => {}; }, effect() {},
      systemPrompt: { section() {} }, compaction: { compactIfNeeded: async () => {} }, provide() {} }),
    session: () => session, resumeSession: async () => session, close: async () => {} };
  };
  return { calls: () => calls, turns: () => turns, views };
}

async function cleanupFixture(t, faults = [], { cancel = false, poison = false, permanent = false, accepted = false } = {}) {
  const f = await runnerFixture(t), counts = {}, stop = new AbortController(), terminalWrites = [];
  let notify, armed = false, poisoned = false, eventWrites = 0, storageFailures = 0;
  if (accepted) {
    await legacyCancelledCheckpoint(f, { accepted: true });
    const state = await readAdaptationState(f.options.statePath); state.candidateId = 'retained-candidate';
    await writeFile(f.options.statePath, JSON.stringify(state));
    f.options.verifyCoverage = async () => ({ needsAdaptation: true });
  }
  const fault = stage => Object.assign(new Error(`Synthetic ${stage} ${f.options.connection.apiKey}`), { code: `${stage.toUpperCase().replaceAll('-', '_')}_FAILED` });
  const attempt = async stage => { counts[stage] = (counts[stage] ?? 0) + 1; if (faults.includes(stage)) throw fault(stage); };
  memoryRunner(t, f, async step => {
    notify = step.notify;
    if (faults.includes('events')) notify({ method: 'session.event', params: { sessionId: 'synthetic', event: { type: 'step/start', seq: 1 } } });
    if (poison) {
      await assert.rejects(step.invoke('run_workspace', { program: 'fake', args: [] }));
    }
    if (cancel) stop.abort(Object.assign(new Error('Synthetic user cancellation'), { code: 'USER_CANCELLED' }));
    return { events: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'MODEL_PRIMARY', message: 'Synthetic primary failure' } } } }] };
  });
  const server = http.createServer;
  http.createServer = fn => { const s = server(fn); s.close = () => {
    counts['server-close'] = (counts['server-close'] ?? 0) + 1;
    if (faults.includes('server-close')) throw fault('server-close');
  }; return s; };
  const rename = fs.rename, append = fs.appendFile, unlink = fs.unlink;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (poison && armed && (permanent || !poisoned) && from === `${f.options.statePath}.pending`) {
      poisoned = true; storageFailures++; throw fault('storage');
    }
    if (from === `${f.options.statePath}.pending`) {
      const snapshot = JSON.parse(await readFile(from, 'utf8'));
      if (snapshot.status !== 'running') terminalWrites.push({ status: snapshot.status, releases: counts['lock-release'] ?? 0,
        lock: await fs.readFile(path.join(f.options.workspaceDir, 'dsh-runtime/runner.lock'), 'utf8').catch(() => null) });
    }
    return rename(from, to);
  });
  t.mock.method(fs, 'appendFile', async (file, ...args) => {
    if (String(file).endsWith(path.join('dsh-runtime', 'events.jsonl'))) {
      eventWrites++; if (faults.includes('events')) throw fault('events');
    }
    return append(file, ...args);
  });
  t.mock.method(fs, 'unlink', async file => {
    if (String(file).endsWith('runner.lock')) await attempt('lock-release');
    return unlink(file);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const factory = f.options.dsh.harnessFactory, relay = f.options.dsh.relayFactory;
  f.options.dsh.harnessFactory = async launch => { const h = await factory(launch); h.close = () => attempt('harness-close'); return h; };
  f.options.dsh.relayFactory = async options => { const r = await relay(options); r.close = () => attempt('relay-close'); return r; };
  f.options.lab.settleWorkspaceRuns = () => attempt('settle');
  const finished = [];
  f.options.onProgress = async progress => {
    if (poison && progress.tool === 'run_workspace' && progress.phase === 'running') armed = true;
    if (progress.phase === 'finished') finished.push(progress);
  };
  async function run(options = {}) {
    let result, error;
    try { result = await runDshAdaptation({ ...f.options, signal: stop.signal, ...options }); }
    catch (caught) { error = caught; }
    return { result, error, state: await readAdaptationState(f.options.statePath) };
  }
  return { f, counts, finished, run, terminalWrites, notify: () => notify, eventWrites: () => eventWrites,
    storageFailures: () => storageFailures, lock: () => path.join(f.options.workspaceDir, 'dsh-runtime/runner.lock'), unlink };
}

for (const stage of ['harness-close', 'server-close', 'settle', 'events', 'relay-close']) {
  test(`W12b: ${stage} failure cannot skip remaining cleanup or the final snapshot`, async t => {
    const c = await cleanupFixture(t, [stage]), { error, state } = await c.run();
    assert.equal(state.status, 'needs-review');
    assert.equal(state.stopReason, stage === 'events' ? 'EVENTS_FAILED' : 'MODEL_PRIMARY');
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause.code, state.stopReason);
    assert.ok(state.cleanupErrors.some(item => item.stage === stage));
    assert.ok(state.cleanupErrors.every(item => !item.message.includes(c.f.options.connection.apiKey)));
    for (const name of ['harness-close', 'server-close', 'settle', 'relay-close', 'lock-release']) assert.equal(c.counts[name], 1, name);
    await assert.rejects(fs.access(c.lock()), { code: 'ENOENT' });
    assert.equal(c.finished.at(-1).status, 'needs-review');
  });
}

test('W12b: combined cleanup failures retain the primary error and every failed stage', async t => {
  const stages = ['harness-close', 'settle', 'relay-close'];
  const c = await cleanupFixture(t, stages), { error, state } = await c.run();
  assert.equal(state.stopReason, 'MODEL_PRIMARY'); assert.equal(error.cause.code, 'MODEL_PRIMARY');
  assert.equal(error.errors[0].code, 'MODEL_PRIMARY');
  assert.deepEqual(state.cleanupErrors.map(item => item.stage), stages);
  for (const stage of stages) assert.ok(error.errors.some(item => item.stage === stage));
});

test('W12b: simultaneous server, harness and event failures are all settled', async t => {
  const stages = ['server-close', 'harness-close', 'settle', 'events', 'relay-close'];
  const c = await cleanupFixture(t, stages), { error, state } = await c.run();
  assert.equal(state.status, 'needs-review'); assert.equal(error.cause.code, 'EVENTS_FAILED');
  assert.deepEqual(new Set(state.cleanupErrors.map(item => item.stage)), new Set(stages));
  for (const stage of stages.filter(item => item !== 'events')) assert.equal(c.counts[stage], 1);
});

for (const closingFails of [false, true]) {
  test(`W12b: a primary hostFailure keeps its semantics when cleanup fails ${closingFails}`, async t => {
    const c = await cleanupFixture(t, closingFails ? ['harness-close'] : []), progress = c.f.options.onProgress;
    const primary = Object.assign(new Error('Synthetic host failure'), { code: 'HOST_PRIMARY', hostFailure: true });
    c.f.options.onProgress = async event => { if (event.phase === 'runtime-ready') throw primary; return progress(event); };
    const { error, state } = await c.run();
    assert.equal(state.stopReason, 'HOST_PRIMARY'); assert.equal(state.error.code, 'HOST_PRIMARY');
    assert.equal(error.hostFailure, true); assert.equal(error.code, 'HOST_PRIMARY');
    assert.equal(closingFails ? error.cause : error, primary);
  });
}

test('W12b: user cancellation survives a cleanup failure without hiding that failure', async t => {
  const c = await cleanupFixture(t, ['harness-close'], { cancel: true }), { error, state } = await c.run();
  assert.equal(state.status, 'cancelled'); assert.equal(state.stopReason, 'cancelled');
  assert.equal(state.error, undefined); assert.equal(error.cause.code, 'USER_CANCELLED');
  assert.ok(state.cleanupErrors.some(item => item.stage === 'harness-close'));
});

test('W12b: successful business work with failed cleanup is not reported as verified', async t => {
  const c = await cleanupFixture(t, ['settle']), { error, state } = await c.run({ coverage: { needsAdaptation: false } });
  assert.ok(error instanceof AggregateError); assert.equal(state.status, 'needs-review');
  assert.equal(state.stopReason, 'DSH_RUNTIME_CLEANUP_FAILED'); assert.equal(state.continuation.action, 'pause');
});

test('W12b: accepted nonempty work and its candidate survive failed cleanup', async t => {
  const c = await cleanupFixture(t, ['harness-close'], { accepted: true }), { state } = await c.run();
  assert.equal(state.status, 'needs-review'); assert.equal(state.candidateId, 'retained-candidate');
  assert.equal(state.acceptedBatches[0].unitCount, 1); assert.equal(state.acceptedReceiptRefs.length, 1);
});

test('W12b: a poisoned ordinary writer cannot prevent one independent final snapshot', async t => {
  const c = await cleanupFixture(t, [], { poison: true }), { error, state } = await c.run();
  assert.equal(state.status, 'needs-review'); assert.equal(state.stopReason, 'STORAGE_FAILED');
  assert.equal(error.cause.code, 'STORAGE_FAILED');
  assert.ok(state.cleanupErrors.some(item => item.stage === 'bridge-flush'));
  assert.ok(state.cleanupErrors.some(item => item.stage === 'bridge-close'));
  assert.ok(Object.keys(state.pendingOperations).length, 'do not clear unknown operations merely to exit');
  assert.equal(c.storageFailures(), 1);
});

test('W12b: permanent final storage failure is explicit and does not prevent lock release', async t => {
  const c = await cleanupFixture(t, [], { poison: true, permanent: true }), { error } = await c.run();
  assert.ok(error instanceof AggregateError);
  assert.ok(error.errors.some(item => item.stage === 'terminal-snapshot' && item.code === 'STORAGE_FAILED'));
  assert.equal(c.finished.length, 0);
  assert.equal(c.storageFailures(), 2, 'one ordinary failure and one independent terminal attempt');
  await assert.rejects(fs.access(c.lock()), { code: 'ENOENT' });
});

test('W12b: lock-release failure updates the final snapshot and clears active-job registration', async t => {
  const faults = ['lock-release'], c = await cleanupFixture(t, faults);
  const { error, state } = await c.run({ coverage: { needsAdaptation: false } });
  assert.ok(error instanceof AggregateError); assert.equal(state.status, 'needs-review');
  assert.ok(state.cleanupErrors.some(item => item.stage === 'lock-release'));
  assert.equal(c.counts['lock-release'], 1);
  assert.equal(error.cleanupDiagnosticsPersisted, true);
  assert.deepEqual(c.terminalWrites.map(item => item.releases), [0, 1]);
  assert.ok(c.terminalWrites[0].lock); assert.equal(c.terminalWrites[1].lock, c.terminalWrites[0].lock);
  await c.unlink(c.lock()); faults.length = 0;
  const resumed = await c.run({ coverage: { needsAdaptation: false } });
  assert.equal(resumed.error, undefined); assert.equal(resumed.result.status, 'verified');
});

test('W12b: the normal terminal snapshot is written before releasing its lock', async t => {
  const c = await cleanupFixture(t); await c.run();
  assert.equal(c.terminalWrites.length, 1); assert.equal(c.terminalWrites[0].releases, 0);
  assert.ok(c.terminalWrites[0].lock); assert.equal(c.counts['lock-release'], 1);
});

for (const ownership of ['released', 'taken', 'unreadable']) for (const cancel of [false, true]) {
  test(`W12b: late release failure cannot overwrite ${ownership} ownership, cancelled ${cancel}`, async t => {
    const c = await cleanupFixture(t, [], { cancel }), unlink = fs.unlink, read = fs.readFile;
    let released = false;
    const next = { format: 'pinhao-adaptation-task-1', id: 'next-execution', status: 'running' };
    t.mock.method(fs, 'unlink', async file => {
      if (file !== c.lock()) return unlink(file);
      await unlink(file); released = true;
      if (ownership !== 'released') await writeFile(file, JSON.stringify({ pid: process.pid + 1, at: 'next-owner' }), { flag: 'wx' });
      await writeFile(c.f.options.statePath, JSON.stringify(next));
      throw Object.assign(new Error('Release completed before a late error'), { code: 'RELEASE_REPORTED_FAILURE' });
    });
    t.mock.method(fs, 'readFile', async (file, ...args) => {
      if (released && ownership === 'unreadable' && file === c.lock()) throw Object.assign(new Error('Ownership is unreadable'), { code: 'OWNERSHIP_UNREADABLE' });
      return read(file, ...args);
    });
    syncBuiltinESMExports();
    const { error, state } = await c.run();
    assert.ok(error instanceof AggregateError); assert.equal(error.cleanupDiagnosticsPersisted, false);
    assert.equal(error.cause.code, cancel ? 'USER_CANCELLED' : 'MODEL_PRIMARY');
    assert.equal(c.terminalWrites.length, 1); assert.equal(c.terminalWrites[0].releases, 0);
    assert.equal(c.terminalWrites[0].status, cancel ? 'cancelled' : 'needs-review');
    assert.deepEqual(state, next); assert.equal(c.counts['lock-release'], 1);
    if (ownership === 'unreadable') assert.ok(error.errors.some(item => item.stage === 'lock-ownership'));
  });
}

test('W12b: late runtime notifications cannot write after the final snapshot', async t => {
  const c = await cleanupFixture(t), { state } = await c.run();
  const frozen = await readFile(c.f.options.statePath);
  c.notify()({ method: 'session.event', params: { sessionId: 'synthetic', event: { type: 'step/start', seq: 99 } } });
  await Promise.resolve();
  assert.equal(c.eventWrites(), 0);
  assert.deepEqual(await readFile(c.f.options.statePath), frozen);
  assert.equal(state.stopReason, 'MODEL_PRIMARY');
});

test('W12b: one job cleanup failure does not stop its active sibling', async t => {
  const c = await cleanupFixture(t, ['harness-close']); let entered, release, siblingCloses = 0;
  const started = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
  const workspaceDir = path.join(c.f.options.workspaceDir, 'sibling'), statePath = path.join(workspaceDir, 'state.json');
  const settled = []; c.f.options.lab.settleWorkspaceRuns = async input => { settled.push(input.workDir); };
  const sibling = runDshAdaptation({ ...c.f.options, project: { ...c.f.options.project, id: 'sibling' }, workspaceDir, statePath,
    dsh: { ...c.f.options.dsh, harnessFactory: async () => ({ start: async () => {}, close: async () => { siblingCloses++; },
      session: () => ({ run: async () => { entered(); await waiting; return { events: [{ type: 'turn/end', data: {
        reason: { kind: 'error', error: { code: 'SIBLING_END', message: 'Synthetic sibling ends' } } } }] }; } }) }) } });
  try {
    await started; const { error } = await c.run(); assert.ok(error instanceof AggregateError);
    assert.equal(siblingCloses, 0); assert.deepEqual(settled, [c.f.options.workspaceDir]);
    assert.equal((await readAdaptationState(statePath)).status, 'running');
  } finally { release(); await sibling; }
  assert.equal((await sibling).stopReason, 'SIBLING_END'); assert.equal(siblingCloses, 1);
});

test('W02: default desktop parameters stop unchanged work without a budget owner', async t => {
  const f = await runnerFixture(t), runtime = memoryRunner(t, f);
  assert.equal(f.options.requestContext.owner, undefined); assert.equal(f.options.controlLimits, undefined);
  const result = await runDshAdaptation(f.options);
  assert.equal(result.stopReason, 'STALLED'); assert.equal(result.continuation.action, 'pause');
  assert.equal(result.status, 'needs-review'); assert.equal(result.state.continuationNeeded, false);
  assert.equal(result.state.control.watch.recovery.startedAtStep, 12);
  assert.equal(result.state.control.watch.lastReviewStep, 12);
  assert.ok(runtime.calls() <= 20);
  assert.equal((await readAdaptationState(f.options.statePath)).stopReason, 'STALLED');
});

test('W02: genuinely new source ranges continue beyond the default review window', async t => {
  const f = await runnerFixture(t); await writeFile(path.join(f.options.gameDir, 'story.txt'), 'A'.repeat(100));
  f.options.lab.readResource = async ({ file, offset = 0, length }) => {
    const bytes = await readFile(path.join(f.options.gameDir, file)), page = bytes.subarray(offset, offset + length);
    return { content: page.toString('utf8'), offset, returnedBytes: page.length, totalBytes: bytes.length, encoding: 'utf8', sourceIndex: 0 };
  };
  const runtime = memoryRunner(t, f, async ({ calls, invoke, present }) => {
    const view = await invoke('read_resource', { root: 'source', file: 'story.txt', offset: calls - 1, length: 1 });
    assert.equal(view.error, undefined, JSON.stringify(view));
    await present({ modelRequestId: `visible-${calls}`, messages: [{ role: 'tool', content: JSON.stringify(view) }] });
    if (calls === 40) return { events: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'PROGRESS_COMPLETE', message: 'End synthetic progressing trace' } } } }] };
    return {};
  });
  const result = await runDshAdaptation(f.options);
  assert.equal(runtime.calls(), 40); assert.equal(result.stopReason, 'PROGRESS_COMPLETE');
  assert.equal(result.state.control.materialSerial, 40);
  assert.equal(runtime.views.some(view => view.action === 'pause'), false);
});

test('W02: stalled work retains a nonempty accepted batch, candidate and receipts', async t => {
  const f = await runnerFixture(t), prior = await legacyCancelledCheckpoint(f, { accepted: true });
  const state = await readAdaptationState(f.options.statePath); state.candidateId = 'retained-candidate';
  await writeFile(f.options.statePath, JSON.stringify(state));
  memoryRunner(t, f); let integrations = 0;
  const result = await runDshAdaptation({ ...f.options, verifyCoverage: async () => ({ needsAdaptation: true }),
    onAcceptedBatch: async () => { integrations++; } });
  assert.equal(result.stopReason, 'STALLED'); assert.equal(integrations, 1); assert.equal(prior.effects(), 1);
  assert.equal(result.candidateId, 'retained-candidate');
  assert.equal(result.partialExtractions[0].units[0].source, 'A complete sentence.');
  assert.equal(result.state.acceptedReceiptRefs.length, 1);
  const saved = await readAdaptationState(f.options.statePath);
  assert.equal(saved.acceptedReceiptRefs[0].id, result.state.acceptedReceiptRefs[0].id);
});

test('W02: wait drains the original in-flight operation before another model step', async t => {
  const f = await runnerFixture(t); let entered, release, effects = 0, pending;
  const started = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
  f.options.lab.runWorkspace = async () => { effects++; entered(); await waiting; return { runId: 'run-owned', status: 'completed' }; };
  const runtime = memoryRunner(t, f, async ({ calls, invoke }) => {
    if (calls === 1) { pending = invoke('run_workspace', { program: 'fake', args: [] }); pending.catch(() => {}); await started; return {}; }
    return { events: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'WAIT_COMPLETE', message: 'Synthetic completion' } } } }] };
  });
  const running = runDshAdaptation(f.options);
  try {
    await started; await delay(30); assert.equal(runtime.calls(), 1);
  } finally { release(); await running; }
  assert.equal((await running).stopReason, 'WAIT_COMPLETE');
  assert.equal(runtime.calls(), 2); assert.equal(effects, 1); await pending;
});

test('W02: wait without any surviving in-flight work pauses rather than spinning', async t => {
  const f = await runnerFixture(t); let effects = 0;
  f.options.onProgress = async progress => {
    if (progress.tool === 'run_workspace' && progress.phase === 'running') throw Object.assign(new Error('Interrupted before execution'), { code: 'PROGRESS_INTERRUPTED' });
  };
  f.options.lab.runWorkspace = async () => { effects++; return { status: 'completed' }; };
  const runtime = memoryRunner(t, f, async ({ calls, invoke }) => {
    if (calls === 1) await assert.rejects(invoke('run_workspace', { program: 'fake', args: [] }), /Interrupted before execution/);
    return {};
  });
  const result = await runDshAdaptation(f.options);
  assert.equal(result.stopReason, 'OPERATION_PENDING'); assert.equal(result.continuation.action, 'pause');
  assert.equal(runtime.calls(), 1); assert.equal(effects, 0);
  assert.ok(Object.keys(result.state.pendingOperations).length);
});

test('W02: cancellation during a wait never starts another runtime turn', async t => {
  const f = await runnerFixture(t), stop = new AbortController(); let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
  f.options.lab.runWorkspace = async () => { entered(); await waiting; return { runId: 'run-owned', status: 'completed' }; };
  const runtime = memoryRunner(t, f, async ({ invoke }) => {
    const pending = invoke('run_workspace', { program: 'fake', args: [] }); pending.catch(() => {});
    await started; return {};
  });
  const running = runDshAdaptation({ ...f.options, signal: stop.signal });
  try { await started; stop.abort(new Error('Cancel original wait')); }
  finally { release(); await running; }
  assert.equal((await running).status, 'cancelled');
  assert.equal(runtime.calls(), 1); assert.equal(runtime.turns(), 1);
});

test('W02: a background process finishes before continuation and its original evidence reaches the prompt', async t => {
  const f = await runnerFixture(t); let entered, release, effects = 0, finished = false, observedPrompt;
  const started = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
  f.options.dsh.initialWaitMs = 0;
  const view = () => ({ runId: 'run-original', status: finished ? 'completed' : 'running', cursor: 0, nextCursor: 0 });
  f.options.lab.runWorkspace = async () => { effects++; return view(); };
  f.options.lab.waitRun = async ({ waitMs }) => {
    if (waitMs) { entered(); await waiting; finished = true; }
    return view();
  };
  f.options.lab.readRun = async () => view();
  const runtime = memoryRunner(t, f, async ({ calls, invoke, prompt }) => {
    if (calls === 1) { await invoke('run_workspace', { program: 'fake', args: [] }); return {}; }
    observedPrompt = prompt;
    return { events: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'BACKGROUND_COMPLETE', message: 'Synthetic completion' } } } }] };
  });
  const running = runDshAdaptation(f.options);
  try { await started; await delay(30); assert.equal(runtime.calls(), 1); }
  finally { release(); await running; }
  assert.equal((await running).stopReason, 'BACKGROUND_COMPLETE');
  assert.equal(effects, 1); assert.equal(runtime.calls(), 2);
  assert.match(observedPrompt, /run-original/); assert.match(observedPrompt, /receipt-/);
});

for (const scenario of ['cancelled', 'truncated']) {
  test(`W02: existing ${scenario} boundary remains authoritative`, async t => {
    const f = await runnerFixture(t), stop = new AbortController();
    memoryRunner(t, f, async () => {
      if (scenario === 'cancelled') stop.abort(new Error('User cancelled synthetic job'));
      return { events: [{ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }] };
    });
    const result = await runDshAdaptation({ ...f.options, signal: stop.signal });
    assert.equal(result.stopReason, scenario === 'cancelled' ? 'cancelled' : 'DSH_OUTPUT_TRUNCATED');
  });
}

async function legacyCancelledCheckpoint(f, { accepted = false } = {}) {
  await runDshAdaptation(f.options);
  const state = await readAdaptationState(f.options.statePath), stop = new AbortController();
  let effects = 0;
  const execute = async () => { effects++; stop.abort(new Error('Synthetic unknown effect')); throw stop.signal.reason; };
  const bridge = await createDshToolBridge({ ...f.options, state, signal: stop.signal,
    binding: { projectId: f.options.project.id, adaptationRequestId: 'request', jobId: 'coordinator',
      jobExecutionId: state.backend.jobExecutionId, sessionId: state.backend.sessionId },
    lab: { ...f.options.lab, listTools: async () => [{ name: 'probe' }], runTool: execute, submitRecipe: execute } });
  let envelope;
  try {
    envelope = await bridge.allocateCall({ toolCallId: 'legacy-cancelled', toolName: accepted ? 'submit_recipe' : 'run_tool',
      arguments: accepted ? { candidateId: 'candidate-1', validationId: 'proof-1', metadata: {} } : { tool: 'probe', args: [] } });
    await assert.rejects(bridge.execute(envelope), /Synthetic unknown effect/);
  } finally { await bridge.close(); }
  const evidence = createEvidenceStore(f.options.workspaceDir), receipts = await evidence.readReceipts({ limit: 100 });
  const cancelled = receipts.records.find(row => row.operationId === envelope.operationId && row.phase === 'cancelled');
  Object.assign(state.dshToolBridge.operations[envelope.operationId], {
    status: 'reconciled', outputEvidenceId: cancelled.outputEvidenceId,
  });
  delete state.pendingOperations[envelope.operationId];
  if (accepted) {
    // Pre-existing synthetic accepted files exercise verification/recovery without publishing hard links.
    const canonicalHash = value => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
      item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort()
        .filter(key => item[key] !== undefined).map(key => [key, item[key]])) : item)).digest('hex');
    const source = 'A complete sentence.';
    const extraction = { workspaceDir: f.options.workspaceDir, units: [{ id: 'neutral-story-1', source,
      kind: 'dialogue', context: { file: 'story.txt' },
      locator: { file: 'story.txt', byteStart: 0, byteEnd: Buffer.byteLength(source) } }], binding: { recipeId: 'recipe-1' } };
    const payload = { schemaVersion: 1, projectId: f.options.project.id, adaptationRequestId: 'request',
      originOwnerId: 'coordinator', assignmentRevision: 0, operationId: envelope.operationId,
      recipeId: 'recipe-1', extractionHash: canonicalHash(extraction) };
    const record = { id: canonicalHash(payload), payload, payloadHash: canonicalHash(payload) };
    const directory = path.join(f.options.project.workspaceDir, 'technical/request/accepted-receipts');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `${payload.extractionHash}.extraction.json`), JSON.stringify(extraction));
    await writeFile(path.join(directory, `${record.id}.receipt.json`), JSON.stringify(record));
  }
  await writeFile(f.options.statePath, JSON.stringify(state));
  return { operationId: envelope.operationId, sessionId: state.backend.sessionId, effects: () => effects };
}

for (const rotate of [false, true]) {
  test(`W01: runner blocks legacy cancelled cache before coverage shortcut and rotation ${rotate}`, async t => {
    const f = await runnerFixture(t), prior = await legacyCancelledCheckpoint(f);
    const result = await runDshAdaptation({ ...f.options, coverage: { needsAdaptation: false },
      ...(rotate ? { connection: { ...f.options.connection, model: 'model-b' } } : {}) });
    assert.equal(result.status, 'needs-review');
    assert.equal(result.stopReason, 'DSH_OPERATION_RECONCILIATION');
    assert.equal(result.state.pendingOperations[prior.operationId].status, 'pending-reconciliation');
    assert.equal(result.state.backend.sessionId, prior.sessionId);
    assert.equal(result.state.backend.transition, undefined);
    assert.equal(f.launches.length, 1); assert.equal(prior.effects(), 1);
  });
}

for (const rotate of [false, true]) {
test(`W01: runner retains accepted legacy cancellation without resubmission across rotation ${rotate}`, async t => {
  const f = await runnerFixture(t), prior = await legacyCancelledCheckpoint(f, { accepted: true });
  let integrated = 0;
  const result = await runDshAdaptation({ ...f.options, coverage: { needsAdaptation: false },
    ...(rotate ? { connection: { ...f.options.connection, model: 'model-b' } } : {}),
    onAcceptedBatch: async () => { integrated++; } });
  assert.equal(result.status, 'verified');
  assert.equal(integrated, 1); assert.equal(prior.effects(), 1);
  assert.equal(f.launches.length, 1);
  assert.equal(result.extractions.length, 1);
  assert.equal(result.extractions[0].binding.recipeId, 'recipe-1');
  assert.equal(result.units.length, 1);
  assert.equal(result.units[0].source, 'A complete sentence.');
  assert.deepEqual(result.units[0].locator, { file: 'story.txt', byteStart: 0, byteEnd: 20 });
  assert.deepEqual(result.state.pendingOperations, {});
  assert.equal(result.state.backend.sessionId === prior.sessionId, !rotate);
});
}

test('model capacity is explicit or labelled conservative, never an assumed one-million-token model', () => {
  assert.deepEqual(dshModelCapacity({}), { contextWindow: 32768, maxTokens: 4096,
    capacitySource: { contextWindow: 'conservative-default', maxOutputTokens: 'conservative-default' } });
  const configured = dshModelCapacity({ contextWindow: 1048576, maxOutputTokens: 65536 });
  assert.equal(configured.maxTokens, 65536); assert.equal(configured.contextWindow, 1048576);
  assert.equal(configured.capacitySource.maxOutputTokens, 'configured');
  assert.throws(() => dshModelCapacity({ contextWindow: 2048, maxOutputTokens: 4096 }), { code: 'TECHNICAL_CONFIGURATION_ERROR' });
  assert.throws(() => dshModelCapacity({ maxOutputTokens: 1 }), { code: 'TECHNICAL_CONFIGURATION_ERROR' });
});

test('default compaction reserves output plus SDK headroom without a negative pressure budget', () => {
  const capacity = dshModelCapacity({});
  const config = dshCompactionConfig(capacity);
  assert.equal(config.headroomTokens, 4096);
  assert.ok(capacity.contextWindow - capacity.maxTokens - config.headroomTokens > 0);
  assert.throws(() => dshCompactionConfig({ contextWindow: 8192, maxTokens: 4096 }), { code: 'TECHNICAL_CONFIGURATION_ERROR' });
});

test('same model resumes; changed model creates an explicit execution without losing candidate or accepted state', async t => {
  const f = await runnerFixture(t);
  await runDshAdaptation(f.options);
  let saved = await readAdaptationState(f.options.statePath);
  const first = saved.backend.sessionId;
  // A durable SDK session has actually begun in this saved business checkpoint.
  saved.backend.sessionStarted = true;
  saved.candidateId = 'candidate-retained'; saved.validationId = 'validation-retained';
  await writeFile(f.options.statePath, JSON.stringify(saved));
  await runDshAdaptation(f.options);
  assert.equal(f.sessions.at(-1).method, 'resume'); assert.equal(f.sessions.at(-1).id, first);
  const changed = await runDshAdaptation({ ...f.options, connection: { ...f.options.connection, model: 'model-b', contextWindow: 64000, maxOutputTokens: 12000 } });
  assert.equal(changed.stopReason, 'FIXTURE_STOP');
  saved = await readAdaptationState(f.options.statePath);
  assert.equal(f.sessions.at(-1).method, 'new'); assert.notEqual(saved.backend.sessionId, first);
  assert.equal(saved.candidateId, 'candidate-retained'); assert.equal(saved.validationId, 'validation-retained');
  assert.equal(saved.backend.transition.previousSessionId, first);
  assert.equal(JSON.parse(await readFile(saved.backend.transition.archive, 'utf8')).backend.sessionId, first);
  assert.equal(f.launches.at(-1).model, 'model-b'); assert.equal(f.launches.at(-1).maxTokens, 12000);
  assert.equal(f.launches.at(-1).env.PINHAO_DSH_CONTEXT_WINDOW, '64000');
  const patch = JSON.parse(await readFile(f.launches.at(-1).patches.at(-1), 'utf8'));
  assert.equal(patch.find(row => row.id === 'compaction-basic').config.maxTokens, 8192);
  const frozen = await readFile(f.options.statePath);
  await assert.rejects(runDshAdaptation({ ...f.options, project: { ...f.options.project, sourceFingerprint: 'different-source' } }), { code: 'DSH_SESSION_SOURCE_CHANGED' });
  assert.deepEqual(await readFile(f.options.statePath), frozen);
});

test('a legacy checkpoint migrates explicitly and keeps its old evidence rather than asking users to delete it', async t => {
  const f = await runnerFixture(t);
  const identity = hash(['project', 'request', f.options.gameDir, null]);
  await writeFile(f.options.statePath, JSON.stringify({ format: 'pinhao-adaptation-task-1', id: 'legacy-state', identity,
    createdAt: '2026-01-01T00:00:00Z', attempts: 2, executionWindow: 1, events: [], failures: {}, messages: [{ role: 'user', content: 'Old model history' }], candidateId: 'legacy-candidate' }));
  await runDshAdaptation(f.options);
  const saved = await readAdaptationState(f.options.statePath);
  assert.equal(saved.backend.name, 'dsh'); assert.equal(saved.backend.transition.reason, 'legacy-runtime-upgrade');
  assert.equal(saved.candidateId, 'legacy-candidate'); assert.equal(saved.messages, undefined);
  const old = JSON.parse(await readFile(saved.backend.transition.archive, 'utf8'));
  assert.equal(old.messages[0].content, 'Old model history');
  assert.equal(old.identity, identity);
});

test('a blocked non-first job preserves all host requirement identities in pool progress', async () => {
  const progress = [];
  const result = await runAdaptationPool({ jobs: [{ id: 'first', files: null }, { id: 'second', files: null }], concurrency: 2,
    coverage: { needsAdaptation: true }, onProgress: p => { progress.push(p); },
    run: async ({ requestContext }) => requestContext.jobId === 'first' ? { status: 'resolved' } : {
      status: 'needs-review', stopReason: 'HOST_VERIFICATION_BLOCKED', stopReasonCode: 'HOST_VERIFICATION_BLOCKED',
      candidateId: 'candidate-2', validationId: 'validation-2', blockedNeeds: [
        { requirementRef: 'requirement-2', kind: 'FORMAT_UNSUPPORTED', satisfiedBy: null },
        { requirementRef: 'prior-requirement', kind: 'FORMAT_UNSUPPORTED', satisfiedBy: null, candidateId: 'prior-candidate', validationId: 'prior-validation' },
      ] },
    requestContext: { adaptationRequestId: 'request' } });
  assert.equal(result.blockedNeeds[0].jobId, 'second'); assert.equal(result.blockedNeeds[0].candidateId, 'candidate-2');
  assert.equal(result.blockedNeeds[1].candidateId, 'prior-candidate'); assert.equal(result.blockedNeeds[1].validationId, 'prior-validation');
  assert.equal(progress.at(-1).stopReasonCode, 'HOST_VERIFICATION_BLOCKED');
  assert.equal(progress.at(-1).jobs.find(row => row.id === 'second').validationId, 'validation-2');
});

test('runtime lifecycle cache reuses unchanged identity and rechecks changed entry bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-runtime-identity-')); cleanup(t, root);
  await mkdir(path.join(root, 'node'));
  const files = { 'node/node.exe': 'fixture node bytes', 'sdk.js': 'export const sdk=1', 'runtime.js': 'export const runtime=1', 'provider.js': 'export const provider=1' };
  const node = { schema: 'pinhao-managed-node-1', platform: process.platform, arch: process.arch, sha256: hash(files['node/node.exe']) };
  files['node/provenance.json'] = JSON.stringify(node);
  for (const [file, content] of Object.entries(files)) await writeFile(path.join(root, file), content);
  const provenance = { schema: 'pinhao-dsh-runtime-1', commit: DSH_BACKEND_VERSION, nodeExecutable: 'node/node.exe', nodeProvenance: 'node/provenance.json',
    sdkEntry: 'sdk.js', runtimeEntry: 'runtime.js', modelProviderEntry: 'provider.js', files: Object.entries(files).map(([file, value]) => ({ path: file, sha256: hash(value) })) };
  await writeFile(path.join(root, 'pinhao-runtime-provenance.json'), JSON.stringify(provenance));
  const first = await verifiedDshRuntime({ sourceRoot: root });
  assert.equal(await verifiedDshRuntime({ sourceRoot: root }), first);
  await writeFile(path.join(root, 'sdk.js'), 'export const sdk="changed longer bytes"');
  await assert.rejects(verifiedDshRuntime({ sourceRoot: root }), { code: 'DSH_RUNTIME_PROVENANCE' });
});
