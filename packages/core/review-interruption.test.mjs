import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sdkProvider, taskPrompt, liveRequestSlots } from './provider.mjs';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { sha256 } from '../exchange/index.mjs';
import { waitForProjectCompletion } from './service-test-status.mjs';

const sampleRows = (count = 3) => Array.from({ length: count }, (_, index) => ({
  id: `review-target-${index}`, source: `A complete sentence ${index}. {{CTRL_0}}`,
  translation: `原译 ${index} {{CTRL_0}}`, revision: 4, kind: 'dialogue', tokens: ['{{CTRL_0}}'],
  context: { file: 'scene.json', event: 1, page: 0 },
}));
const refFor = (wire, id) => wire.state.entries.find(([, value]) => value === id)[0];
const block = (ref, text) => `[${ref}]\n${text}\n`;
function start(response) { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); }
function chunk(response, content, reason = null, usage) {
  response.write(`data: ${JSON.stringify({ id: 'neutral-review', choices: [{ index: 0,
    delta: content === undefined ? {} : { content }, finish_reason: reason }], ...(usage ? { usage } : {}) })}\n\n`);
}
function finish(response, reason = 'stop', billing = {}) {
  chunk(response, undefined, reason, { prompt_tokens: 31, completion_tokens: 29, total_tokens: 60, ...billing });
  response.end('data: [DONE]\n\n');
}
async function endpoint(t, respond) {
  const requests = [], failures = [];
  const server = http.createServer(async (request, response) => {
    try {
      let raw = ''; for await (const part of request) raw += part;
      const input = JSON.parse(raw);
      requests.push(input); await respond(response, requests.length, input);
    } catch (error) { failures.push(error); response.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    assert.deepEqual(failures, [], 'The local server must not hide failed assertions');
  });
  return { requests, connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'neutral-review' } };
}
async function until(read) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { const result = await read(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Neutral review flow did not settle');
}

for (const ending of ['length', 'disconnect']) test(`interrupted review retains only closed explicit edits: ${ending}`, async t => {
  const units = sampleRows(), prompt = taskPrompt('proofreading', units, 'zh-Hans', [], [], { reviewProtocol: true });
  const [a, b] = units.map(unit => refFor(prompt.wire, unit.id));
  const { connection, requests } = await endpoint(t, response => {
    start(response); chunk(response, `${block(a, '完整改文 {{CTRL_0}}')}[${b}]\n未结束的最后一块`);
    if (ending === 'disconnect') response.end(); else finish(response, ending);
  });
  const streamed = [];
  await assert.rejects(sdkProvider({ connection, ...prompt, onRecords: rows => streamed.push(...rows) }), error => {
    assert.equal(error.code, ending === 'length' ? 'MODEL_OUTPUT_TRUNCATED' : 'ECONNRESET');
    assert.deepEqual(error.partialReview.reviewedIds, [units[0].id]);
    assert.deepEqual(error.partialReview.edits.map(({ id, translation }) => ({ id, translation })),
      [{ id: units[0].id, translation: '完整改文 {{CTRL_0}}' }]);
    assert.deepEqual(error.completedIds, [units[0].id]);
    if (ending === 'length') assert.equal(error.usage.outputTokens, 29);
    return true;
  });
  assert.deepEqual(streamed, [], 'Review edits are not translation checkpoints or final commits');
  assert.equal(requests.length, 1); assert.equal(liveRequestSlots(), 0);
});

test('a late duplicate revokes only that explicit edit and never attests omitted targets', async t => {
  const units = sampleRows(), prompt = taskPrompt('proofreading', units, 'zh-Hans', [], [], { reviewProtocol: true });
  const [a, b] = units.map(unit => refFor(prompt.wire, unit.id));
  const { connection } = await endpoint(t, response => {
    start(response); chunk(response, `${block(a, '有歧义 {{CTRL_0}}')}${block(b, '独立改文 {{CTRL_0}}')}[${a}]\n重复`);
    finish(response);
  });
  await assert.rejects(sdkProvider({ connection, ...prompt }), error => {
    assert.equal(error.code, 'INVALID_RESPONSE'); assert.deepEqual(error.invalidatedIds, [units[0].id]);
    assert.deepEqual(error.partialReview.reviewedIds, [units[1].id]);
    assert.ok(!error.partialReview.reviewedIds.includes(units[2].id)); return true;
  });
});

test('truncated optional metadata does not discard an explicit closed review edit', async t => {
  const units = sampleRows(), prompt = taskPrompt('proofreading', units, 'zh-Hans', [], [], { reviewProtocol: true });
  const a = refFor(prompt.wire, units[0].id);
  const { connection } = await endpoint(t, response => {
    start(response); chunk(response, `${block(a, '有效改文 {{CTRL_0}}')}[完成]\n[附加信息]\n{"remarks": [`);
    finish(response, 'length');
  });
  await assert.rejects(sdkProvider({ connection, ...prompt }), error => {
    assert.deepEqual(error.partialReview.reviewedIds, [units[0].id]); return true;
  });
});

for (const reason of ['content_filter', 'evidence']) test(`refusal or evidence-seeking review does not attest provisional edits: ${reason}`, async t => {
  const units = sampleRows(), prompt = taskPrompt('proofreading', units, 'zh-Hans', [], [], { reviewProtocol: true });
  const a = refFor(prompt.wire, units[0].id);
  const { connection } = await endpoint(t, response => {
    start(response); chunk(response, `${block(a, '待定改文 {{CTRL_0}}')}[完成]\n${reason === 'evidence'
      ? `[附加信息]\n${JSON.stringify({ read: [{ ids: [a], reason: 'Need the full source first' }] })}` : ''}`);
    finish(response, reason === 'evidence' ? 'length' : reason);
  });
  await assert.rejects(sdkProvider({ connection, ...prompt }), error => {
    assert.equal(error.partialReview, undefined); assert.deepEqual(error.completedIds, []); return true;
  });
});

async function serviceFixture(t, { initialOutput, subsequentOutput, initialEnding, rawCount = 5, oneLinkedGroup = false,
  connectionCapacity = {}, concurrency = 1, respond, onParsed } = {}) {
  const localRoot = tmpdir();
  const root = await mkdtemp(path.join(localRoot, 'pinhao-review-interruption-')), dataDir = path.join(root, 'data'), gameDir = path.join(root, 'original');
  await mkdir(gameDir); await writeFile(path.join(gameDir, 'original.txt'), 'unchanged neutral original');
  const raw = sampleRows(rawCount).map(({ revision, translation, ...unit }) => unit);
  for (const unit of oneLinkedGroup ? raw : raw.slice(1, 3)) unit.context.syncGroup = 'neutral-linked-display';
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: 'MZ' };
    if (command === 'extract') { await mkdir(args.workspaceDir, { recursive: true }); return { units: raw, workspaceDir: args.workspaceDir, sourceFingerprint: sha256(raw) }; }
    if (['roundtrip', 'validate'].includes(command)) return { ok: true };
    if (command === 'build') { await mkdir(args.outputDir, { recursive: true }); return { buildDir: args.outputDir }; }
    if (command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); return { outputDir: args.outputDir }; }
    throw new Error(`Unexpected neutral worker command ${command}`);
  };
  let service, firstWire, received = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  const materials = [], byPrompt = new Map();
  const { connection, requests } = await endpoint(t, async (response, index, input) => {
    const content = input.messages.findLast(message => message.role === 'user').content;
    const wire = byPrompt.get(Array.isArray(content) ? content.map(part => part.text).join('') : content);
    start(response);
    if (respond) return respond(response, wire, raw);
    if (index === 1) {
      const refs = raw.flatMap(source => {
        const unit = wire.payload.units.find(unit => unit.source === source.source);
        return unit ? [refFor(wire, unit.id)] : [];
      });
      const output = initialOutput?.(refs) ?? block(refs[0], '保留独立修改零 {{CTRL_0}}') + block(refs[1], '重复关联修改 {{CTRL_0}}')
        + block(refs[3], '这条故意漏控制符') + block(refs[4], '保留独立修改四 {{CTRL_0}}')
        + `[${refs[1]}]\n重复不能接纳`;
      chunk(response, output);
      if (initialEnding) finish(response, initialEnding); else await gate;
    } else { chunk(response, subsequentOutput?.(wire) ?? wire.payload.units.map(unit => block(refFor(wire, unit.id),
      unit.context?.syncGroup ? '完整关联修改 {{CTRL_0}}' : '有效修订 {{CTRL_0}}')).join('') + '[完成]'); finish(response); }
  });
  const open = () => createService({ dataDir, worker, scriptTools: null,
    provider: async args => {
      firstWire ??= args.wire; materials.push(args.wire);
      byPrompt.set(args.prompt, args.wire);
      const result = await sdkProvider({ ...args, onProgress: async value => { await args.onProgress?.(value); received = true; } });
      onParsed?.(args.wire);
      return result;
    } });
  t.after(async () => { release(); await service?.close(); assert.ok(root.startsWith(`${localRoot}${path.sep}`));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
  service = await open(); await service.saveSettings({ ...defaultSettings(), connection: { ...connection, ...connectionCapacity }, concurrency });
  const project = await service.createProject({ gameDir });
  const units = (await service.listText({ projectId: project.id })).units;
  const savedGroups = new Set();
  for (const unit of units) {
    if (unit.context.syncGroup && savedGroups.has(unit.context.syncGroup)) continue;
    if (unit.context.syncGroup) savedGroups.add(unit.context.syncGroup);
    await service.saveText({ projectId: project.id, unitId: unit.id,
      translation: `初译 ${unit.context.syncGroup ? '关联' : unit.id} {{CTRL_0}}`, notes: '', expectedRevision: unit.revision });
  }
  return { project, units, materials, requests, dataDir, get service() { return service; }, get received() { return received; }, get firstWire() { return firstWire; },
    async reopen() { await service.close(); service = await open(); }, release };
}

test('same-scene pages drain a complete sibling and a partially reviewed disconnect in page order', async t => {
  const partialStarted = Promise.withResolvers(), disconnect = Promise.withResolvers(), completeParsed = Promise.withResolvers();
  const partialText = '断线前已完成的改文 {{CTRL_0}}', completeText = '乱序先返回的完整改文 {{CTRL_0}}';
  let partialWire, completeWire;
  const f = await serviceFixture(t, {
    rawCount: 25, concurrency: 2, connectionCapacity: { maxOutputTokens: 900 },
    respond: async (response, wire, raw) => {
      assert.equal(wire.payload.reviewScope.stage, 'scene');
      if (wire.payload.units.some(unit => unit.source === raw[0].source)) {
        assert.equal(partialWire, undefined);
        partialWire = wire;
        const [accepted, open] = wire.targetIds;
        chunk(response, `${block(refFor(wire, accepted), partialText)}[${refFor(wire, open)}]\n未交完`);
        partialStarted.resolve();
        await disconnect.promise;
        response.end();
      } else {
        assert.equal(completeWire, undefined);
        completeWire = wire;
        await partialStarted.promise;
        chunk(response, wire.targetIds.map(id => block(refFor(wire, id), completeText)).join('') + '[完成]');
        finish(response, 'stop', { cost: 0.01, cost_currency: 'USD' });
      }
    },
    onParsed: wire => { if (wire === completeWire) completeParsed.resolve(true); },
  });
  const { id: projectId } = f.project;
  const inspect = read => {
    const store = createStore(f.dataDir);
    try { return read(store); } finally { store.close(); }
  };
  const pages = () => inspect(store => store.tasks(projectId).filter(task => task.reviewPage)
    .sort((a, b) => a.reviewPage.index - b.reviewPage.index));
  const paused = () => until(async () => {
    const view = await f.service.getProject({ projectId });
    return view.status === 'paused' && !view.runtime.active && view;
  });
  const reviewed = () => f.service.listText({ projectId, filter: 'reviewed' });
  try {
    await f.service.startProject({ projectId, mode: 'proofreading' });
    const parsed = await Promise.race([completeParsed.promise, delay(10_000, false, { ref: false })]);
    assert.equal(parsed, true, JSON.stringify({ sent: f.requests.length, pageSizes: f.materials.map(wire => wire.targetIds.length),
      tasks: pages().map(task => ({ status: task.status, size: task.unitIds.length, error: task.error })) }));
    assert.equal(f.requests.length, 2);
    assert.equal(pages().length, 2);
    assert.equal(pages()[0].parentLogicalStepId, pages()[1].parentLogicalStepId);
    assert.equal((await reviewed()).total, 0, 'The second page waits for the first receipt even after parsing its full response');
  } finally {
    partialStarted.resolve();
    disconnect.resolve();
  }

  const stopped = await paused();
  const [left, right] = pages(), accepted = partialWire.targetIds[0];
  const missing = partialWire.targetIds.slice(1).sort();
  const expected = [accepted, ...completeWire.targetIds].sort();
  assert.equal(expected.length + missing.length, f.units.length);
  assert.deepEqual(left.candidateRecords.map(record => [record.id, record.translation]), [[accepted, partialText]]);
  assert.deepEqual(right.candidateRecords.map(record => record.id).sort(), completeWire.targetIds.slice().sort(),
    JSON.stringify({ status: right.status, issue: right.error, request: right.requestHistory?.map(({ status, code, error }) => ({ status, code, error })) }));
  assert.equal(right.candidateRecords.find(record => record.id === completeWire.targetIds[0]).translation, completeText);
  assert.deepEqual(left.reviewPageReceipts.flatMap(receipt => receipt.targets.map(target => target.id)), [accepted]);
  assert.deepEqual(right.reviewPageReceipts.flatMap(receipt => receipt.targets.map(target => target.id)).sort(), completeWire.targetIds.slice().sort());
  assert.equal(stopped.reviewRound.sceneProgress.reviewed, expected.length);
  assert.deepEqual((await reviewed()).units.map(unit => unit.id).sort(), expected);
  const usage = () => inspect(store => store.textRequestUsage(projectId, left.parentLogicalStepId).total);
  const awaiting = () => inspect(store => store.textRequestAwaiting(projectId, left.parentLogicalStepId));
  assert.equal(usage().httpAttempts, 2);
  assert.equal(usage().totalTokens, 60, 'Only the fully returned provider usage is known');
  assert.equal(usage().knownCost, 0.01);
  assert.equal(usage().unknownCostAttempts, 1);
  assert.equal(awaiting().length, 1);
  assert.deepEqual(awaiting()[0].targetUnitIds, partialWire.targetIds);
  assert.equal(left.requestHistory[0].code, 'ECONNRESET');

  await f.reopen();
  assert.deepEqual((await reviewed()).units.map(unit => unit.id).sort(), expected);
  await f.service.startProject({ projectId, mode: 'proofreading' });
  await paused();
  const [resumed, sibling] = pages();
  assert.equal(resumed.textStop.code, 'TEXT_REQUEST_AWAITING');
  assert.deepEqual(resumed.unitIds.filter(id => !resumed.reviewedUnitIds.includes(id)).sort(), missing);
  assert.deepEqual(sibling.reviewPageReceipts, right.reviewPageReceipts);
  assert.equal(f.requests.length, 2, 'The missing targets stay protected by the interrupted send reservation');
  assert.equal(usage().httpAttempts, 2);
  assert.equal(usage().totalTokens, 60);
  assert.equal(usage().knownCost, 0.01);
  assert.equal(usage().unknownCostAttempts, 1);
  assert.equal(liveRequestSlots(), 0);
});

test('normal service rejects all explicit edits when a completed delivery is reopened', async t => {
  const f = await serviceFixture(t, { initialOutput: refs => block(refs[0], '完整改文 {{CTRL_0}}')
    + block(refs[4], '另条完整改文 {{CTRL_0}}') + `[完成]\n[${refs[0]}]\n竞争交稿\n[完成]` });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(() => f.received); await f.service.pauseProject({ projectId: f.project.id });
  await until(async () => (await f.service.getProject({ projectId: f.project.id })).runtime.active === 0);
  assert.equal((await f.service.listText({ projectId: f.project.id, filter: 'reviewed' })).total, 0);
  assert.ok((await f.service.listText({ projectId: f.project.id })).units.every(unit => unit.translation.startsWith('初译')));
});

test('normal service does not turn unframed review prose plus completion into full review coverage', async t => {
  let recover = false;
  const f = await serviceFixture(t, { initialEnding: 'stop',
    initialOutput: refs => `${refs[4]}\n未编号修改 {{CTRL_0}}\n` + block(refs[0], '保留明确修改 {{CTRL_0}}') + '[完成]',
    subsequentOutput: wire => recover ? wire.payload.units.map(unit => block(refFor(wire, unit.id),
      unit.context?.syncGroup ? '完整关联修改 {{CTRL_0}}' : '有效修订 {{CTRL_0}}')).join('') + '[完成]'
      : '未按文字标记交付的修改\n[完成]' });
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, pauseOnLocalFailure: true });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(async () => (await f.service.getProject({ projectId: f.project.id })).status === 'paused');
  assert.equal(f.requests.length, 4, 'One partial review is followed by three complete HTTP repairs without new candidates');
  const saved = await f.service.listText({ projectId: f.project.id, filter: 'reviewed' });
  assert.deepEqual(saved.units.map(unit => unit.id), [f.units[0].id]);
  assert.equal(saved.sceneReview.committed, false, 'Only the explicit edit is retained as a D2 candidate');
  assert.ok((await f.service.listText({ projectId: f.project.id })).units.every(unit => unit.translation.startsWith('初译')));
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(f.project.id).find(task => task.reviewStage === 'scene');
    assert.equal(task.status, 'paused');
    assert.deepEqual(task.candidateRecords.map(record => record.id), [f.units[0].id]);
    const completed = task.requestHistory.filter(request => request.transportRequests === 1);
    assert.equal(completed.length, f.requests.length);
    assert.deepEqual(completed.map(request => request.usage?.totalTokens), [60, 60, 60, 60]);
    assert.equal(store.textRequestUsage(f.project.id).total.httpAttempts, completed.length);
  } finally { store.close(); }
  recover = true; await f.reopen();
  const beforeResume = f.materials.length;
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  assert.ok(f.materials.slice(beforeResume).every(wire => !wire.targetIds.includes(f.units[0].id)), 'Recovery does not rebuy a saved explicit edit');
  const final = (await f.service.listText({ projectId: f.project.id })).units;
  assert.ok(final.every(unit => unit.status === 'proofread'));
  assert.equal(final[0].translation, '保留明确修改 {{CTRL_0}}');
});

test('a local text budget rejection records zero transport and no HTTP usage', async t => {
  const f = await serviceFixture(t);
  const { settings } = await f.service.snapshot();
  await f.service.saveSettings({ ...settings, textRequestBudget: { ...settings.textRequestBudget, maxActualSends: 0 } });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(async () => (await f.service.getProject({ projectId: f.project.id })).status === 'paused');
  assert.equal(f.requests.length, 0);
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(f.project.id).find(task => task.reviewStage === 'scene');
    const [rejected] = task.requestHistory;
    assert.equal(task.requestHistory.length, 1);
    assert.equal(rejected.code, 'TEXT_REQUEST_BUDGET_STOP');
    assert.equal(rejected.transportRequests, 0);
    assert.equal(rejected.artifact.sentAt, undefined);
    assert.equal(rejected.usage, undefined);
    const { total } = store.textRequestUsage(f.project.id);
    assert.equal(total.httpAttempts, 0);
    assert.equal(total.totalTokens, null);
  } finally { store.close(); }
});

test('normal service saves terminal partial review edits before a pause and resumes only the unresolved group and invalid text', async t => {
  let recover = false;
  const f = await serviceFixture(t, { initialEnding: 'stop', subsequentOutput: () => recover ? undefined : '未按文字标记交付的修改\n[完成]' });
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, pauseOnLocalFailure: true });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(async () => { const detail = await f.service.getProject({ projectId: f.project.id }); return detail.status === 'paused' && !detail.runtime.active; });
  const original = (await f.service.listText({ projectId: f.project.id })).units;
  assert.ok(original.every(unit => unit.translation.startsWith('初译')), 'D2 formal text is unchanged while paused');
  const saved = await f.service.listText({ projectId: f.project.id, filter: 'reviewed' });
  assert.equal(saved.total, 2, JSON.stringify({ saved: saved.units.map(unit => [unit.id, unit.translation]),
    sent: f.firstWire.payload.units.map(unit => [unit.id, unit.context?.syncGroup]) })); assert.equal(saved.sceneReview.committed, false);
  assert.deepEqual(saved.units.map(unit => unit.id), [f.units[0].id, f.units[4].id]);
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(f.project.id).find(task => task.reviewStage === 'scene');
    assert.deepEqual(task.reviewedUnitIds, saved.units.map(unit => unit.id));
    assert.deepEqual(task.candidateRecords.map(record => record.id), saved.units.map(unit => unit.id));
    assert.equal(task.status, 'paused'); assert.ok(task.requestHistory[0].artifact.finalBodyCaptured);
  } finally { store.close(); }
  const beforeResume = f.materials.length;
  recover = true;
  await f.reopen();
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  const resumed = f.materials.slice(beforeResume).filter(wire => wire.payload.reviewScope?.stage === 'scene');
  assert.deepEqual([...new Set(resumed.flatMap(wire => wire.targetIds))].sort(), [f.units[1].id, f.units[2].id, f.units[3].id].sort());
  for (const wire of resumed) for (const id of wire.targetIds) assert.equal(refFor(wire, id), refFor(f.firstWire, id), 'Resume keeps the frozen short-marker map');
  assert.ok(resumed.every(wire => !wire.payload.referenceOnly.some(unit => [f.units[0].id, f.units[4].id].includes(unit.id))),
    'Accepted review edits stay out of the retry references');
  const final = (await f.service.listText({ projectId: f.project.id })).units;
  assert.ok(final.every(unit => unit.status === 'proofread'));
  assert.equal(final[0].translation, '保留独立修改零 {{CTRL_0}}');
  assert.equal(final[4].translation, '保留独立修改四 {{CTRL_0}}');
  assert.equal(final[1].translation, final[2].translation);
  assert.ok(final[3].translation.includes('{{CTRL_0}}')); assert.equal(liveRequestSlots(), 0);
});

test('an interrupted review preserves a fully closed consistent display group but not its open tail', async t => {
  const f = await serviceFixture(t, { initialOutput: refs => block(refs[0], '独立改文 {{CTRL_0}}')
    + block(refs[1], '整组已改 {{CTRL_0}}') + block(refs[2], '整组已改 {{CTRL_0}}') + `[${refs[3]}]\n未完` });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(() => f.received); await f.service.pauseProject({ projectId: f.project.id });
  await until(async () => (await f.service.getProject({ projectId: f.project.id })).runtime.active === 0);
  const saved = await f.service.listText({ projectId: f.project.id, filter: 'reviewed' });
  assert.deepEqual(saved.units.map(unit => unit.id), f.units.slice(0, 3).map(unit => unit.id));
  assert.equal(saved.units[1].translation, saved.units[2].translation);
  assert.ok((await f.service.listText({ projectId: f.project.id })).units.every(unit => unit.translation.startsWith('初译')));
});

test('normal service automatically retries a length-truncated review without rebuying its valid explicit edit', async t => {
  const f = await serviceFixture(t, { initialEnding: 'length', initialOutput: refs => block(refs[0], '已保存截断前改文 {{CTRL_0}}')
    + `[${refs[1]}]\n未结束关联文字` });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  assert.ok(f.materials.length >= 2);
  assert.ok(f.materials.slice(1).every(wire => !wire.targetIds.includes(f.units[0].id)), 'The closed edit is not requested again after truncation');
  const final = (await f.service.listText({ projectId: f.project.id })).units;
  assert.equal(final[0].translation, '已保存截断前改文 {{CTRL_0}}'); assert.ok(final.every(unit => unit.status === 'proofread'));
});

test('normal service finalizes every closed review edit when only the optional metadata tail is truncated', async t => {
  const f = await serviceFixture(t, { initialEnding: 'length', initialOutput: refs => refs.map((ref, index) =>
    block(ref, index === 1 || index === 2 ? '完整关联改文 {{CTRL_0}}' : `已保存完整改文 ${index} {{CTRL_0}}`)).join('')
    + '[完成]\n[附加信息]\n{"notes":"尚未结束的可选备注' });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  assert.equal(f.requests.length, 1, 'All paid explicit edits were complete; optional metadata does not repurchase the batch');
  assert.deepEqual([...f.firstWire.targetIds].sort(), f.units.map(unit => unit.id).sort());
  const final = (await f.service.listText({ projectId: f.project.id })).units;
  assert.ok(final.every(unit => unit.status === 'proofread'), 'D2 finishes without pausing after the optional tail truncates');
  assert.equal(final[0].translation, '已保存完整改文 0 {{CTRL_0}}');
  assert.equal(final[1].translation, '完整关联改文 {{CTRL_0}}');
  assert.equal(final[2].translation, final[1].translation);
  assert.equal(final[4].translation, '已保存完整改文 4 {{CTRL_0}}');
  assert.equal(liveRequestSlots(), 0);
});

test('length-truncated review shrinks the actual sent page, not the larger scene scope', async t => {
  const f = await serviceFixture(t, { rawCount: 80, connectionCapacity: { contextWindow: 32768, maxOutputTokens: 1024 },
    initialEnding: 'length', initialOutput: refs => `[${refs[0]}]\n尚未结束的改文`, subsequentOutput: () => '[完成]' });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  const pages = f.materials.filter(wire => wire.payload.reviewScope?.stage === 'scene');
  assert.ok(pages.length >= 2);
  const first = pages[0].targetIds.length, second = pages[1].targetIds.length;
  assert.ok(first >= 4 && f.units.length > first * 2, 'The full scene is much larger than the paid first page');
  assert.ok(second > 0 && second <= Math.floor(first / 2), `Expected the next paid page <= ${Math.floor(first / 2)}, got ${second}`);
  const actualCounts = f.requests.map(request => {
    const body = request.messages.map(message => message.content).join('\n');
    return [...body.split('【待处理文字】\n')[1].matchAll(/^\[(u[1-9]\d*)\]$/gm)].length;
  });
  assert.deepEqual(actualCounts.slice(0, 2), [first, second], 'The smaller page is present in the actual SDK HTTP messages');
  t.diagnostic(`Scene scope ${f.units.length}; actual SDK target counts ${actualCounts.join(', ')}`);
  const linked = f.units.filter(unit => unit.context.syncGroup).map(unit => unit.id);
  for (const page of pages) {
    const selected = linked.filter(id => page.targetIds.includes(id));
    assert.ok(!selected.length || selected.length === linked.length, 'No retry or follow-up page splits the linked display group');
  }
  assert.deepEqual([...new Set(pages.flatMap(page => page.targetIds))].sort(), f.units.map(unit => unit.id).sort());
  const final = (await f.service.listText({ projectId: f.project.id })).units;
  assert.equal(final.length, 80);
  assert.ok(final.every(unit => unit.status === 'proofread' && unit.translation.startsWith('初译')),
    'The unfinished first edit was not accepted and all existing translations completed review');
  assert.equal(liveRequestSlots(), 0);
});

test('a truncated page containing one indivisible group stops at the capacity lower bound', async t => {
  const f = await serviceFixture(t, { rawCount: 3, oneLinkedGroup: true, initialEnding: 'length',
    initialOutput: refs => `[${refs[0]}]\n尚未结束的改文` });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  const stopped = await until(async () => {
    const detail = await f.service.getProject({ projectId: f.project.id });
    assert.notEqual(detail.status, 'completed', 'The truncated group cannot obtain a successful review');
    return detail.status === 'paused' && !detail.runtime.active && detail;
  });
  assert.equal(stopped.stage, '模型容量需要调整');
  assert.equal(stopped.proofread, 0);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.materials.map(wire => wire.targetIds), [f.units.map(unit => unit.id)]);
  assert.ok((await f.service.listText({ projectId: f.project.id })).units.every(unit => unit.translation.startsWith('初译')));
  const store = createStore(f.dataDir);
  try {
    const task = store.tasks(f.project.id).find(task => task.reviewStage === 'scene');
    assert.equal(task.textStop.code, 'TEXT_GROUP_CAPACITY_EXCEEDED');
    assert.equal(task.textStop.reason, 'indivisible-group-capacity');
  } finally { store.close(); }
  assert.equal(liveRequestSlots(), 0);
});

test('an explicit needs-evidence question still blocks its interrupted edit without attesting other questioned targets', async t => {
  const f = await serviceFixture(t, { initialOutput: refs => block(refs[0], '独立有效 {{CTRL_0}}') + block(refs[4], '仍需证据 {{CTRL_0}}')
    + `[完成]\n[附加信息]\n${JSON.stringify({ questions: [[refs[4], 'needs_evidence', '身份仍需核实'],
      [refs[3], 'source_ambiguity', '没有交付改文的条目不能由中断回复确认']] })}` });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(() => f.received); await f.service.pauseProject({ projectId: f.project.id });
  await until(async () => (await f.service.getProject({ projectId: f.project.id })).runtime.active === 0);
  const saved = await f.service.listText({ projectId: f.project.id, filter: 'reviewed' });
  assert.deepEqual(saved.units.map(unit => unit.id), [f.units[0].id]);
});

test('a manual revision after terminal partial review invalidates the old frozen candidate before D2 commit', async t => {
  let recover = false;
  const f = await serviceFixture(t, { initialEnding: 'stop', subsequentOutput: () => recover ? '[完成]' : '未按文字标记交付的修改\n[完成]' });
  await f.service.saveSettings({ ...(await f.service.snapshot()).settings, pauseOnLocalFailure: true });
  await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await until(async () => { const detail = await f.service.getProject({ projectId: f.project.id }); return detail.status === 'paused' && !detail.runtime.active; });
  const saved = await f.service.listText({ projectId: f.project.id, filter: 'reviewed' }); assert.equal(saved.total, 2);
  const original = (await f.service.listText({ projectId: f.project.id })).units[0];
  await f.service.saveText({ projectId: f.project.id, unitId: original.id, translation: '用户新修订 {{CTRL_0}}',
    notes: '保留用户的新备注', expectedRevision: original.revision });
  assert.equal((await f.service.listText({ projectId: f.project.id, filter: 'reviewed' })).total, 0,
    'A changed frozen scene cannot expose the old edit as current review evidence');
  recover = true;
  await f.reopen(); await f.service.startProject({ projectId: f.project.id, mode: 'proofreading' });
  await waitForProjectCompletion(f.service, f.project.id);
  const final = (await f.service.listText({ projectId: f.project.id })).units.find(unit => unit.id === original.id);
  assert.equal(final.translation, '用户新修订 {{CTRL_0}}'); assert.equal(final.notes, '保留用户的新备注');
  assert.ok(final.revision > original.revision);
});
