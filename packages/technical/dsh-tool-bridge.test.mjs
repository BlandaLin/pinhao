import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDshToolBridge } from './dsh-tool-bridge.mjs';
import { adaptationTools, extractionRepairSatisfied, finishAdaptationBusinessResult } from './adaptation.mjs';
import { createEvidenceStore } from './adaptation/evidence.mjs';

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

test('manage_work_items accepts all three wire record shapes and preserves host ownership of status', () => fixture(async options => {
  const bridge = await createDshToolBridge(options);
  try {
    let serial = 0;
    const record = async args => bridge.execute(await bridge.allocateCall({ toolName: 'manage_work_items', toolCallId: String(++serial),
      arguments: { action: 'record', file: 'story.json', ...args } }));
    const finding = { locator: { file: 'story.json', byteStart: 9, byteEnd: 22 }, selection: 'selected span',
      claim: 'Shown by the renderer', sourceEvidenceRefs: [], consumerEvidenceRefs: [], proposedNextAction: 'Inspect rendering' };
    const flat = await record(finding);
    assert.ok(flat.itemId);
    const split = await record({ finding });
    assert.equal(split.itemId, flat.itemId);
    assert.equal(split.revision, 2);
    const resource = await record({ finding: { claim: 'Inspect resource', blockers: [] } });
    assert.equal(resource.resource.path, 'story.json');
    assert.equal(resource.locator, null);
    assert.match((await record({ finding: { file: 'other.json' } })).error.message, /同一来源/);
    assert.match((await record({ finding: { status: 'accepted' } })).error.message, /host field/);
  } finally { await bridge.close(); }
}));

test('accepted extraction and final bound expression close the recorded work and stop the repair loop', () => fixture(async options => {
  const file = 'story.json', consumer = 'reader.js', script = 'draw(story.text)';
  await writeFile(path.join(options.gameDir, consumer), script);
  await writeFile(path.join(options.gameDir, 'notes.txt'), 'Notes');
  const sha = value => createHash('sha256').update(value).digest('hex');
  const candidate = { id: 'script-expression:reader', kind: 'script_display_expression_candidate', file: consumer,
    sourceHash: sha(script), sourceIndex: 0, byteStart: 5, byteEnd: 15, evidenceHash: sha('expression') };
  options.failure = { repairBundle: { phase: 'extract' } };
  options.coverage = { needsAdaptation: true, sourceContextHash: sha('source'), classifiedCandidates: [candidate] };
  options.verifyCoverage = async ({ coverageDecisions = [] }) => ({ ...options.coverage,
    coverageDecisions, needsAdaptation: !coverageDecisions.some(decision => decision.id === candidate.id) });
  options.lab.readResource = async ({ file }) => {
    const content = await readFile(path.join(options.gameDir, file), 'utf8');
    return { file, content, returnedBytes: content.length, sourceIndex: 0, sourceCount: 1 };
  };
  const locator = { file, pointer: '/text' }, unit = { id: 'line', source: 'A test story.', locator };
  const binding = { recipeId: 'recipe', candidateId: 'writer', validationId: 'proof', gameDir: options.gameDir,
    resourceHashes: { [file]: sha(await readFile(path.join(options.gameDir, file))) } };
  const extraction = { workspaceDir: options.workspaceDir, binding, units: [unit], validation: { display: 'passed' } };
  options.lab.submitRecipe = async () => ({ recipeId: binding.recipeId });
  options.lab.extractRecipe = async () => extraction;
  let bridge = await createDshToolBridge(options), serial = 0;
  const invoke = async (toolName, args) => bridge.execute(await bridge.allocateCall({ toolName, arguments: args, toolCallId: String(++serial) }));
  try {
    const item = await invoke('manage_work_items', { action: 'record', finding: { file, locator, selection: { file, text: unit.source } } });
    await invoke('read_resource', { root: 'source', file: consumer });
    const consumerId = Object.values(options.state.workItems).find(row => row.resource.path === consumer).itemId;
    await invoke('read_resource', { root: 'source', file: 'notes.txt' });
    const notesId = Object.values(options.state.workItems).find(row => row.resource.path === 'notes.txt').itemId;
    const partial = await invoke('submit_recipe', { candidateId: 'writer', validationId: 'proof', metadata: {} });
    assert.equal(partial.taskComplete, false);
    assert.equal(bridge.session.done(), false);
    assert.deepEqual(partial.workItemSettlement.autoClosedItemIds, [item.itemId]);
    assert.equal(partial.workItemSettlement.remainingCount, 2);
    assert.deepEqual(partial.workItemSettlement.remainingItemIds, [consumerId, notesId]);
    assert.deepEqual(partial.workItemSettlement.remainingItems.map(row => row.itemId), [consumerId, notesId]);
    assert.ok(partial.workItemSettlement.remainingItems.every(row => row.reason));
    assert.equal(options.state.workItems[item.itemId].acceptedBatchRefs[0].acceptedBatchId, partial.acceptedBatchId);

    // Reopen the partial repair and retain the verified extraction before the final coverage decision.
    await bridge.close();
    bridge = await createDshToolBridge({ ...options, initialExtractions: [extraction] });
    await bridge.session.control.restore();
    const complete = await invoke('record_coverage_decisions', { decisions: [{ id: candidate.id, evidenceHash: candidate.evidenceHash,
      disposition: 'bound-reference', unitIds: [unit.id], reason: 'Draw reads the exact accepted story field.' }] });
    assert.equal(complete.taskComplete, true, JSON.stringify(complete.error));
    assert.equal(bridge.session.done(), true);
    assert.deepEqual(complete.workItemSettlement, { autoClosedItemIds: [consumerId, notesId], remainingCount: 0, remainingItemIds: [], remainingItems: [] });
    assert.equal(options.state.workItems[notesId].status, 'closed_observation');
    assert.deepEqual(options.state.workItems[notesId].artifacts.recipeIds, []);
    assert.match(complete.nextAction, /可直接结束适配/);
    const saved = await createEvidenceStore(options.workspaceDir).load(complete.evidenceId);
    assert.deepEqual(saved.value.workItemSettlement, complete.workItemSettlement);
    assert.equal(bridge.session.result().units[0].id, unit.id);
    assert.equal(extractionRepairSatisfied(options.failure, options.state, [extraction]), true);
    assert.equal(extractionRepairSatisfied(options.failure, options.state, []), false);
    assert.equal(extractionRepairSatisfied({ repairBundle: { phase: 'build' } }, options.state, [extraction]), false);
  } finally { await bridge.close(); }
}));

test('accepted deck.cards recipe settles its trailing-newline consumer item and releases done()', () => fixture(async options => {
  const file = 'deck.cards', consumer = 'board.gd';
  const first = 'All ropes on deck.', second = 'Listen for the second bell.', text = `${first}\n${second}\n`;
  await writeFile(path.join(options.gameDir, file), text);
  await writeFile(path.join(options.gameDir, consumer), 'draw(FileAccess.get_file_as_string("res://deck.cards"))\n');
  const sha = value => createHash('sha256').update(value).digest('hex');
  const byteStart = Buffer.byteLength(`${first}\n`), byteEnd = byteStart + Buffer.byteLength(second);
  options.coverage = { needsAdaptation: false };
  options.lab.submitRecipe = async () => ({ recipeId: 'recipe' });
  options.lab.extractRecipe = async () => ({ workspaceDir: options.workspaceDir,
    binding: { recipeId: 'recipe', gameDir: options.gameDir, resourceHashes: { [file]: sha(text) } },
    units: [{ id: 'deck.cards:caption-1', source: second, locator: { file, byteStart, byteEnd } }] });
  const bridge = await createDshToolBridge(options);
  let serial = 0;
  const invoke = async (toolName, args) => bridge.execute(await bridge.allocateCall({ toolName, arguments: args, toolCallId: String(++serial) }));
  try {
    const item = await invoke('manage_work_items', { action: 'record', finding: { file,
      locator: { file, byteStart, byteEnd: byteEnd + 1 },
      claim: 'deck.cards 第二行由 board.gd 的显示表达式绘制，需要先扩权到 deck.cards',
      proposedNextAction: '申请把 deck.cards 纳入写入范围' } });
    const submitted = await invoke('submit_recipe', { candidateId: 'writer', validationId: 'proof', metadata: { itemIds: [item.itemId] } });
    assert.equal(submitted.error, undefined, JSON.stringify(submitted));
    assert.ok(submitted.workItemSettlement.autoClosedItemIds.includes(item.itemId), JSON.stringify(submitted.workItemSettlement));
    assert.equal(submitted.workItemSettlement.remainingCount, 0);
    assert.equal(submitted.taskComplete, true);
    assert.equal(bridge.session.done(), true);
  } finally { await bridge.close(); }
}));

test('a technical snapshot settles only its selected original and preserves unmatched findings on recovery', () => fixture(async options => {
  const primary = path.join(options.workspaceDir, 'primary'), other = path.join(options.workspaceDir, 'secondary');
  const file = 'story.json', text = '{"a":"Alpha","b":"Beta"}', sha256 = createHash('sha256').update(text).digest('hex');
  for (const root of [primary, other]) {
    await mkdir(root); await writeFile(path.join(root, file), text);
  }
  await writeFile(path.join(options.gameDir, file), text);
  await writeFile(options.gameDir + '.snapshot.json', JSON.stringify({ source: primary, sourceRoots: [primary, other],
    files: [{ relative: file, sourceIndex: 1, sha256 }] }));
  options.readDir = primary;
  options.readRoots = [primary, other];
  options.coverage = { needsAdaptation: false };
  options.verifyCoverage = async () => options.coverage;
  options.lab.readResource = async ({ sourceIndex }) => ({ file, content: text, returnedBytes: text.length, sourceIndex, sourceCount: 2 });
  options.lab.submitRecipe = async () => ({ recipeId: 'alpha' });
  const extraction = { workspaceDir: options.workspaceDir, binding: { recipeId: 'alpha', validationId: 'proof',
    gameDir: options.gameDir, resourceHashes: { [file]: sha256 } }, units: [{ id: 'alpha', source: 'Alpha', locator: { file, pointer: '/a' } }] };
  options.lab.extractRecipe = async () => extraction;
  let available = false, serial = 0;
  options.onAcceptedBatch = async () => { if (!available) throw new Error('Integration temporarily unavailable'); };
  let bridge = await createDshToolBridge(options);
  const invoke = async (toolName, args) => bridge.execute(await bridge.allocateCall({ toolName, arguments: args, toolCallId: String(++serial) }));
  const record = (sourceIndex, details) => invoke('manage_work_items', { action: 'record', finding: { file, sourceIndex, ...details } });
  try {
    const chosen = await record(1, { locator: { pointer: '/a' }, selection: 'Alpha' });
    const sameBytesOtherRoot = await record(0, { locator: { pointer: '/a' }, selection: 'Alpha' });
    const unmatched = await record(1, { locator: { pointer: '/b' }, selection: 'Beta' });
    const unlocated = await record(1, { selection: { text: 'Beta' }, claim: 'Find the other line', blockers: ['Missing location'] });
    await invoke('read_resource', { root: 'source', sourceIndex: 1, file, encoding: 'utf8' });
    const submit = await bridge.allocateCall({ toolCallId: 'submit', toolName: 'submit_recipe',
      arguments: { candidateId: 'writer', validationId: 'proof', metadata: {} } });
    await assert.rejects(bridge.execute(submit), { code: 'INTEGRATION_PENDING' });
    await bridge.close();
    available = true;
    bridge = await createDshToolBridge(options);
    await bridge.session.control.restore();
    const recovered = (await bridge.reconcile(submit.operationId)).output;
    assert.equal(bridge.session.done(), false);
    assert.equal(recovered.taskComplete, false);
    assert.deepEqual(recovered.nextCall, { tool: 'manage_work_items', input: { action: 'list', limit: 12 } });
    assert.deepEqual(recovered.workItemSettlement.autoClosedItemIds, [chosen.itemId]);
    assert.deepEqual(new Set(recovered.workItemSettlement.remainingItemIds), new Set([unmatched.itemId, unlocated.itemId, sameBytesOtherRoot.itemId]));
    assert.equal(options.state.workItems[unlocated.itemId].claim, 'Find the other line');
    assert.deepEqual(options.state.workItems[unlocated.itemId].blockers, ['Missing location']);
    const live = await invoke('submit_recipe', { candidateId: 'writer', validationId: 'proof', metadata: {} });
    assert.equal(live.taskComplete, false);
    assert.equal(live.workItemSettlement.remainingCount, 3);
    assert.equal(bridge.session.done(), false);
  } finally { await bridge.close(); }
}));

test('DSH publishes the engine and assignment tools through both direct schemas and the trusted tool enum', () => fixture(async options => {
  const trustedToolCatalog = ['native_probe', 'native_review', 'native_review_decide', 'native_accept'].map(name => ({ name }));
  for (const [engine, native, embedded] of [['Godot', false, false], [' godot 4.4.1 ', false, false],
    ['Unity', true, false], ['MV', false, true], ['RPG Maker MZ', false, true]]) {
    const bridge = await createDshToolBridge({ ...options, project: { ...options.project, engine }, trustedToolCatalog,
      state: structuredClone(options.state), assignment: { id: 'carrier', files: ['story.json'] },
      binding: { ...options.binding, jobId: 'carrier' } });
    try {
      const definitions = new Map(bridge.definitions().map(tool => [tool.name, tool]));
      for (const name of ['inspect_context', 'inspect_coverage', 'inspect_units', 'read_resource', 'list_files', 'search_files',
        'run_workspace', 'write_workspace_file', 'write_text_adapter', 'write_adapter', 'write_python_adapter', 'write_literal_adapter',
        'write_table_adapter', 'validate_adapter', 'submit_recipe', 'request_scope_change', 'record_coverage_decisions', 'copy_source_files']) {
        assert.ok(definitions.has(name), `${engine}: ${name}`);
      }
      assert.equal(definitions.has('native_review'), native);
      assert.equal(definitions.has('native_review_decide'), native);
      assert.equal(definitions.has('write_embedded_text_adapter'), embedded);
      assert.deepEqual(definitions.get('run_tool').parameters.properties.tool.enum, ['native_probe']);
      if (!native) {
        await assert.rejects(bridge.allocateCall({ toolCallId: 'unavailable', toolName: 'native_review', arguments: {} }),
          { code: 'MODEL_TOOL_NOT_AVAILABLE' });
        await assert.rejects(call(bridge, 'indirect', { tool: 'native_review', args: [] }), { code: 'MODEL_TOOL_INPUT_INVALID' });
      }
      const context = await bridge.session.tools.inspect_context.execute({});
      assert.deepEqual(context.tools.trusted.map(tool => tool.name), native
        ? ['native_probe', 'native_review', 'native_review_decide'] : ['native_probe']);
      if (engine.includes('4.4')) assert.equal(context.operationGuide.manualId, 'godot');
    } finally { await bridge.close(); }
  }
}));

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
    binding: { recipeId: 'recipe-1', gameDir: options.gameDir,
      resourceHashes: { 'story.json': createHash('sha256').update(await readFile(path.join(options.gameDir, 'story.json'))).digest('hex') } } };
  options.lab.submitRecipe = async () => { submissions++; return { recipeId: 'recipe-1' }; };
  options.lab.extractRecipe = async () => extraction;
  options.onAcceptedBatch = async () => { if (!available) throw Object.assign(new Error('Host unavailable'), { code: 'INTEGRATION_PENDING' }); integrations++; };
  let bridge = await createDshToolBridge(options);
  const item = await bridge.execute(await bridge.allocateCall({ toolName: 'manage_work_items', toolCallId: 'finding',
    arguments: { action: 'record', finding: { file: 'story.json', locator: { pointer: '/text' } } } }));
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
    assert.deepEqual(recovered.output.workItemSettlement, { autoClosedItemIds: [item.itemId], remainingCount: 0, remainingItemIds: [], remainingItems: [] });
    assert.equal(options.state.workItems[item.itemId].status, 'accepted');
    assert.equal((await bridge.reconcile(envelope.operationId)).output.receiptId, recovered.output.receiptId);
    assert.equal(bridge.session.result().status, 'verified');
    assert.equal(bridge.session.partialExtractions()[0].units.length, 1);
    assert.equal(submissions, 1); assert.equal(integrations, 1);
  } finally { await bridge.close(); }
}));

test('incremental submissions stay open for remaining batches and duplicate locations after recovery', () => fixture(async options => {
  options.project.adaptationRequest = { kind: 'incremental-recheck', missingClues: ['Missing chapter dialogue'] };
  options.coverage = { needsAdaptation: false };
  options.verifyCoverage = async () => options.coverage;
  options.lab.submitRecipe = async ({ candidateId }) => ({ recipeId: candidateId });
  options.lab.extractRecipe = async ({ recipeId }) => ({ workspaceDir: path.join(options.workspaceDir, recipeId),
    binding: { recipeId }, units: [{ id: recipeId, source: `Line ${recipeId}.`, locator: { file: 'story.json', pointer: `/${recipeId}` } }] });
  const existing = new Set(['old']);
  let available = false;
  options.onAcceptedBatch = async record => {
    if (!available) throw Object.assign(new Error('Host unavailable'), { code: 'INTEGRATION_PENDING' });
    const id = record.payload.recipeId, addedUnits = existing.has(id) ? 0 : 1;
    existing.add(id);
    return { addedUnits };
  };
  let bridge = await createDshToolBridge(options);
  const submit = (id, extra = {}) => bridge.allocateCall({ toolCallId: id, toolName: 'submit_recipe',
    arguments: { candidateId: id, validationId: 'proof', metadata: {}, ...extra } });
  const first = await submit('one', { moreBatches: true });
  await assert.rejects(bridge.execute(first), { code: 'INTEGRATION_PENDING' });
  await bridge.close();
  available = true;
  bridge = await createDshToolBridge(options);
  try {
    const recovered = (await bridge.reconcile(first.operationId)).output;
    assert.equal(recovered.addedUnits, 1);
    assert.equal(recovered.taskComplete, false);
    for (const [id, extra, expectedAdded, expectedComplete] of [
      ['two', { moreBatches: true }, 1, false], ['old', {}, 0, false], ['last', {}, 1, true],
    ]) {
      const receipt = await bridge.execute(await submit(id, extra));
      assert.equal(receipt.addedUnits, expectedAdded);
      assert.equal(receipt.taskComplete, expectedComplete);
      assert.equal(bridge.session.done(), expectedComplete);
    }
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
