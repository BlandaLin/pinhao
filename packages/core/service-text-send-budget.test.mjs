import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { sdkProvider } from './provider.mjs';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';
import { assertProjectDidNotStop } from './service-test-status.mjs';
import { createNetworkFixture } from '../../apps/desktop/electron/tests/fixtures/network-fixture.mjs';

const original = 'Immutable synthetic game resource';
const line = index => ({ id: `line-${index}`, kind: 'dialogue', tokens: [],
  source: `Nobody crossed the empty platform after the lanterns went out and the rain stopped ${String(index).padStart(3, '0')}.`,
  context: { file: 'dialogue.json', event: 1, page: 0 } });

async function fixture(t, { count, concurrency = 1, failSceneSend = () => false, sceneTransport, legacyBudget, baseUrl, verifiedBilling, reasoning } = {}) {
  const units = Array.from({ length: count }, (_, index) => line(index));
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-scene-budget-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'data');
  const originalPath = path.join(gameDir, 'original.txt');
  const sceneSends = [];
  let service, projectId;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await mkdir(gameDir);
  await writeFile(originalPath, original);
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: 'MZ' };
    if (command === 'extract') {
      await mkdir(args.workspaceDir, { recursive: true });
      return { units, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(units) };
    }
    if (command === 'roundtrip' || command === 'validate') return { ok: true };
    if (command === 'build' || command === 'assemble') {
      await mkdir(args.outputDir, { recursive: true });
      return { buildDir: args.outputDir, outputDir: args.outputDir };
    }
    throw new Error(`Unexpected fixture worker command ${command}`);
  };
  const inspect = read => {
    const store = createStore(dataDir);
    try { return read(store); } finally { store.close(); }
  };
  const sceneTasks = () => inspect(store => store.tasks(projectId).filter(task => task.reviewStage === 'scene'));
  const inspectWorkspace = (read, { readOnly = true } = {}) => inspect(store => {
    const { workspaceDir } = store.one('projects', projectId);
    const db = new DatabaseSync(path.join(workspaceDir, 'pinhao.sqlite'), { readOnly });
    try { return read(db); } finally { db.close(); }
  });
  const planFor = logicalStepId => inspectWorkspace(db => {
    const row = db.prepare('SELECT body FROM text_send_budgets WHERE project_id=? AND logical_id=?').get(projectId, logicalStepId);
    return row && JSON.parse(row.body);
  });
  const provider = verifiedBilling ? sdkProvider : async ({ role, wire, ...transport }) => {
    assert.equal(role, 'proofreading');
    const targetIds = wire.payload.units.map(unit => unit.id);
    if (wire.payload.reviewScope.stage === 'scene') {
      sceneSends.push(targetIds);
      if (failSceneSend(sceneSends.length)) {
        throw Object.assign(new Error('Synthetic malformed review result'), { code: 'INVALID_RESPONSE', category: 'response_structure' });
      }
      const response = await sceneTransport?.({ role, wire, ...transport });
      if (response) return response;
    }
    return { review: { protocol: 'pinhao-review-1', reviewedIds: targetIds, edits: [], issues: [] } };
  };
  const open = () => createService({ dataDir, worker, scriptTools: null, provider });
  const settings = defaultSettings();
  settings.concurrency = concurrency;
  settings.connection = { ...settings.connection, baseUrl: baseUrl ?? 'http://localhost:1/v1', model: 'local-scene-budget',
    maxOutputTokens: 1400, verifiedBilling, ...reasoning };
  if (legacyBudget) inspect(store => store.put('settings', { id: 'global', ...settings, textRequestBudget: legacyBudget }));
  service = await open();
  if (!legacyBudget) await service.saveSettings(settings);
  ({ id: projectId } = await service.beginProject({ gameDir, sourceLanguage: 'en' }));
  const wait = async (...statuses) => {
    const deadline = Date.now() + 30_000;
    let project;
    while (Date.now() < deadline) {
      project = await service.getProject({ projectId });
      if (statuses.includes(project.status) && !project.runtime.active) return project;
      if (!statuses.includes(project.status)) await assertProjectDidNotStop(service, project, `Expected ${statuses.join('/')}`);
      await delay(20);
    }
    assert.fail(`Expected ${statuses.join('/')} but got ${project?.status}: ${project?.lastError ?? project?.stage}`);
  };
  const prepared = await wait('ready', 'paused', 'failed');
  assert.equal(prepared.status, 'ready', prepared.lastError);
  inspect(store => store.transaction(projectId, () => {
    for (const [index, unit] of store.units(projectId).entries()) {
      const translated = { ...unit, status: 'translated', revision: unit.revision + 1, translation: `灯灭雨停后，没有人走过空站台 ${index}。`, translationLanguage: 'zh-Hans' };
      store.putUnit(projectId, translated, index);
      store.addRevision(projectId, translated);
    }
  }));
  return { dataDir, projectId, originalPath, sceneSends, sceneTasks, inspect, inspectWorkspace, settings, planFor,
    readProject: () => inspect(store => store.one('projects', projectId)),
    start: (extra = {}) => service.startProject({ projectId, mode: 'proofreading', ...extra }),
    pause: () => service.pauseProject({ projectId }),
    cancel: () => service.cancelProject({ projectId }),
    run: () => wait('completed', 'paused', 'failed'),
    saveSettings: value => service.saveSettings(value),
    async close() { await service?.close(); service = undefined; },
    async reopen(beforeOpen) { await service?.close(); await beforeOpen?.(); service = await open(); },
    usage: logicalStepId => inspect(store => store.textRequestUsage(projectId, logicalStepId).total.httpAttempts) };
}

test('automatic proofreading completes a 711-line scene with capacity-driven pages and a structure retry', async t => {
  const failedSend = 34;
  const f = await fixture(t, { count: 711, failSceneSend: index => index === failedSend });
  const started = performance.now();
  await f.start();
  const finished = await f.run();
  assert.equal(finished.status, 'completed', finished.lastError);
  assert.equal(finished.proofread, 711);
  const [scene, ...otherScenes] = f.sceneTasks();
  assert.equal(otherScenes.length, 0);
  const successfulPages = f.sceneSends.filter((_, index) => index !== failedSend - 1);
  const targetIds = successfulPages.flat();
  assert.ok(successfulPages.length > 32);
  assert.ok(successfulPages.every(page => page.length > 0 && page.length < 711));
  assert.equal(targetIds.length, 711);
  assert.equal(new Set(targetIds).size, 711);
  assert.deepEqual(f.sceneSends[failedSend], f.sceneSends[failedSend - 1]);
  assert.equal(f.usage(scene.logicalStepId), successfulPages.length + 1);
  assert.equal(f.planFor(scene.logicalStepId), undefined);
  assert.equal(await readFile(f.originalPath, 'utf8'), original);
  t.diagnostic(`711 scene lines: sends=${f.sceneSends.length}, strictProgress=${successfulPages.length}, noProgress=1, remaining=[], executionMs=${Math.round(performance.now() - started)}`);
});

test('parallel scene pages share an explicit parent send cap across reopen and continue', async t => {
  const f = await fixture(t, { count: 25, concurrency: 2, legacyBudget: { maxActualSends: 1 } });
  const ledger = () => f.inspectWorkspace(db => db.prepare(`SELECT body FROM text_request_ledger WHERE project_id=?
    AND json_extract(body,'$.stage')='scene' ORDER BY rowid`).all(f.projectId).map(row => JSON.parse(row.body)));
  await f.start();
  const stopped = await f.run();
  assert.equal(stopped.status, 'paused', stopped.lastError);
  assert.equal(f.sceneSends.length, 1);
  const pages = f.sceneTasks().filter(task => task.reviewPage);
  assert.equal(pages.length, 2);
  assert.equal(pages.filter(task => task.textStop?.reason === 'text-send-limit').length, 1);
  assert.deepEqual(pages[0].unitIds.filter(id => pages[1].unitIds.includes(id)), []);
  const sent = ledger().filter(entry => Object.values(entry.sends).some(send => send.dispatched));
  assert.equal(sent.length, 1);
  const owner = entry => entry.parentLogicalStepId ?? entry.logicalStepId;
  const parent = owner(sent[0]);
  assert.ok(parent);
  assert.ok(pages.every(page => owner(page) === parent));
  assert.equal(f.usage(parent), 1);
  assert.equal(f.usage(), 1);

  await f.reopen();
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.sceneSends.length, 1);
  assert.equal(f.usage(parent), 1);
  assert.equal(f.usage(), 1);
});

test('an explicit zero send limit blocks the scene before invoking the provider', async t => {
  const f = await fixture(t, { count: 1 });
  await f.saveSettings({ ...f.settings, textRequestBudget: { ...f.settings.textRequestBudget, maxActualSends: 0 } });
  await f.start();
  const stopped = await f.run();
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.proofread, 0);
  assert.equal(f.sceneSends.length, 0);
  assert.equal(f.usage(), 0);
  assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_BUDGET_STOP');
});

test('only explicit continue opens a fresh no-progress window, once for a double click', async t => {
  let failing = true;
  const f = await fixture(t, { count: 1, failSceneSend: () => failing });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  const firstWindow = f.readProject().runConfig.windowId;
  assert.ok(firstWindow);
  assert.equal(f.sceneSends.length, 3);
  assert.equal(f.usage(before.logicalStepId), 3);
  await f.reopen();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.readProject().runConfig.windowId, firstWindow);
  assert.equal(f.sceneSends.length, 3);

  await Promise.all([f.start(), f.start()]);
  assert.equal((await f.run()).status, 'paused');
  const renewedWindow = f.readProject().runConfig.windowId;
  assert.ok(renewedWindow);
  assert.notEqual(renewedWindow, firstWindow);
  assert.equal(f.sceneTasks()[0].logicalStepId, before.logicalStepId);
  assert.equal(before.unitIds.length, 1);
  assert.deepEqual(f.sceneSends, Array.from({ length: 6 }, () => before.unitIds));
  assert.equal(f.usage(before.logicalStepId), 6);

  await f.reopen();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.readProject().runConfig.windowId, renewedWindow);
  assert.equal(f.sceneSends.length, 6);
  failing = false;
  await f.start();
  const done = await f.run();
  assert.equal(done.status, 'completed', done.lastError);
  assert.equal(done.proofread, 1);
  assert.notEqual(f.readProject().runConfig.windowId, renewedWindow);
  assert.equal(f.sceneSends.length, 7);
  assert.equal(f.usage(before.logicalStepId), 7);
});

test('a dispatched scene page without a receipt blocks its smaller overlapping page after reopen', async t => {
  const f = await fixture(t, { count: 25, sceneTransport: async ({ reserveSend, onDispatched, onTransport }) => {
    assert.equal(reserveSend({ index: 1 }).ok, true);
    onDispatched({ index: 1 });
    await onTransport({ type: 'send', index: 1, dispatched: true });
    throw Object.assign(new Error('Synthetic disconnect after send'), {
      code: 'ECONNRESET', category: 'transport', transportRequests: 1, fetchStarted: true,
    });
  } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  const awaiting = logicalStepId => f.inspect(store => store.textRequestAwaiting(f.projectId, logicalStepId));
  assert.equal(f.sceneSends.length, 1);
  assert.equal(f.usage(before.logicalStepId), 1);
  const [unconfirmed] = awaiting(before.logicalStepId);
  assert.deepEqual(unconfirmed.targetUnitIds, f.sceneSends[0]);
  assert.ok(unconfirmed.targetUnitIds.length > 1);
  await f.reopen();
  await f.saveSettings({ ...f.settings, connection: { ...f.settings.connection, maxOutputTokens: 900 } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [after] = f.sceneTasks();
  assert.equal(after.logicalStepId, before.logicalStepId);
  assert.equal(after.textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.equal(f.inspect(store => store.one('projects', f.projectId).runConfig.connections.proofreading.maxOutputTokens), 900);
  assert.deepEqual(awaiting(after.logicalStepId).map(record => record.requestId), [unconfirmed.requestId]);
  assert.equal(f.sceneSends.length, 1);
  assert.equal(f.usage(after.logicalStepId), 1);
});

test('an unversioned saved 32-send cap remains spent with automatic and higher explicit settings', async t => {
  const f = await fixture(t, { count: 711, legacyBudget: { maxActualSends: 32, maxEvidenceContinuations: 24 } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  assert.equal(before.textBudgetVersion, undefined);
  assert.equal(before.textStop.reason, 'text-send-limit');
  assert.equal(f.sceneSends.length, 32);
  assert.equal(f.usage(before.logicalStepId), 32);
  assert.ok(before.reviewedUnitIds.length < 711);
  for (const budget of [f.settings.textRequestBudget, { maxActualSends: 64, maxEvidenceContinuations: 64 }]) {
    await f.reopen();
    await f.saveSettings({ ...f.settings, textRequestBudget: budget });
    await f.start();
    assert.equal((await f.run()).status, 'paused');
    const [after] = f.sceneTasks();
    assert.equal(after.textBudgetVersion, undefined);
    assert.equal(after.logicalStepId, before.logicalStepId);
    assert.equal(after.textStop.reason, 'text-send-limit');
    assert.deepEqual(after.reviewedUnitIds, before.reviewedUnitIds);
    assert.equal(f.sceneSends.length, 32);
    assert.equal(f.usage(after.logicalStepId), 32);
  }
});

test('saved zero limits survive an automatic or higher global budget on reopen', async t => {
  const legacyBudget = { maxActualSends: 0, maxTokens: 0, maxCost: 0, currency: 'USD', maxEvidenceContinuations: 0 };
  const f = await fixture(t, { count: 1, legacyBudget });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  for (const budget of [f.settings.textRequestBudget,
    { maxActualSends: 64, maxTokens: 100000, maxCost: 100, currency: 'USD', maxEvidenceContinuations: 64 }]) {
    await f.reopen();
    await f.saveSettings({ ...f.settings, textRequestBudget: budget });
    await f.start();
    assert.equal((await f.run()).status, 'paused');
    const saved = f.inspect(store => store.one('projects', f.projectId).runConfig.textRequestBudget);
    assert.deepEqual(saved, legacyBudget);
    assert.equal(f.sceneSends.length, 0);
    assert.equal(f.usage(), 0);
  }
});

async function serveText(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    requests.push({ method: request.method, input });
    respond(response, input);
  });
  const listen = async port => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  const close = async () => {
    if (!server.listening) return;
    const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  };
  await listen(0);
  t.after(close);
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, close, relisten: () => listen(port) };
}

function completeReview(response, input) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ id: 'synthetic-pre-write', object: 'chat.completion', created: 1, model: input.model,
    choices: [{ index: 0, message: { role: 'assistant', content: '[完成]' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12, cost: 0.01, cost_currency: 'USD' } }));
}

const ledgerEntry = (f, requestId) => f.inspectWorkspace(db => {
  const row = db.prepare('SELECT body FROM text_request_ledger WHERE project_id=? AND request_id=?').get(f.projectId, requestId);
  return row && JSON.parse(row.body);
});
const ledgerTotals = f => f.inspect(store => store.textRequestUsage(f.projectId).total);
const awaiting = f => f.inspect(store => store.textRequestAwaiting(f.projectId));
const readEvents = async request => (await readFile(path.join(request.artifact.directory, 'events.jsonl'), 'utf8'))
  .trim().split('\n').map(line => JSON.parse(line));

const verifiedBilling = { maxInputTokens: 1200, outputLimitField: 'max_tokens', currency: 'USD', inputPerMillion: 8, outputPerMillion: 8 };

for (const maxActualSends of [2, 3]) {
  test(`reasoning fallback uses the review ledger and obeys its ${maxActualSends}-send cap`, async t => {
    const endpoint = await serveText(t, (response, input) => {
      if (input.reasoning_effort === undefined) return completeReview(response, input);
      response.writeHead(422, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { param: 'reasoning_effort', message: 'Unsupported value for reasoning_effort' } }));
    });
    const f = await fixture(t, { count: 1, baseUrl: endpoint.baseUrl, verifiedBilling,
      reasoning: { reasoning: 'disabled', reasoningProtocol: 'reasoning-effort' }, legacyBudget: { maxActualSends } });
    await f.start();
    const result = await f.run();
    const [task] = f.sceneTasks();
    assert.equal(f.usage(), maxActualSends);
    assert.deepEqual(awaiting(f), []);
    const entry = ledgerEntry(f, task.requestHistory.at(-1).id);
    assert.deepEqual(Object.keys(entry.sends), Array.from({ length: maxActualSends }, (_, index) => String(index + 1)));
    if (maxActualSends === 2) {
      assert.equal(result.status, 'paused');
      assert.equal(task.textStop?.code, 'TEXT_REQUEST_BUDGET_STOP');
      assert.equal(task.textStop?.reason, 'text-send-limit');
      assert.equal(task.textRecovery?.[0]?.attempts['compatibility:reasoning'], 1);
      assert.deepEqual(endpoint.requests.map(({ input }) => input.reasoning_effort), ['none', 'low']);
    } else {
      assert.equal(result.status, 'completed', result.lastError);
      assert.equal(result.proofread, 1);
      assert.deepEqual(endpoint.requests.map(({ input }) => input.reasoning_effort), ['none', 'low', undefined]);
    }
  });
}

for (const [stage, code, setup] of [
  ['tls', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', async t => {
    const https = await createNetworkFixture(t);
    const originalRoots = getCACertificates('default');
    t.after(() => setDefaultCACertificates(originalRoots));
    return { baseUrl: `${https.urls.trusted}/json`, requests: https.requests,
      repair: async () => setDefaultCACertificates([...originalRoots, await readFile(https.root, 'utf8')]) };
  }],
  ['tcp', 'ECONNREFUSED', async t => {
    const http = await serveText(t, completeReview);
    await http.close();
    return { ...http, repair: http.relisten };
  }],
  ['dns', 'ENOTFOUND', async t => {
    const http = await serveText(t, completeReview);
    const hostname = 'pinhao-lookup-fixture.localhost';
    const lookup = dns.lookup;
    let restored = false;
    t.mock.method(dns, 'lookup', (host, options, callback) => {
      if (!restored && host === hostname) {
        process.nextTick(callback, Object.assign(new Error('Synthetic local lookup failure'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }));
        return;
      }
      return lookup(host === hostname ? '127.0.0.1' : host, options, callback);
    });
    return { ...http, baseUrl: http.baseUrl.replace('127.0.0.1', hostname), repair: () => { restored = true; } };
  }],
]) test(`${stage} failure before HTTP write settles only the reservation and permits one POST after reopen`, async t => {
  const endpoint = await setup(t);
  const legacyBudget = { maxActualSends: 1, maxTokens: 2700, maxCost: 0.025, currency: 'USD' };
  const f = await fixture(t, { count: 1, baseUrl: endpoint.baseUrl, verifiedBilling, legacyBudget });
  await f.start();
  const stopped = await f.run();
  assert.equal(stopped.status, 'paused', stopped.lastError);
  const [task] = f.sceneTasks();
  assert.equal(task.textStop?.code, 'TEXT_SEND_NOT_WRITTEN', task.error);
  assert.match(task.textStop.message, /网络连接或证书.*继续/);
  const request = task.requestHistory.at(-1);
  const proof = { requestId: request.id, sendIndex: 1, stage, code };
  assert.equal(endpoint.requests.length, 0);
  const event = (await readEvents(request)).find(event => event.type === 'send-not-written');
  assert.equal(event?.index, 1);
  assert.deepEqual(event.proof, proof);
  const entry = ledgerEntry(f, request.id);
  assert.deepEqual(Object.keys(entry.sends), ['1']);
  assert.deepEqual(entry.sends[1].notWritten, proof);
  assert.deepEqual(entry.sends[1].reservation, { tokens: 2600, cost: 0.0208, currency: 'USD' });
  assert.equal(entry.locallyResolved, undefined);
  assert.deepEqual(awaiting(f), []);
  assert.equal(f.usage(), 0);
  assert.equal(ledgerTotals(f).uncertainDispatchAttempts, 0);
  assert.equal(ledgerTotals(f).knownCost, null);

  await f.reopen(async () => {
    // Exercise replay from the durable journal even if the current ledger row was lost.
    f.inspectWorkspace(db => db.prepare('DELETE FROM text_request_ledger WHERE project_id=? AND request_id=?')
      .run(f.projectId, request.id), { readOnly: false });
    await endpoint.repair();
  });
  assert.deepEqual(ledgerEntry(f, request.id).sends[1].notWritten, proof);
  assert.deepEqual(awaiting(f), []);
  assert.equal(f.usage(), 0);
  await f.start();
  const completed = await f.run();
  assert.equal(completed.status, 'completed', completed.lastError);
  assert.equal(completed.proofread, 1);
  assert.deepEqual(endpoint.requests.map(request => request.method), ['POST']);
  assert.equal(f.usage(), 1);
  assert.equal(ledgerTotals(f).totalTokens, 12);
});

for (const sse of [false, true]) test(`POST body received before disconnect ${sse ? 'without SSE terminal' : 'without headers'} stays locked`, async t => {
  const http = await serveText(t, (response, input) => {
    if (!sse) return response.destroy();
    response.setHeader('content-type', 'text/event-stream');
    response.write(`data: ${JSON.stringify({ id: 'synthetic-interruption', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { content: 'incomplete' }, finish_reason: null }] })}\n\n`);
    void delay(100).then(() => response.destroy());
  });
  const f = await fixture(t, { count: 1, baseUrl: http.baseUrl, verifiedBilling });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [entry] = awaiting(f);
  assert.ok(entry);
  assert.equal(entry.sends[1].notWritten, undefined);
  assert.equal(Boolean(entry.sends[1].headers), sse);
  assert.ok(Array.isArray(http.requests[0]?.input.messages));
  for (const reopen of [false, true]) {
    if (reopen) await f.reopen();
    await f.start();
    assert.equal((await f.run()).status, 'paused');
    assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_AWAITING');
    assert.deepEqual(awaiting(f).map(entry => entry.requestId), [entry.requestId]);
    assert.deepEqual(http.requests.map(request => request.method), ['POST']);
    assert.equal(f.usage(), 1);
  }
});

test('process killed after durable reservation and before transport stays locked on reopen', async t => {
  const http = await serveText(t, completeReview);
  const f = await fixture(t, { count: 1, baseUrl: http.baseUrl, sceneTransport: sdkProvider });
  await f.close();
  const source = `
    import assert from 'node:assert/strict';
    import { createService } from ${JSON.stringify(new URL('./service.mjs', import.meta.url).href)};
    const [dataDir, projectId] = process.argv.slice(1);
    const service = await createService({ dataDir, scriptTools: null,
      worker: async command => { throw new Error('Unexpected worker command: ' + command); },
      provider: async ({ onTransport, reserveSend }) => {
        await onTransport({ type: 'send-intent', index: 1 });
        assert.equal(reserveSend({ index: 1 }).ok, true);
        process.send('reserved');
        await new Promise(resolve => process.once('message', resolve));
      },
    });
    await service.startProject({ projectId, mode: 'proofreading' });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source, f.dataDir, f.projectId], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  });
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let request;
  try {
    const checkpoint = await Promise.race([once(child, 'message').then(([message]) => message), exited, delay(10_000, null, { ref: false })]);
    assert.equal(checkpoint, 'reserved', stderr);
    request = f.sceneTasks()[0].requestHistory.at(-1);
    const pending = awaiting(f);
    assert.deepEqual(pending.map(entry => entry.requestId), [request.id]);
    assert.deepEqual(pending[0].sends[1], { intent: true });
    assert.deepEqual((await readEvents(request)).filter(event => event.type.startsWith('send')).map(({ type, index }) => [type, index]),
      [['send-intent', 1]]);
    assert.equal(http.requests.length, 0);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  await assert.rejects(readFile(path.join(request.artifact.directory, 'result.json')), { code: 'ENOENT' });
  await f.reopen();
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.deepEqual(awaiting(f).map(entry => entry.requestId), [request.id]);
  assert.equal(ledgerTotals(f).uncertainDispatchAttempts, 1);
  assert.equal(f.usage(), 0);
  assert.equal(http.requests.length, 0);
});

for (const { budget, higher, reason } of [
  { budget: { maxTokens: 2800 }, higher: { maxTokens: 30_000 }, reason: 'text-token-limit' },
  { budget: { maxCost: 0.025, currency: 'USD' }, higher: { maxCost: 1, currency: 'USD' }, reason: 'text-cost-limit' },
]) test(`continuing preserves the saved ${reason} after a paid HTTP response`, async t => {
  const http = await serveText(t, (response, input) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ id: 'synthetic-hard-cap', object: 'chat.completion', created: 1, model: input.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '[完成]' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1100, completion_tokens: 100, total_tokens: 1200, cost: 0.01, cost_currency: 'USD' } }));
  });
  const f = await fixture(t, { count: 25, baseUrl: http.baseUrl, legacyBudget: budget,
    verifiedBilling: { maxInputTokens: 1200, outputLimitField: 'max_tokens', currency: 'USD', inputPerMillion: 8, outputPerMillion: 8 } });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  assert.equal(before.textStop.reason, reason);
  assert.ok(before.reviewedUnitIds.length > 0 && before.reviewedUnitIds.length < 25);
  assert.equal(http.requests.length, 1);
  assert.equal(f.usage(), 1);
  assert.equal(before.requestHistory[0].usage.totalTokens, 1200);
  assert.equal(before.requestHistory.at(-1).transportRequests, 0);
  assert.equal(before.requestHistory.at(-1).usage, undefined);
  await f.reopen();
  await f.saveSettings({ ...f.settings, textRequestBudget: higher });
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  const [after] = f.sceneTasks();
  assert.equal(after.textStop.reason, reason);
  assert.deepEqual(after.reviewedUnitIds, before.reviewedUnitIds);
  assert.equal(f.usage(), 1);
  assert.equal(http.requests.length, 1);
});

for (const action of ['pause', 'cancel']) test(`manual ${action} retains a POST without a terminal receipt through reopen and continue`, async t => {
  const received = Promise.withResolvers();
  const http = await serveText(t, () => received.resolve(true));
  const f = await fixture(t, { count: 1, baseUrl: http.baseUrl, sceneTransport: sdkProvider });
  await f.start();
  assert.equal(await Promise.race([received.promise, delay(5000, false, { ref: false })]), true, 'the server read the POST body');
  await f[action]();
  assert.equal((await f.run()).status, 'paused');
  const [before] = f.sceneTasks();
  const awaiting = () => f.inspect(store => store.textRequestAwaiting(f.projectId, before.parentLogicalStepId ?? before.logicalStepId));
  const [originalSend] = awaiting();
  assert.deepEqual(originalSend.targetUnitIds, f.sceneSends[0]);
  assert.equal(f.usage(), 1);
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.equal(http.requests.length, 1);
  await f.reopen();
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.sceneTasks()[0].textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.deepEqual(awaiting().map(request => request.requestId), [originalSend.requestId]);
  assert.deepEqual(http.requests.map(request => request.method), ['POST']);
  assert.equal(f.usage(), 1);
});

test('explicit user acknowledgement unblocks TEXT_REQUEST_AWAITING while preserving spend ledger history', async t => {
  const received = Promise.withResolvers();
  let calls = 0;
  const http = await serveText(t, (response, input) => {
    calls++;
    if (calls === 1) { received.resolve(true); return; }
    completeReview(response, input);
  });
  const f = await fixture(t, { count: 1, baseUrl: http.baseUrl, sceneTransport: sdkProvider });
  await f.start();
  assert.equal(await Promise.race([received.promise, delay(5000, false, { ref: false })]), true);
  await f.pause();
  const paused = await f.run();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.awaitingTextRequests?.length, 1);
  const [awaitingId] = paused.awaitingTextRequests;

  // Ordinary start without explicit acknowledgement stays paused.
  await f.start();
  assert.equal((await f.run()).status, 'paused');
  assert.equal(http.requests.length, 1);

  // Explicit user acknowledgement unblocks and finishes while preserving the original attempt in usage.
  await f.start({ acknowledgeAwaitingRequestIds: [awaitingId] });
  const completed = await f.run();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.awaitingTextRequests, undefined);
  assert.equal(http.requests.length, 2);
  assert.equal(f.usage(), 2);
});

test('reopening paused and interrupted review pages replays their original responses after the notes change', async t => {
  const parsed = Promise.withResolvers();
  const http = await serveText(t, (response, input) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ id: 'synthetic-capture', object: 'chat.completion', created: 1, model: input.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '[完成]' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 } }));
  });
  const f = await fixture(t, { count: 25, concurrency: 2, baseUrl: http.baseUrl, sceneTransport: async input => {
    const firstPage = input.wire.payload.units.some(unit => unit.id === 'line-0');
    const response = await sdkProvider(input);
    if (!firstPage) {
      parsed.resolve(true);
      return response;
    }
    // Keep page 1 in its lane so page 2 has a verified capture but no committed receipt.
    await new Promise(resolve => {
      if (input.signal.aborted) resolve();
      else input.signal.addEventListener('abort', resolve, { once: true });
    });
    input.signal.throwIfAborted();
  } });
  await f.start();
  assert.equal(await Promise.race([parsed.promise, delay(5000, false, { ref: false })]), true, 'page 2 has parsed its terminal response');
  await f.pause();
  assert.equal((await f.run()).status, 'paused');
  const pages = f.sceneTasks().filter(task => task.reviewPage);
  assert.equal(pages.length, 2);
  assert.ok(pages.every(task => !task.reviewPageReceipts?.length && task.requestHistory.at(-1).status === 'cancelled'));
  const originalRequests = pages.map(task => task.requestHistory.at(-1));
  assert.equal(f.usage(), 2);
  const interrupted = pages.find(page => page.reviewPage.index === 1);
  const interruptedRequest = interrupted.requestHistory.at(-1);
  await f.reopen(async () => {
    // Recreate the process-termination checkpoint for the second page, which never reached result.json.
    await rm(path.join(interruptedRequest.artifact.directory, 'result.json'));
    f.inspect(store => store.transaction(f.projectId, () => {
      for (const page of pages) store.putTask(f.projectId, { ...page, readingNotes: 'A new local note without new evidence.',
        ...(page === interrupted && { status: 'running', error: undefined, requestHistory: [{ ...interruptedRequest, status: 'receiving' }] }) });
    }));
  });
  assert.equal(f.sceneTasks().find(page => page.id === interrupted.id).requestHistory.at(-1).status, 'receiving');
  await f.start();
  const completed = await f.run();
  assert.equal(completed.status, 'completed', completed.lastError);
  assert.equal(completed.proofread, 25);
  assert.equal(http.requests.length, 2);
  assert.equal(f.usage(), 2);
  const ledger = f.inspect(store => store.textRequestUsage(f.projectId).total);
  assert.equal(ledger.totalTokens, 24);
  for (const page of f.sceneTasks().filter(task => task.reviewPage)) {
    const request = page.requestHistory.at(-1);
    assert.ok(originalRequests.some(originalRequest => originalRequest.id === request.id));
    assert.equal(request.replayConsumed, true);
    assert.equal(request.status, 'received');
    assert.deepEqual(f.inspect(store => store.textRequestAwaiting(f.projectId, page.parentLogicalStepId)), []);
  }
});
