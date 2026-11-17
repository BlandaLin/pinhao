import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDshToolBridge } from './dsh-tool-bridge.mjs';
import { adaptationTools, finishAdaptationBusinessResult } from './adaptation.mjs';
import { createEvidenceStore } from './adaptation/evidence.mjs';

test('W04: business recovery uses host owner and revision, not dispatch or coordinator', () => fixture(async options => {
  const requestContext = { adaptationRequestId: 'local', jobId: 'dispatch', originOwnerId: 'owner', assignmentRevision: 7 };
  const bridge = await createDshToolBridge({ ...options, requestContext, binding: { ...options.binding, jobId: 'dispatch' } });
  const extraction = { workspaceDir: options.workspaceDir, units: [] };
  const payload = { projectId: 'p', adaptationRequestId: 'local', originOwnerId: 'owner', assignmentRevision: 7 };
  try {
    for (const patch of [{ projectId: 'other' }, { adaptationRequestId: 'other' }, { originOwnerId: 'other' },
      { originOwnerId: 'dispatch' }, { originOwnerId: 'coordinator' }, { assignmentRevision: 8 }]) {
      await assert.rejects(bridge.session.recoverAcceptedBatch({ id: 'recovered', payload: { ...payload, ...patch } }, extraction), /不属于/);
    }
    assert.equal((await bridge.session.recoverAcceptedBatch({ id: 'recovered', payload }, extraction)).accepted, true);
  } finally { await bridge.close(); }
}));

for (const mode of ['host', 'assignment', 'coordinator']) {
  test(`W04: submitted receipt preserves acceptance identity (${mode})`, () => fixture(async options => {
    let saved;
    const assignment = mode === 'assignment' ? { id: 'resource', ownerId: 'resource-owner', assignmentRevision: 4, files: ['story.json'] } : undefined;
    const requestContext = mode === 'host' ? { jobId: 'dispatch', originOwnerId: 'owner', assignmentRevision: 7 } : undefined;
    const extraction = { workspaceDir: options.workspaceDir, units: [], binding: { recipeId: 'recipe' } };
    const session = adaptationTools({ ...options, assignment, requestContext, onAcceptedBatch: async record => { saved = record; },
      lab: { inspectAdapter: async () => ({ manifest: { scope: { files: ['story.json'] } } }),
        submitRecipe: async () => ({ recipeId: 'recipe' }), extractRecipe: async () => extraction } });
    try {
      await session.tools.submit_recipe.execute({ candidateId: 'candidate', validationId: 'proof', metadata: {} });
      assert.equal(saved.payload.originOwnerId, mode === 'host' ? 'owner' : mode === 'assignment' ? 'resource-owner' : 'coordinator');
      assert.equal(saved.payload.assignmentRevision, mode === 'host' ? 7 : mode === 'assignment' ? 4 : 0);
    } finally { await session.close(); }
  }));
}

async function fixture(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-dsh-bridge-'));
  const gameDir = path.join(directory, 'game'), workspaceDir = path.join(directory, 'work');
  await mkdir(gameDir); await mkdir(workspaceDir);
  await writeFile(path.join(gameDir, 'story.json'), '{"text":"A test story."}');
  const options = { project: { id: 'p', engine: 'Godot', workspaceDir: path.join(directory, 'project') },
    binding: { projectId: 'p', adaptationRequestId: 'local', jobId: 'coordinator', jobExecutionId: 'e', sessionId: 's' },
    inventory: {}, coverage: { needsAdaptation: true }, gameDir, workspaceDir,
    state: { id: 'task', executionWindow: 1, events: [], failures: {}, attempts: 0 },
    lab: { runTool: async () => ({ status: 'complete' }) } };
  try { await fn(options); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); }
}

const call = (bridge, toolCallId = 'call-1', input = { tool: 'probe', args: [] }) => bridge.allocateCall({ toolCallId, toolName: 'run_tool', arguments: input });

for (const timing of ['returned', 'receipt-saved']) {
  test(`W01: successful output survives cancellation at ${timing}`, () => fixture(async options => {
    const stop = new AbortController(); let effects = 0, returned = false;
    options.signal = stop.signal;
    options.lab.runTool = async () => {
      effects++; returned = true;
      if (timing === 'returned') stop.abort(new Error('Synthetic cancellation'));
      return { effectId: effects };
    };
    options.persist = async () => {
      if (timing === 'receipt-saved' && returned) stop.abort(new Error('Synthetic cancellation'));
    };
    let bridge = await createDshToolBridge(options);
    const envelope = await call(bridge);
    try { await assert.rejects(bridge.execute(envelope), /Synthetic cancellation/); }
    finally { await bridge.close(); }
    bridge = await createDshToolBridge({ ...options, signal: new AbortController().signal });
    try {
      await bridge.session.control.restore();
      assert.equal((await bridge.reconcile(envelope.operationId)).output.effectId, 1);
      assert.equal((await bridge.execute(envelope)).effectId, 1);
      assert.deepEqual(options.state.pendingOperations, {});
      assert.equal(effects, 1);
    } finally { await bridge.close(); }
  }));
}

for (const legacyCache of [false, true]) {
  test(`W01: unknown cancellation blocks new effects with legacy cache ${legacyCache}`, () => fixture(async options => {
    const stop = new AbortController(); let effects = 0;
    options.signal = stop.signal;
    options.lab.runTool = async () => {
      effects++; stop.abort(new Error('Unknown effect')); throw stop.signal.reason;
    };
    let bridge = await createDshToolBridge(options);
    const envelope = await call(bridge);
    try { await assert.rejects(bridge.execute(envelope), /Unknown effect/); }
    finally { await bridge.close(); }
    if (legacyCache) {
      const receipts = await createEvidenceStore(options.workspaceDir).readReceipts({ limit: 100 });
      const cancelled = receipts.records.find(row => row.operationId === envelope.operationId && row.phase === 'cancelled');
      delete options.state.pendingOperations[envelope.operationId];
      Object.assign(options.state.dshToolBridge.operations[envelope.operationId], {
        status: 'reconciled', outputEvidenceId: cancelled.outputEvidenceId,
      });
    }
    bridge = await createDshToolBridge({ ...options, signal: new AbortController().signal });
    try {
      await bridge.session.control.restore();
      assert.equal(bridge.session.control.decision().reasonCode, 'PENDING_RECONCILIATION');
      assert.equal((await bridge.reconcile(envelope.operationId)).status, 'pending-reconciliation');
      await assert.rejects(bridge.execute(envelope), { code: 'DSH_OPERATION_RECONCILIATION' });
      const next = await call(bridge, 'new-call');
      await assert.rejects(bridge.execute(next), { code: 'DSH_OPERATION_RECONCILIATION' });
      assert.equal(options.state.dshToolBridge.operations[next.operationId].status, 'allocated');
      const read = await bridge.allocateCall({ toolCallId: 'read', toolName: 'inspect_context', arguments: {} });
      assert.ok(await bridge.execute(read));
      assert.equal(effects, 1);
    } finally { await bridge.close(); }
  }));
}

test('W01: cancellation during the pre-execution checkpoint never invokes the tool', () => fixture(async options => {
  const stop = new AbortController(); let effects = 0;
  options.signal = stop.signal;
  options.persist = async state => {
    if (Object.values(state.pendingOperations).some(row => row.status === 'running')) stop.abort(new Error('Before execution'));
  };
  options.lab.runTool = async () => ({ effectId: ++effects });
  let bridge = await createDshToolBridge(options);
  const envelope = await call(bridge);
  try { await assert.rejects(bridge.execute(envelope), /Before execution/); }
  finally { await bridge.close(); }
  bridge = await createDshToolBridge({ ...options, signal: new AbortController().signal });
  try {
    await bridge.session.control.restore();
    assert.equal(effects, 0);
    assert.deepEqual(options.state.pendingOperations, {});
    assert.equal((await bridge.reconcile(envelope.operationId)).output.error.code, 'CANCELLED');
    assert.equal((await bridge.execute(await call(bridge, 'new-call'))).effectId, 1);
  } finally { await bridge.close(); }
}));

for (const legacyCache of [false, true]) {
test(`W01: accepted receipt resolves a cancelled submission with legacy cache ${legacyCache}`, () => fixture(async options => {
  const stop = new AbortController(); let submissions = 0, integrations = 0;
  options.signal = stop.signal;
  options.lab.submitRecipe = async () => { submissions++; stop.abort(new Error('Lost submission result')); throw stop.signal.reason; };
  let bridge = await createDshToolBridge(options);
  const envelope = await bridge.allocateCall({ toolCallId: 'submit', toolName: 'submit_recipe',
    arguments: { candidateId: 'candidate-1', validationId: 'proof-1', metadata: {} } });
  try { await assert.rejects(bridge.execute(envelope), /Lost submission result/); }
  finally { await bridge.close(); }
  // Pre-existing, checksum-valid host receipt: exercise recovery, not hard-link publication.
  const hash = value => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort()
      .filter(key => item[key] !== undefined).map(key => [key, item[key]])) : item)).digest('hex');
  const extraction = { workspaceDir: options.workspaceDir, units: [], binding: { recipeId: 'recipe-1' } };
  const payload = { schemaVersion: 1, projectId: 'p', adaptationRequestId: 'local', originOwnerId: 'coordinator',
    assignmentRevision: 0, operationId: envelope.operationId, recipeId: 'recipe-1', extractionHash: hash(extraction) };
  const record = { id: hash(payload), payload, payloadHash: hash(payload) };
  const directory = path.join(options.project.workspaceDir, 'technical/local/accepted-receipts');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${payload.extractionHash}.extraction.json`), JSON.stringify(extraction));
  await writeFile(path.join(directory, `${record.id}.receipt.json`), JSON.stringify(record));
  if (legacyCache) Object.assign(options.state.dshToolBridge.operations[envelope.operationId], {
    status: 'reconciled', outputEvidenceId: (await createEvidenceStore(options.workspaceDir).save({ accepted: true })).evidenceId,
  });
  const resumed = { ...options, signal: new AbortController().signal, onAcceptedBatch: async () => { integrations++; } };
  bridge = await createDshToolBridge(resumed);
  try {
    await bridge.session.control.restore();
    const blocked = await call(bridge, 'blocked-until-accepted');
    await assert.rejects(bridge.execute(blocked), { code: 'DSH_OPERATION_RECONCILIATION' });
    assert.equal((await bridge.reconcile(envelope.operationId)).output.accepted, true);
    assert.deepEqual(options.state.pendingOperations, {});
    assert.equal((await bridge.execute(envelope)).accepted, true);
    assert.equal(submissions, 1); assert.equal(integrations, 1);
  } finally { await bridge.close(); }
  bridge = await createDshToolBridge(resumed);
  try { await bridge.session.control.restore(); assert.deepEqual(options.state.pendingOperations, {}); }
  finally { await bridge.close(); }
}));
}

test('W01: a pre-aborted job never starts a business operation', () => fixture(async options => {
  const stop = new AbortController(); stop.abort(new Error('Already cancelled'));
  let effects = 0; options.signal = stop.signal;
  options.lab.runTool = async () => ({ effectId: ++effects });
  const bridge = await createDshToolBridge(options);
  try {
    await assert.rejects(bridge.execute(await call(bridge)), /Already cancelled/);
    assert.equal(effects, 0);
    assert.deepEqual((await createEvidenceStore(options.workspaceDir).readReceipts()).records, []);
  } finally { await bridge.close(); }
}));

test('W01: queued mutations recheck uncertainty after the earlier operation settles', () => fixture(async options => {
  let entered, release, effects = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  options.lab.runTool = async () => {
    effects++; entered(); await waiting;
    throw Object.assign(new Error('Underlying cancellation'), { name: 'AbortError' });
  };
  const bridge = await createDshToolBridge(options);
  try {
    const first = bridge.execute(await call(bridge));
    const firstRejected = assert.rejects(first, /Underlying cancellation/);
    await started;
    const second = bridge.execute(await call(bridge, 'queued'));
    const secondRejected = assert.rejects(second, { code: 'DSH_OPERATION_RECONCILIATION' });
    release(); await Promise.all([firstRejected, secondRejected]);
    assert.equal(effects, 1);
  } finally { release(); await bridge.close(); }
}));

for (const toolName of ['write_adapter', 'validate_adapter']) {
  test(`W01: ${toolName} preserves a returned lab result before cancellation`, () => fixture(async options => {
    const stop = new AbortController(); options.signal = stop.signal;
    options.lab.writeAdapter = async () => { stop.abort(new Error('Lab returned')); return { candidateId: 'candidate-1' }; };
    options.lab.validateAdapter = async () => { stop.abort(new Error('Lab returned')); return { validationId: 'proof-1', passed: true }; };
    let bridge = await createDshToolBridge(options);
    const args = toolName === 'write_adapter' ? { manifest: {}, code: '{}' } : { candidateId: 'candidate-1' };
    const envelope = await bridge.allocateCall({ toolCallId: 'lab', toolName, arguments: args });
    try { await assert.rejects(bridge.execute(envelope), /Lab returned/); }
    finally { await bridge.close(); }
    bridge = await createDshToolBridge({ ...options, signal: new AbortController().signal });
    try {
      await bridge.session.control.restore();
      const recovered = (await bridge.reconcile(envelope.operationId)).output;
      assert.equal(toolName === 'write_adapter' ? recovered.candidateId : recovered.validationId,
        toolName === 'write_adapter' ? 'candidate-1' : 'proof-1');
      assert.equal(options.state.candidateId, 'candidate-1');
    } finally { await bridge.close(); }
  }));
}

test('DSH transport retries reuse one operation; equal arguments in a new call remain independent', () => fixture(async options => {
  let executions = 0;
  options.lab.runTool = async () => ({ invocation: ++executions });
  const bridge = await createDshToolBridge(options);
  try {
    const envelope = await call(bridge), retry = await call(bridge);
    assert.equal(envelope.operationId, retry.operationId);
    const [first, second] = await Promise.all([bridge.execute(envelope), bridge.execute(retry)]);
    assert.deepEqual(first, second);
    assert.deepEqual(await bridge.execute(retry), first);
    assert.equal(executions, 1);
    const independent = await call(bridge, 'call-2');
    assert.notEqual(independent.operationId, envelope.operationId);
    await bridge.execute(independent);
    assert.equal(executions, 2);
    const reusedProviderId = await bridge.allocateCall({ toolCallId: 'call-1', callScope: 'later-assistant-log-42',
      toolName: 'run_tool', arguments: { tool: 'probe', args: [] } });
    assert.notEqual(reusedProviderId.operationId, envelope.operationId);
    await bridge.execute(reusedProviderId);
    assert.equal(executions, 3, 'a new model step may reuse a provider tool-call id');
  } finally { await bridge.close(); }
}));

test('DSH bridge enforces the registered schemas and immutable job/call identity', () => fixture(async options => {
  const bridge = await createDshToolBridge(options);
  try {
    assert.ok(bridge.definitions().every(row => row.parameters.type === 'object'));
    assert.equal(bridge.definitions().find(row => row.name === 'read_resource').concurrencySafe, true);
    assert.equal(bridge.definitions().find(row => row.name === 'submit_recipe').concurrencySafe, false);
    await assert.rejects(call(bridge, 'bad', { tool: 'probe', args: 'not-an-array' }), { code: 'MODEL_TOOL_INPUT_INVALID' });
    const envelope = await call(bridge);
    await assert.rejects(call(bridge, 'call-1', { tool: 'another', args: [] }), { code: 'DSH_OPERATION_CONFLICT' });
    await assert.rejects(bridge.execute({ ...envelope, jobId: 'other' }), { code: 'DSH_BRIDGE_IDENTITY' });
    await assert.rejects(bridge.execute({ ...envelope, arguments: { tool: 'another', args: [] } }), { code: 'DSH_OPERATION_CONFLICT' });
    await assert.rejects(createDshToolBridge({ ...options, binding: { ...options.binding, sessionId: 'new' } }), { code: 'DSH_BRIDGE_IDENTITY' });
  } finally { await bridge.close(); }
}));

test('a read uses its durable business terminal receipt instead of four full snapshots', () => fixture(async options => {
  const snapshots = [];
  options.persist = async state => { snapshots.push(structuredClone(state)); };
  options.lab.readResource = async ({ file }) => {
    const content = await readFile(path.join(options.gameDir, file), 'utf8');
    return { content, offset: 0, returnedBytes: Buffer.byteLength(content), encoding: 'utf8', sourceIndex: 0 };
  };
  let bridge = await createDshToolBridge(options);
  const envelope = await bridge.allocateCall({ toolCallId: 'read-once', toolName: 'read_resource', arguments: { root: 'source', file: 'story.json' } });
  assert.equal(snapshots.length, 0, 'read allocation has no mutation intent to snapshot');
  await bridge.execute(envelope);
  assert.equal(snapshots.length, 1, 'business completion receipt owns the durable read state');
  await bridge.close();
  options.state = snapshots[0];
  bridge = await createDshToolBridge(options);
  try {
    const recovered = await bridge.reconcile(envelope.operationId);
    assert.equal(recovered.status, 'reconciled');
    assert.match(recovered.output.content, /A test story/);
  } finally { await bridge.close(); }
}));

test('a lost bridge completion is recovered from the original business terminal receipt', () => fixture(async options => {
  let executions = 0;
  options.lab.runTool = async () => ({ invocation: ++executions });
  let bridge = await createDshToolBridge(options);
  const envelope = await call(bridge);
  await bridge.execute(envelope); await bridge.close();
  const row = options.state.dshToolBridge.operations[envelope.operationId];
  row.status = 'executing'; delete row.outputEvidenceId;
  bridge = await createDshToolBridge(options);
  try {
    const recovered = await bridge.reconcile(envelope.operationId);
    assert.equal(recovered.status, 'reconciled');
    assert.equal(recovered.output.invocation, 1);
    assert.equal((await bridge.execute(envelope)).invocation, 1);
    assert.equal(executions, 1);
  } finally { await bridge.close(); }
}));

test('large saved bridge outputs are capacity-projected on both receipt recovery paths without rerunning', () => fixture(async options => {
  let executions = 0;
  options.connection = { contextWindow: 1048576, maxOutputTokens: 4096 };
  options.lab.runTool = async () => ({ content: 'large saved neutral evidence\n'.repeat(4000), invocation: ++executions });
  let bridge = await createDshToolBridge(options);
  const envelope = await call(bridge);
  await bridge.execute(envelope);
  await bridge.close();
  const largeSaved = await createEvidenceStore(options.workspaceDir).save({ content: 'large saved evidence\n'.repeat(4000) });
  options.state.dshToolBridge.operations[envelope.operationId].outputEvidenceId = largeSaved.evidenceId;
  options.connection = { contextWindow: 16384, maxOutputTokens: 4096 };
  bridge = await createDshToolBridge(options);
  try {
    const saved = await bridge.reconcile(envelope.operationId);
    assert.ok(JSON.stringify(saved.output).length <= 4096);
    assert.equal(saved.output.nextCall?.tool, 'read_evidence');
    delete options.state.dshToolBridge.operations[envelope.operationId].outputEvidenceId;
    const terminal = await bridge.reconcile(envelope.operationId);
    assert.ok(JSON.stringify(terminal.output).length <= 4096);
    assert.ok(terminal.output.evidenceId);
    assert.equal(executions, 1);
  } finally { await bridge.close(); }
}));

test('an interrupted mutation with no terminal proof is reported, not blindly repeated', () => fixture(async options => {
  let executions = 0;
  options.lab.runTool = async () => { executions++; return {}; };
  const bridge = await createDshToolBridge(options);
  try {
    const envelope = await call(bridge);
    options.state.dshToolBridge.operations[envelope.operationId].status = 'executing';
    const recovered = await bridge.reconcile(envelope.operationId);
    assert.equal(recovered.status, 'pending-reconciliation');
    await assert.rejects(bridge.execute(envelope), { code: 'DSH_OPERATION_RECONCILIATION' });
    assert.equal(executions, 0);
  } finally { await bridge.close(); }
}));

test('accepted data survive a lost integration callback and reconcile without resubmission', () => fixture(async options => {
  let submissions = 0, integrations = 0, available = false;
  const extraction = { workspaceDir: options.workspaceDir, units: [{ id: 'story-1', source: 'A test story.',
    kind: 'dialogue', context: { file: 'story.json' }, locator: { file: 'story.json', pointer: '/text' } }],
    binding: { recipeId: 'recipe-1' } };
  options.lab.submitRecipe = async () => { submissions++; return { recipeId: 'recipe-1' }; };
  options.lab.extractRecipe = async () => extraction;
  options.onAcceptedBatch = async () => { if (!available) throw Object.assign(new Error('Host unavailable'), { code: 'INTEGRATION_PENDING' }); integrations++; };
  let bridge = await createDshToolBridge(options);
  const envelope = await bridge.allocateCall({ toolCallId: 'submit', toolName: 'submit_recipe',
    arguments: { candidateId: 'candidate-1', validationId: 'proof-1', metadata: {} } });
  await assert.rejects(bridge.execute(envelope), { code: 'INTEGRATION_PENDING' });
  await bridge.close();
  available = true;
  bridge = await createDshToolBridge(options);
  try {
    const recovered = await bridge.reconcile(envelope.operationId);
    assert.equal(recovered.output.accepted, true);
    assert.equal(recovered.output.taskComplete, true);
    assert.equal(bridge.session.result().status, 'verified');
    assert.equal(bridge.session.partialExtractions()[0].units.length, 1);
    assert.equal(submissions, 1); assert.equal(integrations, 1);
  } finally { await bridge.close(); }
}));

test('external runtime ignores legacy stop clocks without relaxing business failures', () => fixture(async options => {
  options.state.windowStop = { message: 'Old window stopped' };
  options.lab.runTool = async () => { throw Object.assign(new Error('Actual tool failure'), { code: 'TOOL_REJECTED' }); };
  const session = adaptationTools({ ...options, runtimePolicy: 'external' });
  try {
    assert.equal(session.done(), false);
    for (let index = 0; index < 4; index++) {
      const output = await session.tools.run_tool.execute({ tool: 'probe', args: [] });
      assert.equal(output.error.code, 'TOOL_REJECTED');
      assert.equal(output.paused, false);
      assert.equal(output.mustChangeStrategy, undefined);
    }
    assert.equal(options.state.strategyDirective, undefined);
    const result = await finishAdaptationBusinessResult({ state: options.state, session,
      result: { status: 'needs-review', stopReason: 'runtime-idle' }, coverage: options.coverage });
    assert.equal(result.status, 'needs-review');
    assert.equal(result.continuation.action, 'pause');
    assert.equal(result.continuationNeeded, false);
  } finally { await session.close(); }
}));
