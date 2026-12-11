import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, cp, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createAdapterLab } from './adaptation/adapter-lab.mjs';
import { createTextAdapter } from './adaptation/text-adapter.mjs';
import { createAdaptationBudget } from '../core/adaptation-budget.mjs';
import { createStore } from '../core/store.mjs';
import { createAcceptanceLedger, readAcceptedBatch } from '../core/accepted-batches.mjs';
import { readAdaptationState } from './adaptation.mjs';
import { createFixedDshHarness, runDshAdaptation } from './dsh-runner.mjs';
import { runAdaptationPool } from './adaptation-pool.mjs';
import { createDshModelRelay } from './dsh-model-relay.mjs';

const pythonPath = path.resolve(process.env.PINHAO_TEST_PYTHON ?? 'local/runtime/python/python.exe');
const model = 'pinhao-runtime-local-fixture';
const selectedRuntime = process.env.PINHAO_DSH_TEST_RUNTIME;
function runtimeSkipReason(localDir, override) {
  if (override || existsSync(path.join(localDir, 'dsh-runtime/pinhao-runtime-provenance.json'))) return false;
  const sdk = path.join(localDir, 'upstream/deepseek-harness/packages/sdk/client');
  if (existsSync(path.join(sdk, 'src/index.ts')) || existsSync(path.join(sdk, 'lib/index.js'))) return false;
  return 'Neither a packaged DSH runtime nor a local SDK checkout is available';
}
const runtimeCheck = { skip: runtimeSkipReason(fileURLToPath(new URL('../../local/', import.meta.url)), selectedRuntime) };

test('runtime integration runs with a packaged runtime, SDK checkout or explicit override', async t => {
  const local = await mkdtemp(path.join(os.tmpdir(), 'dsh-discovery-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  assert.match(runtimeSkipReason(local), /DSH runtime/);
  assert.equal(runtimeSkipReason(local, 'explicit-runtime'), false);
  for (const marker of ['dsh-runtime/pinhao-runtime-provenance.json', 'upstream/deepseek-harness/packages/sdk/client/src/index.ts',
    'upstream/deepseek-harness/packages/sdk/client/lib/index.js']) {
    const entry = path.join(local, marker);
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '');
    assert.equal(runtimeSkipReason(local), false, marker);
    await unlink(entry);
  }
});
const sentinel = 'PINHAO_SECRET_HOST_ROOT_SENTINEL';
const privateRootPrefix = `测试 路径 ${sentinel}-`;
function assertPrivateRequests(rawBodies, root) {
  assert.ok(rawBodies.length && root.includes(sentinel));
  const forward = root.replaceAll('\\', '/');
  const privateForms = [sentinel, root, forward, JSON.stringify(root).slice(1, -1), encodeURI(forward), encodeURIComponent(root)];
  for (const [index, body] of rawBodies.entries()) {
    for (const form of privateForms) assert.equal(body.includes(form), false, `private host path in HTTP request ${index + 1}`);
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function completion(message, index, body) {
  const { _finishReason, ...content } = message;
  const promptTokens = Math.ceil(Buffer.byteLength(JSON.stringify(body), 'utf8') / 3);
  const completionTokens = Math.ceil(Buffer.byteLength(JSON.stringify(content), 'utf8') / 3);
  return { id: `fixture-${index}`, object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, message: { role: 'assistant', ...content }, finish_reason: _finishReason ?? (message.tool_calls ? 'tool_calls' : 'stop') }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens, cost: 0 } };
}
const tool = (name, args, id) => ({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
function receiptFrom(messages) {
  let found;
  const visit = value => {
    if (typeof value === 'string') { try { visit(JSON.parse(value)); } catch {} return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.receiptId === 'string' && typeof value.evidenceId === 'string') found ??= value.receiptId;
    for (const item of Object.values(value)) visit(item);
  };
  for (const message of messages.filter(row => row.role === 'tool')) visit(message.content);
  return found;
}
async function provider(t, action) {
  const requests = [], rawBodies = [];
  const server = createServer(async (input, output) => {
    try {
      const chunks = []; for await (const part of input) chunks.push(part);
      const raw = Buffer.concat(chunks).toString('utf8');
      rawBodies.push(raw);
      const body = JSON.parse(raw); requests.push(body);
      const message = await action(body, requests.length, input.headers);
      if (message._httpError) {
        output.writeHead(message._httpError.status, { 'content-type': 'application/json' });
        output.end(JSON.stringify(message._httpError.body));
        return;
      }
      if (message._stream) {
        output.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        for (const delta of message._stream) output.write(`data: ${JSON.stringify({ id: `stream-${requests.length}`, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        output.write(`data: ${JSON.stringify({ id: `stream-${requests.length}`, model, choices: [{ index: 0, delta: {}, finish_reason: message._streamFinishReason ?? 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000, cost: 0 } })}\n\n`);
        output.write('data: [DONE]\n\n');
        if (message._afterDoneMs) await delay(message._afterDoneMs);
        output.end();
        return;
      }
      output.writeHead(200, { 'content-type': 'application/json' });
      output.end(JSON.stringify(completion(message, requests.length, body)));
    } catch (error) { output.writeHead(500, { 'content-type': 'application/json' }); output.end(JSON.stringify({ error: { message: String(error.message) } })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { requests, rawBodies, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
async function fixture(t, baseUrl, { maxHttp = 2, name = 'neutral', workspaceSegments = [], rootPrefix = 'pinhao-dsh-runtime-' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), rootPrefix));
  const gameDir = path.join(root, 'game'), workspaceDir = path.join(root, ...workspaceSegments, 'work');
  await mkdir(gameDir); await mkdir(workspaceDir, { recursive: true });
  await writeFile(path.join(gameDir, 'story.json'), '{"text":"A complete neutral story."}');
  let project = { id: `fixture-${name}`, name, engine: 'Godot', sourceFingerprint: `source-${name}`, sourceDir: gameDir, workspaceDir: path.join(root, 'project') };
  const budget = createAdaptationBudget({ readProject: () => project, patchProject: (_id, patch) => { project = { ...project, ...patch }; }, transaction: (_id, action) => action() });
  const owner = budget.forRequest(project.id, 'request', { limits: { maxHttpAttempts: maxHttp, maxWindows: 1 }, historyCoverage: 'complete' });
  owner.openWindow({ windowId: 'window' });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), execution: { pythonPath, authorize: async ({ projectId }) => projectId === project.id } });
  t.after(async () => {
    await lab.closeExecution();
    if (process.env.PINHAO_DSH_TEST_ARTIFACT_DIR) {
      const output = path.resolve(process.env.PINHAO_DSH_TEST_ARTIFACT_DIR, path.basename(root));
      await mkdir(path.dirname(output), { recursive: true });
      await cp(root, output, { recursive: true });
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const progress = [];
  return { root, gameDir, workspaceDir, project, lab, owner, progress, options: {
    connection: { baseUrl, model, apiKey: 'neutral-local-only', contextWindow: 1048576, maxOutputTokens: 65536 }, project, gameDir, workspaceDir,
    statePath: path.join(root, 'state.jsonl'), inventory: {}, coverage: { needsAdaptation: true, summary: {} }, lab,
    requestContext: { owner, projectId: project.id, adaptationRequestId: 'request', windowId: 'window', jobId: 'coordinator', purpose: 'adaptation' },
    onProgress: value => { progress.push(value); }, dsh: { ...(selectedRuntime ? { sourceRoot: selectedRuntime } : {}), initialWaitMs: 1000, initializeTimeoutMs: 30000 },
  } };
}

test('technical HTTP requests expose logical roots while accepted evidence still resolves locally', { ...runtimeCheck, timeout: 120000 }, async t => {
  const resultFor = (body, id) => JSON.parse(body.messages.find(row => row.tool_call_id === id).content);
  const local = await provider(t, (body, index) => {
    switch (index) {
      case 1:
        assert.match(JSON.stringify(body.messages), /<source>/);
        return tool('inspect_context', {}, 'context');
      case 2: {
        const { executionContext } = resultFor(body, 'context');
        assert.equal(executionContext.sourceDir, '<source>');
        assert.equal(executionContext.workDir, '<work>');
        return tool('read_resource', { root: 'source', file: '<source>/missing.json' }, 'missing');
      }
      case 3: {
        const missing = resultFor(body, 'missing');
        assert.equal(missing.error.code, 'ENOENT');
        assert.match(missing.error.message, /<source>.*missing.json/);
        return tool('read_evidence', { evidenceId: missing.evidenceId, pointer: '/error/message' }, 'saved-error');
      }
      case 4:
        assert.match(resultFor(body, 'saved-error').content, /<source>.*missing.json/);
        return tool('read_failure', {}, 'failure');
      case 5:
        assert.match(resultFor(body, 'failure').failure.message, /<work>/);
        return tool('inspect_coverage', {}, 'coverage');
      case 6:
        return tool('write_text_adapter', { id: 'logical-root-story', candidateIds: [resultFor(body, 'coverage').dynamicCandidates[0].id] }, 'write');
      case 7:
        return tool('validate_adapter', { candidateId: resultFor(body, 'write').candidateId }, 'validate');
      case 8: {
        const validation = resultFor(body, 'validate');
        assert.equal(validation.passed, true);
        return tool(validation.nextCall.tool, validation.nextCall.input, 'submit');
      }
      default: return { content: 'The host has accepted the recipe.' };
    }
  });
  const f = await fixture(t, local.baseUrl, { rootPrefix: privateRootPrefix, maxHttp: 9 });
  const raw = await readFile(path.join(f.gameDir, 'story.json'));
  const failure = { code: 'SYNTHETIC', message: [f.workspaceDir, f.gameDir.replaceAll('\\', '/'),
    JSON.stringify(f.gameDir), encodeURIComponent(f.workspaceDir)].join(' | ') };
  const result = await runDshAdaptation({ ...f.options, failure, coverage: { needsAdaptation: true,
    dynamicCandidates: [{ file: 'story.json', source: JSON.parse(raw).text, classification: 'display_unresolved', locator: { file: 'story.json', pointer: '/text' } }] } });
  assertPrivateRequests(local.rawBodies, f.root);
  assert.ok(local.requests.length >= 8);
  assert.equal(result.status, 'verified', JSON.stringify(result.error));
  const saved = await readAdaptationState(f.options.statePath);
  assert.equal(saved.backend.workspace, f.workspaceDir);
  const [receipt] = saved.acceptedReceiptRefs;
  assert.ok(receipt.receiptFile.startsWith(f.project.workspaceDir + path.sep));
  const extraction = await readAcceptedBatch({ directory: path.dirname(receipt.receiptFile), record: receipt });
  assert.equal(extraction.units[0].source, JSON.parse(raw).text);
  assert.deepEqual(await readFile(path.join(f.gameDir, 'story.json')), raw);
});

test('T01/T07: actual pinned runtime and tool bridge return quick script output without fake verification', { ...runtimeCheck, timeout: 120000 }, async t => {
  const local = await provider(t, async (_body, index) => index === 1
    ? tool('run_workspace', { program: 'python', args: ['-c', "print('quick-committed-output')"] }, 'quick-script')
    : { content: 'The job is complete and verified.' });
  const f = await fixture(t, local.baseUrl);
  const result = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 2, JSON.stringify(result.error));
  const output = local.requests[1].messages.find(message => message.role === 'tool');
  assert.ok(output, JSON.stringify(local.requests[1].messages));
  assert.match(JSON.stringify(output), /quick-committed-output/);
  assert.match(JSON.stringify(output), /completed/);
  assert.equal(local.requests[0].tools.filter(row => row.function.name === 'run_workspace').length, 1);
  assert.equal(result.status, 'needs-review');
  assert.equal(result.stopReason, 'ADAPTATION_BUDGET_EXHAUSTED');
  assert.equal(f.owner.snapshot().httpSentKnown, 2);
  assert.ok(f.progress.some(value => value.phase === 'runtime-ready'));
  const state = await readAdaptationState(f.options.statePath);
  assert.equal(state.backend.name, 'dsh');
  assert.equal(state.backend.backendVersion, '22ddee3792402c3e70ec5f86a63c3e3e895a2f60');
  await assert.rejects(readFile(path.join(state.backend.runtimeHome, 'runner.lock')), { code: 'ENOENT' });
  const frozen = await readFile(f.options.statePath);
  await assert.rejects(runDshAdaptation({ ...f.options, project: { ...f.project, id: 'foreign-project' },
    requestContext: { ...f.options.requestContext, projectId: 'foreign-project' } }), { code: 'DSH_SESSION_IDENTITY' });
  assert.deepEqual(await readFile(f.options.statePath), frozen, 'foreign caller cannot rewrite the owner checkpoint');
});

test('DSH uses four upstream sends for three JSON-only turns and stops only on structured refusal', { ...runtimeCheck, timeout: 120000 }, async t => {
  const local = await provider(t, (body, index) => {
    if (body.stream) return { _httpError: { status: 422, body: { error: { message: 'Streaming is not supported' } } } };
    if (index === 4) return { content: null, refusal: 'Declined', _finishReason: 'stop' };
    return { content: 'I cannot complete this task.' };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 5 });
  const result = await runDshAdaptation(f.options);
  assert.deepEqual(local.requests.map(body => body.stream), [true, false, false, false]);
  assert.equal(f.owner.snapshot().httpSentKnown, 4);
  assert.equal(result.status, 'needs-review');
  assert.equal(result.stopReason, 'MODEL_REFUSAL');
  assert.equal((await readAdaptationState(f.options.statePath)).error.category, 'model_refusal');
});

test('DSH persists a native Anthropic SSE refusal in its checkpoint and request diagnostics', { ...runtimeCheck, timeout: 120000 }, async t => {
  const f = await fixture(t, 'https://native-refusal-fixture.invalid/v1');
  f.options.connection.protocol = 'anthropic';
  const events = [{ type: 'message_start', message: { id: 'refused', model, usage: { input_tokens: 3 } } },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 1 } }, { type: 'message_stop' }];
  f.options.dsh.relayFactory = options => createDshModelRelay({ ...options, fetchImpl: async () =>
    new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }) });
  const result = await runDshAdaptation(f.options);
  assert.equal(result.status, 'needs-review');
  assert.equal(result.stopReason, 'MODEL_REFUSAL');
  assert.equal(f.owner.snapshot().httpSentKnown, 1);
  const state = await readAdaptationState(f.options.statePath);
  assert.equal(state.stopReasonCode, 'MODEL_REFUSAL');
  assert.equal(state.continuation.reasonCode, 'MODEL_REFUSAL');
  assert.equal(state.error.category, 'model_refusal');
  const receipt = JSON.parse(await readFile(path.join(f.workspaceDir, 'requests', state.backend.pendingPrompt.httpAttemptId, 'result.json'), 'utf8'));
  assert.equal(receipt.error.code, 'MODEL_REFUSAL');
  assert.equal(receipt.summary.finishReason, 'content_filter');
  assert.equal(receipt.summary.usage.totalTokens, 4);
});

test('T01: keyless loopback SDK completes SSE tool calls before EOF and replays their exact reasoning', { ...runtimeCheck, timeout: 120000 }, async t => {
  const reasoning = ' Inspect the execution context.\nCheck the coverage. ';
  const upstreamAuthorization = [];
  const local = await provider(t, async (_body, index, headers) => {
    upstreamAuthorization.push(headers.authorization);
    return index === 1 ? {
      _stream: [{ role: 'assistant', reasoning_content: reasoning.slice(0, 17) },
        { reasoning_content: reasoning.slice(17), tool_calls: [
          { index: 0, id: 'inspect-context-stream', type: 'function', function: { name: 'inspect_context', arguments: '{}' } },
          { index: 1, id: 'inspect-coverage-stream', type: 'function', function: { name: 'inspect_coverage', arguments: '{}' } },
        ] }], _streamFinishReason: 'tool_calls', _afterDoneMs: 750,
    } : { content: 'The saved context and coverage are available; no adapter has been verified.' };
  });
  const f = await fixture(t, local.baseUrl, { name: 'sse-tool-terminal-before-eof' });
  delete f.options.connection.apiKey;
  const result = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 2, JSON.stringify({ stopReason: result.stopReason, error: result.error }));
  assert.deepEqual(upstreamAuthorization, [undefined, undefined]);
  const assistant = local.requests[1].messages.find(message => message.tool_calls?.some(call => call.id === 'inspect-context-stream'));
  assert.equal(assistant?.reasoning_content, reasoning);
  const calls = local.requests[1].messages.filter(message => message.role === 'tool');
  assert.ok(calls.some(message => message.tool_call_id === 'inspect-context-stream'), JSON.stringify(calls));
  assert.ok(calls.some(message => message.tool_call_id === 'inspect-coverage-stream'), JSON.stringify(calls));
  assert.equal(result.stopReason, 'ADAPTATION_BUDGET_EXHAUSTED');
  assert.equal(f.owner.snapshot().httpSentKnown, 2);
  assert.notEqual(result.status, 'verified');
});

function malformedCall(name, index) {
  return { content: null, tool_calls: [{ id: `bad-${index}`, type: 'function', function: { name, arguments: '{"unfinished":"value' } }] };
}

for (const scenario of ['JavaScript', 'truncated JavaScript', 'malformed JavaScript', 'interrupted JavaScript', 'Python v2', 'Python v2 UTF-16BE']) {
const malformedFirst = scenario === 'malformed JavaScript';
test(scenario === 'interrupted JavaScript' ? 'WO-22: first-turn acceptance survives lost SDK notifications and publishes once'
  : malformedFirst ? 'L2: actual SDK recovers from malformed tool JSON and publishes the corrected adapter once'
  : `L2: actual SDK validates and submits a ${scenario} adapter into an accepted SQLite publication`, { ...runtimeCheck, timeout: 120000 }, async t => {
  const truncateFirst = scenario === 'truncated JavaScript';
  const python = scenario.startsWith('Python v2');
  const utf16 = scenario.endsWith('UTF-16BE');
  const manifest = { schemaVersion: python ? 2 : 1, ...(python && { verification: { status: 'proposal-only' } }),
    id: 'neutral-caption', version: '1.0.0', engine: 'Godot',
    license: 'GPL-3.0-or-later', scope: { files: ['story.json'] } };
  const code = python ? `import base64, json
def source(host): return base64.b64decode(host.readBytes('story.json'))
def detect(host,input): return 'text' in json.loads(source(host))
def extract(host,input):
    value = json.loads(source(host))
    return {'units':[{'id':'caption','source':value['text'],'locator':{'file':'story.json','pointer':'/text'}}]}
def validate(host,input): return True
def roundtrip(host,input): return host.writeBytes('story.json',host.readBytes('story.json'))
def build(host,input):
    raw = source(host)
    value = json.loads(raw)
    value['text'] = input['translations'].get('caption',value['text'])
    text = json.dumps(value,ensure_ascii=False)
    data = raw[:2] + text.encode('utf-16-be') if raw.startswith(bytes.fromhex('feff')) else text.encode('utf-8')
    host.writeBytes('story.json',base64.b64encode(data).decode('ascii'))
    return {}
def assemble(host,input): return {}
` : `({detect(){return true},extract(host){return {units:[{id:'caption',source:JSON.parse(host.readText('story.json')).text,locator:{file:'story.json',pointer:'/text'}}]}},validate(){return true},roundtrip(host){host.writeBytes('story.json',host.readBytes('story.json'));return {}},build(host,input){const value=JSON.parse(host.readText('story.json'));value.text=input.translations.caption??value.text;host.writeText('story.json',JSON.stringify(value));return {}},assemble(){return {}}})`;
  let written, validated, accepted, publications = 0;
  const resultFor = (body, id) => {
    const message = body.messages.find(row => row.role === 'tool' && row.tool_call_id === id);
    assert.ok(message, `the next actual model request must contain tool result ${id}`);
    return JSON.parse(message.content);
  };
  let businessCalls = 0;
  const local = await provider(t, async body => {
    if (JSON.stringify(body.messages).includes('You are now acting as a compaction engine')) {
      return { content: '## Critical Context\nInvestigate the neutral story and write an adapter. No adapter has been accepted; preserve host evidence references.' };
    }
    businessCalls++;
    if (truncateFirst && businessCalls === 1) return { _finishReason: 'length', content: 'Incomplete tool plan' };
    if (malformedFirst && businessCalls === 1) return malformedCall('write_adapter', 1);
    if (malformedFirst && businessCalls === 2) {
      const users = body.messages.filter(message => message.role === 'user');
      assert.match(JSON.stringify(users[0].content), /objective/);
      assert.match(JSON.stringify(users.at(-1).content), /write_adapter call with concise, valid JSON/);
      assert.ok(!body.messages.some(message => message.tool_call_id === 'bad-1'));
    }
    if (utf16 && businessCalls === 1) return tool('read_resource', { root: 'source', file: 'story.json' }, 'inspect-json');
    if (utf16 && businessCalls === 2) {
      const source = resultFor(body, 'inspect-json');
      assert.equal(source.textEncoding, 'utf-16be');
      assert.equal(JSON.parse(source.content).text, 'A complete neutral story.');
    }
    const index = businessCalls - (truncateFirst || malformedFirst || utf16 ? 1 : 0);
    if (index === 1) return tool(python ? 'write_python_adapter' : 'write_adapter', { manifest, code }, 'write-neutral-caption');
    if (index === 2) {
      written = resultFor(body, 'write-neutral-caption');
      assert.match(written.candidateId ?? '', /^candidate-/, JSON.stringify(written));
      return tool('validate_adapter', { candidateId: written.candidateId }, 'validate-neutral-caption');
    }
    if (index === 3) {
      validated = resultFor(body, 'validate-neutral-caption');
      assert.equal(validated.passed, true, JSON.stringify(validated));
      for (const check of ['stableIds', 'roundtrip', 'sample', 'structure']) assert.equal(validated.checks[check], 'passed');
      assert.match(validated.validationId, /^validation-/);
      assert.deepEqual(validated.nextCall, { tool: 'submit_recipe', input: {
        candidateId: written.candidateId, validationId: validated.validationId, metadata: {},
      } });
      return tool(validated.nextCall.tool, validated.nextCall.input, 'submit-validated-caption');
    }
    return { content: 'No additional changes are proposed.' };
  });
  const maxHttp = truncateFirst ? 8 : utf16 || malformedFirst ? 5 : 4;
  const f = await fixture(t, local.baseUrl, { maxHttp, name: 'sdk-acceptance-closure' });
  if (utf16) {
    const file = path.join(f.gameDir, 'story.json');
    const text = await readFile(file, 'utf8');
    await writeFile(file, Buffer.from('\uFEFF' + text, 'utf16le').swap16());
  }
  const before = await readFile(path.join(f.gameDir, 'story.json'));
  const store = createStore(path.join(f.root, 'database'));
  const ledger = createAcceptanceLedger({ store: { ...store, transaction: (_id, action) => store.transaction(action) },
    projectId: f.project.id, adaptationRequestId: 'request' });
  try {
    const options = { ...f.options, onAcceptedBatch: async record => {
      assert.equal(record.payload.candidateId, written.candidateId);
      assert.equal(record.payload.validationId, validated.validationId);
      const extraction = await readAcceptedBatch({ directory: path.dirname(record.receiptFile), record });
      assert.equal(extraction.units.length, 1);
      assert.equal(extraction.units[0].source, 'A complete neutral story.');
      ledger.enqueue(record);
      ledger.commit(record.id, () => {
        publications++;
        extraction.units.forEach((unit, position) => store.putUnit(f.project.id, unit, position));
        return { addedUnits: extraction.units.length, generation: publications };
      });
      accepted = { record, extraction };
    } };
    let result;
    if (scenario === 'interrupted JavaScript') {
      const sdk = await createFixedDshHarness({}, f.options.dsh);
      const proto = Object.getPrototypeOf(sdk.session()), run = proto.run;
      const interrupted = t.mock.method(proto, 'run', async function(prompt) {
        await run.call(this, prompt);
        throw Object.assign(new Error('Host lost the first SDK interval after acceptance'), { code: 'FIXTURE_INTERRUPT' });
      });
      const first = await runDshAdaptation(options);
      assert.equal(first.stopReason, 'FIXTURE_INTERRUPT');
      assert.equal(first.state.backend.sessionStarted, undefined);
      assert.equal(first.state.backend.pendingPrompt.settled, false);
      const count = local.requests.length;
      interrupted.mock.restore();
      result = await runDshAdaptation({ ...options, verifyCoverage: async ({ units }) => ({ needsAdaptation: !units.length }) });
      assert.equal(local.requests.length, count);
      assert.equal(result.state.backend.sessionId, first.state.backend.sessionId);
      assert.equal(result.state.backend.pendingPrompt.settled, true);
      assert.equal(result.state.backend.lastPromptReconciliation.outcome, 'host-verified');
      assert.deepEqual(result.state.acceptedReceiptRefs.map(row => row.id), [accepted.record.id]);
    } else result = await runDshAdaptation(options);
    assert.ok(validated && accepted, JSON.stringify({ status: result.status, error: result.error }));
    assert.ok(local.requests.length >= 3 && local.requests.length <= (truncateFirst ? 7 : maxHttp), 'allow recovery and a legitimate final SDK request, not repeated acceptance');
    assert.equal(f.owner.snapshot().httpSentKnown, local.requests.length);
    assert.equal(publications, 1);
    assert.equal(store.units(f.project.id).length, 1);
    assert.equal(store.units(f.project.id)[0].id, accepted.extraction.units[0].id);
    assert.equal(store.units(f.project.id)[0].source, accepted.extraction.units[0].source);
    assert.deepEqual(ledger.summary(), { accepted: 1, integrated: 1, pendingIntegration: 0, stale: 0 });
    assert.equal(result.status, 'verified', JSON.stringify(result.error));
    assert.equal(result.recipe?.recipeId ?? result.extractions[0].binding.recipeId, accepted.record.payload.recipeId);
    assert.equal(result.units.length, 1);
    assert.deepEqual(await readFile(path.join(f.gameDir, 'story.json')), before);
  } finally { store.close(); }
});
}

test('a published extraction repair ends at the last coverage decision without another model request', { ...runtimeCheck, timeout: 120000 }, async t => {
  const cluster = { file: 'notes.json', id: 'cluster-note', field: 'note', evidenceHash: 'a'.repeat(64) };
  const decision = { id: cluster.id, evidenceHash: cluster.evidenceHash, disposition: 'non-display', reason: 'Internal author note.' };
  let submission;
  const local = await provider(t, async (body, index) => {
    if (index === 1) return tool('submit_recipe', submission, 'submit');
    if (index === 2) {
      const receipt = JSON.parse(body.messages.find(message => message.tool_call_id === 'submit').content);
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.taskComplete, false);
      return tool('read_resource', { root: 'source', file: cluster.file }, 'read-note');
    }
    if (index === 3) return tool('record_coverage_decisions', { decisions: [decision] }, 'classify-note');
    assert.fail(`Unexpected model turn after coverage decision: ${body.messages.findLast(message => message.role === 'tool')?.content}`);
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 6 });
  await writeFile(path.join(f.gameDir, cluster.file), '{"note":"internal build tag"}');
  const input = { projectId: f.project.id, gameDir: f.gameDir, workDir: f.workspaceDir };
  const adapter = await createTextAdapter({ ...input, engine: f.project.engine, candidates: [
    { file: 'story.json', source: 'A complete neutral story.', locator: { file: 'story.json', pointer: '/text' } },
  ] });
  const candidate = await f.lab.writeAdapter({ ...input, ...adapter });
  const validation = await f.lab.validateAdapter({ ...input, ...candidate, workspaceDir: f.workspaceDir });
  assert.equal(validation.passed, true, JSON.stringify(validation.error));
  submission = { candidateId: candidate.candidateId, validationId: validation.validationId, metadata: {} };
  const coverage = { sourceContextHash: 'c'.repeat(64), needsAdaptation: true, unknownClusters: [cluster] };
  const batches = [];
  const result = await runDshAdaptation({ ...f.options, coverage, failure: { repairBundle: { phase: 'extract' } },
    onAcceptedBatch: async record => { batches.push(record.id); return { addedUnits: 1 }; },
    verifyCoverage: async ({ coverageDecisions = [] }) => ({ ...coverage, coverageDecisions, needsAdaptation: !coverageDecisions.length }),
  });
  assert.equal(result.status, 'verified', JSON.stringify(result.error));
  assert.equal(result.coverage.needsAdaptation, false);
  assert.equal(result.units.length, 1);
  assert.equal(batches.length, 1);
  assert.equal(local.requests.length, 3);
});

test('T16: actual pinned SDK can execute Python in a long Chinese project job directory', { ...runtimeCheck, timeout: 120000 }, async t => {
  const code = "from pathlib import Path\np=Path('long-path-output.txt')\np.write_text('long-workspace-python-ok', encoding='utf-8')\nprint('long-workspace-python-ok',flush=True)";
  const local = await provider(t, async (_body, index) => index === 1
    ? tool('run_workspace', { program: 'python', args: ['-c', code] }, 'long-path-script')
    : { content: 'The Python result is available; no adapter is verified.' });
  const f = await fixture(t, local.baseUrl, { name: 'long-path', workspaceSegments: [
    '\u4e2d\u6587\u6e38\u620f\u6d4b\u8bd5\u5de5\u7a0b-'.repeat(8), 'requests', 'request-0123456789abcdef'.repeat(3),
    'jobs', 'resource-CommonEvents-0123456789abcdef'.repeat(3),
  ] });
  assert.ok(f.workspaceDir.length > 260, `exercise actual long directory: ${f.workspaceDir.length}`);
  const result = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 2, JSON.stringify(result.error));
  assert.match(JSON.stringify(local.requests[1].messages), /long-workspace-python-ok/);
  assert.equal(await readFile(path.join(f.workspaceDir, 'long-path-output.txt'), 'utf8'), 'long-workspace-python-ok');
  assert.notEqual(result.status, 'verified');
});

test('T15: hundreds of real streamed deltas retain raw evidence without duplicating payloads in host progress', { ...runtimeCheck, timeout: 120000 }, async t => {
  const deltas = [{ role: 'assistant' }];
  for (let index = 0; index < 300; index++) deltas.push({ reasoning_content: `stream-reason-${index};` }, { content: `stream-text-${index};` });
  const local = await provider(t, async body => {
    assert.equal(body.stream, true, 'exercise the actual streaming model adapter');
    return { _stream: deltas };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 1, name: 'streamed-deltas' });
  const result = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 1, JSON.stringify(result.error));
  const state = await readAdaptationState(f.options.statePath);
  const eventLog = await readFile(path.join(state.backend.runtimeHome, 'events.jsonl'), 'utf8');
  const indexed = eventLog.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(indexed.length > 0);
  assert.ok(indexed.every(row => row.schema === 'pinhao-dsh-event-reference-1' && /^[a-f0-9]{64}$/.test(row.payloadHash)));
  assert.ok(!eventLog.includes('stream-text-') && !eventLog.includes('stream-reason-'), 'host event index must not duplicate streamed model payloads');
  const modelSteps = f.progress.filter(row => row.tool === 'model_step');
  assert.equal(modelSteps.length, new Set(modelSteps.map(row => row.step)).size, 'one coarse notification per SDK step, not per delta');
  assert.equal(modelSteps.length, indexed.filter(row => row.event?.type === 'step/start').length);
  assert.equal(f.owner.snapshot().httpSentKnown, 1, 'prepared SDK step count is not the external paid-request ledger');
  assert.ok(modelSteps.length >= 1 && modelSteps.length <= local.requests.length + 1,
    'a final prepared step may be refused before external dispatch, but deltas must not create progress steps');
  const retained = [];
  async function collect(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await collect(file);
      else if (/\.jsonl?$/.test(item.name)) retained.push(await readFile(file, 'utf8'));
    }
  }
  await collect(path.join(state.backend.runtimeHome, 'sessions'));
  assert.ok(retained.some(text => text.includes('stream-text-299;')), 'actual SDK durable history retains final streamed content');
  assert.notEqual(result.status, 'verified');
});

test('T07: a concrete source-backed blocker stops at ordinary idle without false acceptance or a fourth request', { ...runtimeCheck, timeout: 120000 }, async t => {
  const local = await provider(t, async (body, index) => {
    if (index === 1) return tool('read_resource', { root: 'source', file: 'story.json' }, 'read-blocker-source');
    if (index === 2) {
      const receiptId = receiptFrom(body.messages); assert.ok(receiptId, 'use the real saved read receipt, not an invented proof');
      return tool('manage_work_items', { action: 'record', finding: { file: 'story.json',
        claim: 'The source exists, but its rendering consumer is absent from this supplied fixture.',
        sourceEvidenceRefs: [receiptId], blockers: [{ code: 'consumer-not-supplied',
          message: 'No engine loader or rendering consumer is available to prove this field is displayed.', missing: 'rendering consumer source' }],
        proposedNextAction: 'Supply the actual resource loader or display consumer before preparing an adapter.' } }, 'save-blocker');
    }
    return { content: 'A concrete missing consumer has been recorded with source evidence; no adapter is verified.' };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 5, name: 'saved-blocker' });
  const result = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 3, JSON.stringify(result.error));
  assert.equal(result.status, 'needs-review');
  assert.equal(result.stopReason, 'SAVED_EVIDENCE_BLOCKER');
  assert.equal(result.reportedBlockers.claimStatus, 'agent-reported-not-host-verified');
  assert.equal(result.reportedBlockers.items.length, 1);
  assert.ok(result.reportedBlockers.items[0].sourceEvidenceRefs.length);
  assert.equal(result.reportedBlockers.items[0].blockers[0].code, 'consumer-not-supplied');
  assert.equal(f.owner.snapshot().remainingHttpAttempts, 2, 'stop is evidence-aware rather than quota exhaustion');
  assert.equal(result.coverage.needsAdaptation, true);
  assert.equal(result.extractions?.length ?? 0, 0);
  assert.equal(result.partialExtractions.length, 0);
});

for (const scenario of [{ name: 'before-idle', sleep: 0.6, responseDelay: 950 }, { name: 'after-idle', sleep: 1.4, responseDelay: 0 }]) {
  test(`T02/T03: original slow process completion ${scenario.name} is delivered once without rerun`, { ...runtimeCheck, timeout: 120000 }, async t => {
    let f;
    const code = `from pathlib import Path\nimport time\np=Path('run-count.txt')\np.write_text(str(int(p.read_text())+1) if p.exists() else '1')\ntime.sleep(${scenario.sleep})\nprint('slow-committed-output',flush=True)`;
    const local = await provider(t, async (body, index) => {
      if (index === 1) return tool('run_workspace', { program: 'python', args: ['-c', code] }, 'slow-script');
      if (index === 2) { await delay(scenario.responseDelay); return { content: 'I am waiting for the original process.' }; }
      return { content: 'The outcome is not yet accepted.' };
    });
    f = await fixture(t, local.baseUrl, { maxHttp: 3, name: scenario.name });
    const result = await runDshAdaptation({ ...f.options, dsh: { ...f.options.dsh, initialWaitMs: 10 } });
    assert.equal(local.requests.length, 3, JSON.stringify(result.error));
    const prompt = local.requests[2].messages.filter(message => message.role === 'user').at(-1).content;
    assert.match(JSON.stringify(prompt), /slow-committed-output/);
    assert.equal((JSON.stringify(prompt).match(/notificationId/g) ?? []).length, 1, 'one notification must not be appended twice');
    assert.equal(await readFile(path.join(f.workspaceDir, 'run-count.txt'), 'utf8'), '1');
    assert.equal(result.status, 'needs-review');
  });
}

test('T04: budget-blocked completion stays not-sent, resumes same session without rerunning script', { ...runtimeCheck, timeout: 180000 }, async t => {
  const code = "from pathlib import Path\nimport time\np=Path('run-count.txt')\np.write_text(str(int(p.read_text())+1) if p.exists() else '1')\ntime.sleep(1.4)\nprint('budget-boundary-result',Path.cwd(),flush=True)";
  const reasoning = ' Start the script once and keep its result.\n';
  const local = await provider(t, async (_body, index) => index === 1
    ? { ...tool('run_workspace', { program: 'python', args: ['-c', code] }, 'one-original-run'), reasoning_content: reasoning }
    : { content: 'The original process should be used, not run again.' });
  const f = await fixture(t, local.baseUrl, { maxHttp: 2, name: 'completion-resume', rootPrefix: privateRootPrefix });
  delete f.options.connection.apiKey;
  const options = { ...f.options, dsh: { ...f.options.dsh, initialWaitMs: 10 } };
  const first = await runDshAdaptation(options);
  assert.equal(first.stopReason, 'ADAPTATION_BUDGET_EXHAUSTED', JSON.stringify(first.error));
  const prior = await readAdaptationState(f.options.statePath);
  const pending = Object.values(prior.backend.pendingRuns);
  assert.equal(pending.length, 1);
  assert.notEqual(pending[0].delivered, true, 'completion was not part of an actual admitted request');
  assert.equal(local.requests.length, 2);
  assert.equal(await readFile(path.join(f.workspaceDir, 'run-count.txt'), 'utf8'), '1');
  f.owner.grantAdditional({ grantId: 'explicit-local-resume', httpAttempts: 1, reason: 'An explicit no-fee resumption test grant.' });
  const resumed = await runDshAdaptation(options);
  assert.equal(resumed.state.backend.sessionId, prior.backend.sessionId);
  assert.equal(local.requests.length, 3, JSON.stringify(resumed.error));
  assertPrivateRequests(local.rawBodies, f.root);
  assert.match(JSON.stringify(local.requests[2].messages), /<work>/);
  assert.match(JSON.stringify(local.requests[2].messages), /budget-boundary-result/);
  const originalCall = local.requests[2].messages.find(message => message.tool_calls?.some(call => call.id === 'one-original-run'));
  assert.equal(originalCall?.reasoning_content, reasoning);
  assert.equal(await readFile(path.join(f.workspaceDir, 'run-count.txt'), 'utf8'), '1');
  assert.equal(resumed.state.backend.pendingRuns[pending[0].runId].delivered, true);
});

test('T08: cancelling one actual runtime does not stop its concurrent sibling', { ...runtimeCheck, timeout: 180000 }, async t => {
  let firstAdmitted;
  const admitted = new Promise(resolve => { firstAdmitted = resolve; });
  const local = await provider(t, async body => {
    if (JSON.stringify(body.messages).includes('cancel-one')) { firstAdmitted(); await delay(500); }
    return { content: 'I have not submitted a validated adapter.' };
  });
  const one = await fixture(t, local.baseUrl, { maxHttp: 2, name: 'cancel-one' });
  const two = await fixture(t, local.baseUrl, { maxHttp: 2, name: 'sibling-two' });
  const abort = new AbortController();
  const first = runDshAdaptation({ ...one.options, signal: abort.signal });
  const second = runDshAdaptation(two.options);
  await admitted; abort.abort(new Error('User cancelled only job one.'));
  const [cancelled, sibling] = await Promise.all([first, second]);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(sibling.status, 'needs-review');
  assert.equal(sibling.stopReason, 'ADAPTATION_BUDGET_EXHAUSTED');
  assert.equal(two.owner.snapshot().httpSentKnown, 2);
  const frozen = await readFile(one.options.statePath);
  await delay(100);
  assert.deepEqual(await readFile(one.options.statePath), frozen, 'cancelled job does not automatically revive');
});

test('T11/T14: changed source and missing durable session fail explicitly without a fresh paid execution', { ...runtimeCheck, timeout: 180000 }, async t => {
  const local = await provider(t, async () => ({ content: 'No adapter has been accepted.' }));
  const f = await fixture(t, local.baseUrl, { maxHttp: 1, name: 'missing-session' });
  const first = await runDshAdaptation(f.options);
  assert.equal(local.requests.length, 1, JSON.stringify(first.error));
  assert.equal(first.state.backend.sessionStarted, true);
  const fingerprint = first.state.backend.sourceFingerprint;
  const changed = await runDshAdaptation({ ...f.options, project: { ...f.project, sourceFingerprint: 'changed-source' } }).catch(error => ({ error }));
  assert.equal(changed.stopReason ?? changed.error?.code, 'DSH_SESSION_SOURCE_CHANGED');
  assert.equal(local.requests.length, 1);
  assert.equal((await readAdaptationState(f.options.statePath)).backend.sourceFingerprint, fingerprint);
  const paths = [];
  async function visit(dir) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error('Fixture session must not contain links.');
      if (item.isDirectory()) await visit(file);
      else if (/^session(?:\.v\d+)?\.jsonl$/.test(item.name)) paths.push(file);
    }
  }
  await visit(path.join(first.state.backend.runtimeHome, 'sessions'));
  assert.ok(paths.length > 0, 'actual SDK durable session must exist before loss simulation');
  for (const file of paths) {
    assert.ok(!path.relative(f.root, file).startsWith('..'), 'loss simulation touches only this isolated fixture');
    await unlink(file);
  }
  f.owner.grantAdditional({ grantId: 'missing-session-test', httpAttempts: 1, reason: 'Local test may resume only the same durable session.' });
  const missing = await runDshAdaptation(f.options);
  assert.notEqual(missing.status, 'verified');
  assert.equal(local.requests.length, 1, 'missing session must not silently create a fresh model conversation');
  assert.equal(missing.state.backend.sessionId, first.state.backend.sessionId);
  assert.ok(missing.error?.message, 'session loss must be a visible error');
});

for (const failSummary of [false, true]) {
  test(`T05/T06/T12: real profile compaction ${failSummary ? 'rejects truncated summaries' : 'preserves resumable evidence and charges its own request'}`, { ...runtimeCheck, timeout: 180000 }, async t => {
    let reads = 0, summaries = 0, evidenceId, compactedRequest, overflow = false;
    const local = await provider(t, async body => {
      const messages = JSON.stringify(body.messages);
      const reference = messages.match(/evidence-[a-f0-9]{64}/)?.[0];
      if (reference) evidenceId ??= reference;
      if (messages.includes('You are now acting as a compaction engine')) {
        summaries++;
        if (failSummary) return { _finishReason: 'length', content: 'TRUNCATED_SUMMARY_MUST_NOT_LAND' };
        assert.ok(evidenceId, 'summary receives a recoverable real host evidence identity');
        return { content: `## Primary Request and Intent\n- Investigate the full story without claiming acceptance.\n## Key Technical Concepts\n- Host evidence.\n## Files and Code\n- large.txt contains TARGET_TASK_FACT.\n## Errors and Fixes\n- (none)\n## Pending Jobs\n- No candidate is accepted.\n## Current Work\n- Three source slices were read.\n## Next Step\n- Use read_evidence for ${evidenceId}.\n## Critical Context\n- Preserve TARGET_TASK_FACT and reference ${evidenceId}.` };
      }
      if (messages.includes('<compacted-summary>')) {
        compactedRequest = body;
        if (!reads || reads < 4) { reads = 4; return tool('read_evidence', { evidenceId, pointer: '/content', offset: 0, length: 2000 }, 'read-after-compaction'); }
        return { content: 'No acceptance has occurred.' };
      }
      if (reads < 3) return tool('read_resource', { root: 'source', file: 'large.txt', offset: 80000 * reads++, length: 80000 }, `large-read-${reads}`);
      // Capacity projection now keeps these previews below pressure. Exercise the
      // same summary convergence gate through an actual provider overflow.
      if (!overflow) {
        overflow = true;
        return { _httpError: { status: 400, body: { error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' } } } };
      }
      return { content: 'Continue from the source evidence.' };
    });
    const f = await fixture(t, local.baseUrl, { maxHttp: 8, name: failSummary ? 'summary-failure' : 'summary-success' });
    const large = 'TARGET_TASK_FACT\n' + Array.from({ length: 20000 }, (_, index) => `${index.toString(36)}: distinct neutral evidence marker ${index * 17}\n`).join('');
    await writeFile(path.join(f.gameDir, 'large.txt'), large);
    const result = await runDshAdaptation({ ...f.options, dsh: { ...f.options.dsh, contextWindow: 100000, maxTokens: 1024 } });
    assert.ok(summaries >= 1, JSON.stringify({ result: result.error, requests: local.requests.length, reads }));
    assert.equal(f.owner.snapshot().httpSentKnown, local.requests.length, 'compaction and inference share the exact same ledger');
    assert.notEqual(result.status, 'verified');
    if (failSummary) {
      assert.ok(local.requests.every(body => !JSON.stringify(body.messages).includes('<compacted-summary>\nTRUNCATED_SUMMARY_MUST_NOT_LAND')));
      assert.equal(compactedRequest, undefined, 'truncated summary must not replace the conversation');
    } else {
      assert.ok(compactedRequest, 'an actual following request contains the saved checkpoint');
      assert.match(JSON.stringify(compactedRequest.messages), /TARGET_TASK_FACT/);
      assert.ok(compactedRequest.tools.some(row => row.function.name === 'read_evidence'));
      assert.ok(local.requests.some(body => body.messages.some(message => message.role === 'tool' && JSON.stringify(message).includes('TARGET_TASK_FACT'))));
    }
  });
}

async function verifyAdapterCapacity(t, smallWindow) {
  let reads = 0, summaries = 0, candidateId, validationId;
  const manifest = { schemaVersion: 1, id: 'default-capacity-caption', version: '1.0.0', engine: 'Godot',
    license: 'GPL-3.0-or-later', scope: { files: ['story.json'] } };
  const code = `({detect(){return true},extract(host){return {units:[{id:'caption',source:JSON.parse(host.readText('story.json')).text,locator:{file:'story.json',pointer:'/text'}}]}},validate(){return true},roundtrip(host){host.writeBytes('story.json',host.readBytes('story.json'));return {}},build(host,input){const value=JSON.parse(host.readText('story.json'));value.text=input.translations.caption??value.text;host.writeText('story.json',JSON.stringify(value));return {}},assemble(){return {}}})`;
  const local = await provider(t, async body => {
    assert.ok(body.max_tokens >= 1024, 'no clamped single-token request reaches the upstream');
    if (!reads) assert.equal(body.max_tokens, smallWindow ? 4096 : 16384);
    if (JSON.stringify(body.messages).includes('You are now acting as a compaction engine')) {
      summaries++;
      return { content: '## Critical Context\nLarge source evidence was read. No candidate has been accepted. Use saved evidence references and do not repeat the same reads.' };
    }
    if (reads < 3) return tool('read_resource', { root: 'source', file: 'capacity.txt', offset: reads++ * 50000, length: 50000 }, `capacity-${reads}`);
    const readResult = id => {
      const message = body.messages.findLast(row => row.role === 'tool' && row.tool_call_id === id);
      return message ? JSON.parse(message.content) : null;
    };
    candidateId ??= readResult('capacity-write')?.candidateId;
    validationId ??= readResult('capacity-validate')?.validationId;
    if (!candidateId) {
      const source = smallWindow ? code : `/*${' schema field;'.repeat(1600)}*/\n${code}`;
      const write = tool('write_adapter', { manifest, code: source }, 'capacity-write');
      if (!smallWindow) {
        const completionTokens = Math.ceil(Buffer.byteLength(JSON.stringify(write)) / 3);
        assert.ok(completionTokens > 4096 && completionTokens <= body.max_tokens, 'the actual writer request must admit the long completion');
      }
      return write;
    }
    if (!validationId) return tool('validate_adapter', { candidateId }, 'capacity-validate');
    return tool('submit_recipe', { candidateId, validationId, metadata: {} }, 'capacity-submit');
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 12, name: 'default-capacity', rootPrefix: privateRootPrefix });
  await writeFile(path.join(f.gameDir, 'capacity.txt'), `SOURCE_FACT ${f.gameDir}\n` + 'large neutral evidence row\n'.repeat(10000));
  const { contextWindow, maxOutputTokens, ...connection } = f.options.connection;
  if (smallWindow) Object.assign(connection, { contextWindow: 32768, maxOutputTokens: 4096 });
  const result = await runDshAdaptation({ ...f.options, connection });
  const state = await readAdaptationState(f.options.statePath);
  assertPrivateRequests(local.rawBodies, f.root);
  assert.equal(state.backend.capacity.contextWindow, smallWindow ? 32768 : 131072);
  assert.ok(state.control.logicalSteps > 0);
  assert.equal(summaries > 0, smallWindow, JSON.stringify({ stopReason: result.stopReason, reads, requests: local.requests.length }));
  assert.equal(reads, 3);
  assert.ok(local.requests.some(body => body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'capacity-3')),
    'a subsequent real HTTP request must consume the third tool receipt');
  assert.notEqual(result.stopReason, 'CONTEXT_WINDOW_EXCEEDED', 'a summary attempt alone is not recovery');
  assert.equal(f.owner.snapshot().httpSentKnown, local.requests.length);
  assert.equal(result.status, 'verified', JSON.stringify(result.error));
  assert.equal(result.units.length, 1);
  assert.equal(state.acceptedBatches.length, 1);
  const events = (await readFile(path.join(state.backend.runtimeHome, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.some(row => row.event?.type === 'compaction/end'), smallWindow);
}

test('explicit 32K SDK profile compacts large reads and submits an adapter', { ...runtimeCheck, timeout: 180000 },
  t => verifyAdapterCapacity(t, true));
test('default 128K SDK profile submits an adapter above the old output limit without early compaction', { ...runtimeCheck, timeout: 180000 },
  t => verifyAdapterCapacity(t, false));

test('actual SDK output truncation is consumed once then stops unchanged retries with receipts retained', { ...runtimeCheck, timeout: 180000 }, async t => {
  let summaries = 0;
  const local = await provider(t, async body => {
    if (JSON.stringify(body.messages).includes('You are now acting as a compaction engine')) {
      summaries++;
      return { content: '## Critical Context\nNo new evidence or accepted adapter. Preserve prior receipts.' };
    }
    return { _finishReason: 'length', content: 'Incomplete output' };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 8, name: 'output-truncation' });
  const result = await runDshAdaptation(f.options);
  const state = await readAdaptationState(f.options.statePath);
  assert.equal(result.stopReason, 'DSH_OUTPUT_TRUNCATED');
  assert.ok(state.control.logicalSteps >= 2);
  assert.equal(local.requests.filter(body => !JSON.stringify(body.messages).includes('You are now acting as a compaction engine')).length, 2);
  assert.ok(state.backend.truncationRecovery);
});

test('actual SDK delivers no-material review and retains it after explicit cancellation', { ...runtimeCheck, timeout: 180000 }, async t => {
  const stop = new AbortController();
  const reviewed = body => JSON.stringify(body.messages).includes('Host review: NO_MATERIAL_REVIEW');
  const local = await provider(t, async body => {
    if (reviewed(body)) stop.abort();
    return { content: 'No new evidence.' };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 6, name: 'progress-review' });
  const result = await runDshAdaptation({ ...f.options, signal: stop.signal, controlLimits: {
    materialReviewSteps: 2, acceptedReviewSteps: 4, recoverySteps: 2, sameFailureThreshold: 3,
  } });
  const state = await readAdaptationState(f.options.statePath);
  assert.ok(state.control.watch.lastReviewStep >= 2);
  assert.ok(local.requests.some(reviewed));
  assert.equal(result.status, 'cancelled');
  assert.equal(result.stopReason, 'cancelled');
  assert.equal((state.acceptedBatches ?? []).length, 0);
});

for (const reason of ['STALLED', 'REPEATED_FAILURE_STALLED']) {
  test(`WO-22: ${reason} freezes SDK dispatch and follow-up prompts`, { ...runtimeCheck, timeout: 120000 }, async t => {
    const local = await provider(t, (_body, i) => reason === 'STALLED' ? { content: 'No new evidence.' }
      : tool('read_resource', { root: 'source', file: 'missing.txt' }, `failed-${i}`));
    const f = await fixture(t, local.baseUrl, { maxHttp: 10 });
    const result = await runDshAdaptation({ ...f.options, controlLimits: { materialReviewSteps: reason === 'STALLED' ? 2 : 9,
      sameFailureThreshold: 1, recoverySteps: 2 } });
    assert.equal(result.stopReason, reason, JSON.stringify(result.error));
    assert.equal(result.continuation.action, 'pause');
    assert.equal(result.continuationNeeded, false);
    const state = await readAdaptationState(f.options.statePath);
    assert.equal(state.stopReasonCode, reason);
    assert.equal(state.control.watch.recovery.startedAtStep, 2);
    assert.equal(state.control.logicalSteps, 4);
    assert.equal(local.requests.length, 3);
    assert.equal(f.progress.filter(row => row.phase === 'session-idle').length, reason === 'STALLED' ? 3 : 0);
    await delay(150);
    assert.equal(local.requests.length, 3);
    const reopen = await runDshAdaptation({ ...f.options, controlLimits: { materialReviewSteps: reason === 'STALLED' ? 2 : 9,
      sameFailureThreshold: 1, recoverySteps: 2 } });
    assert.equal(reopen.stopReason, reason);
    assert.deepEqual(reopen.state.backend.pendingPrompt, state.backend.pendingPrompt);
    assert.equal(f.owner.snapshot().httpSentKnown, 3);
  });
}

for (const edge of ['before intent', 'after intent', 'before inbox receipt', 'after inbox receipt', 'after observed receipt', 'after tool commit']) {
  test(`WO-22: first turn interrupted ${edge} resumes its original session`, { ...runtimeCheck, timeout: 120000 }, async t => {
    const script = "from pathlib import Path\np=Path('commits.txt')\nwith p.open('ab') as f: f.write(b'committed\\n')";
    const local = await provider(t, (_body, index) => index === 1
      ? tool('run_workspace', { program: 'python', args: ['-c', script] }, 'one-commit') : { content: 'No further changes.' });
    const f = await fixture(t, local.baseUrl, { maxHttp: 4 });
    const sdk = await createFixedDshHarness({}, f.options.dsh);
    const proto = Object.getPrototypeOf(sdk.session());
    const run = proto.run;
    const interrupt = () => { throw Object.assign(new Error(edge), { code: 'FIXTURE_INTERRUPT' }); };
    const injected = t.mock.method(proto, 'run', async function(prompt, options) {
      if (edge === 'after intent') interrupt();
      if (edge === 'before inbox receipt') { await this.getWorkingDirectory(); interrupt(); }
      return run.call(this, prompt, { onNotification: notice => {
        if (notice.params.event?.type === 'agent/inbox/spliced') {
          if (edge === 'after inbox receipt') interrupt();
          options.onNotification(notice);
          if (edge === 'after observed receipt') interrupt();
        } else options.onNotification(notice);
        if (edge === 'after tool commit' && notice.params.event?.type === 'tool/result') interrupt();
      } });
    });
    const first = await runDshAdaptation({ ...f.options, onProgress: row => {
      if (edge === 'before intent' && row.phase === 'runtime-ready') interrupt();
    } });
    injected.mock.restore();
    assert.equal(first.stopReason, 'FIXTURE_INTERRUPT', JSON.stringify(first.error));
    const backend = (await readAdaptationState(f.options.statePath)).backend;
    assert.equal(Boolean(backend.pendingPrompt), edge !== 'before intent');
    assert.equal(Boolean(backend.pendingPrompt?.inboxReceipt), ['after observed receipt', 'after tool commit'].includes(edge));
    assert.equal(Boolean(backend.sessionStarted), Boolean(backend.pendingPrompt?.inboxReceipt));
    if (edge === 'after tool commit') assert.equal(await readFile(path.join(f.workspaceDir, 'commits.txt'), 'utf8'), 'committed\n');
    else assert.equal(local.requests.length, 0);
    const resumed = await runDshAdaptation(f.options);
    assert.equal(resumed.stopReason, 'ADAPTATION_BUDGET_EXHAUSTED', JSON.stringify(resumed.error));
    assert.equal(resumed.state.backend.sessionId, backend.sessionId);
    assert.equal(local.requests.length, 4);
    assert.equal(await readFile(path.join(f.workspaceDir, 'commits.txt'), 'utf8'), 'committed\n');
    const reconciliation = resumed.state.backend.lastPromptReconciliation;
    if (edge !== 'before intent') {
      assert.equal(reconciliation.digest, backend.pendingPrompt.digest);
      assert.equal(reconciliation.outcome, edge.startsWith('after ') && edge !== 'after intent' ? 'accepted' : 'not-enqueued');
    }
    const objective = local.requests.at(-1).messages.filter(row => row.role === 'user' && JSON.stringify(row.content).includes('自主修复游戏提取'));
    assert.equal(objective.length, 1, 'original task reached the model exactly once in the retained history');
  });
}

test('WO-22: unknown paid first-turn dispatch requires reconciliation on every reopen', { ...runtimeCheck, timeout: 120000 }, async t => {
  const stop = new AbortController();
  const local = await provider(t, async () => {
    stop.abort();
    await delay(200);
    return { content: 'Response after cancellation.' };
  });
  const f = await fixture(t, local.baseUrl);
  const first = await runDshAdaptation({ ...f.options, signal: stop.signal });
  assert.equal(first.status, 'cancelled');
  assert.ok(first.state.backend.pendingPrompt.httpAttemptId);
  for (let i = 0; i < 2; i++) {
    if (i === 1) {
      // A WO-21 checkpoint carries the digest and timestamp but no HTTP pointer.
      const legacy = await readAdaptationState(f.options.statePath);
      delete legacy.backend.pendingPrompt.httpAttemptId;
      delete legacy.backend.pendingPrompt.afterSeq;
      await writeFile(f.options.statePath, JSON.stringify(legacy));
    }
    const next = await runDshAdaptation(f.options);
    assert.equal(next.stopReason, 'DSH_PROMPT_RECONCILIATION');
    assert.equal(next.state.backend.pendingPrompt.settled, false);
    assert.equal(local.requests.length, 1);
  }
});

test('WO-22: failed SDK close drains the job and retains ownership until child exit while its pool sibling runs',
  { ...runtimeCheck, timeout: 120000 }, async t => {
    const local = await provider(t, (_body, index) => index === 1
      ? tool('run_workspace', { program: 'python', args: ['-c', 'import time; time.sleep(60)'] }, 'running-child')
      : { content: 'No new evidence.' });
    const f = await fixture(t, local.baseUrl, { maxHttp: 12 });
    const sdk = await createFixedDshHarness({}, f.options.dsh);
    const proto = Object.getPrototypeOf(sdk.session()), run = proto.run;
    let cleanup, ownerOptions, lockFile, endpoints, relayClosed = false;
    const settle = t.mock.method(f.lab, 'settleWorkspaceRuns');
    const injected = t.mock.method(proto, 'run', function(...args) {
      injected.mock.restore();
      const harness = this.harness;
      const env = harness.client.runtime.environment();
      endpoints = [env.PINHAO_DSH_MODEL_URL, env.PINHAO_DSH_TOOL_URL];
      cleanup = harness.close.bind(harness);
      t.after(cleanup);
      t.mock.method(harness, 'close', async () => { throw new Error('injected unconfirmed exit'); });
      return run.apply(this, args);
    });
    const outcomes = new Map();
    await runAdaptationPool({ ...f.options, concurrency: 1, jobs: [{ id: 'first' }, { id: 'sibling' }],
      run: options => {
        const work = path.join(f.workspaceDir, options.requestContext.jobId);
        const bound = { ...options, workspaceDir: work, statePath: path.join(work, 'state.jsonl'),
          controlLimits: { materialReviewSteps: 1, recoverySteps: 1 }, dsh: { ...options.dsh, initialWaitMs: 10 } };
        if (!ownerOptions) {
          ownerOptions = bound;
          bound.dsh.relayFactory = async options => {
            const relay = await createDshModelRelay(options);
            return { ...relay, async close() { await relay.close(); relayClosed = true; } };
          };
        }
        return runDshAdaptation(bound);
      },
      onResult: async (job, result) => {
        outcomes.set(job.id, result);
        if (job.id !== 'first') return;
        assert.match(result.error.message, /cleanup failed/);
        const state = await readAdaptationState(ownerOptions.statePath);
        lockFile = path.join(state.backend.runtimeHome, 'runner.lock');
        const owner = JSON.parse(await readFile(lockFile, 'utf8'));
        assert.equal(owner.exitUnconfirmed, true);
        process.kill(owner.childPid, 0);
        const [row] = Object.values(state.backend.pendingRuns);
        const view = await f.lab.readRun({ projectId: f.project.id, gameDir: f.gameDir, workDir: ownerOptions.workspaceDir, runId: row.runId });
        assert.notEqual(view.status, 'running');
        assert.equal(view.outputFinalized, true);
        assert.equal(settle.mock.calls.some(call => call.arguments[0].workDir === ownerOptions.workspaceDir), true);
        assert.equal(relayClosed, true);
        for (const endpoint of endpoints) await assert.rejects(fetch(endpoint), /fetch failed/);
        await assert.rejects(runDshAdaptation(ownerOptions), { code: 'DSH_RUNTIME_OCCUPIED' });
        const independent = await import('./dsh-runner.mjs?isolated-owner');
        await assert.rejects(independent.runDshAdaptation(ownerOptions), { code: 'DSH_RUNTIME_OCCUPIED' });
        const log = await readFile(path.join(state.backend.runtimeHome, 'events.jsonl'), 'utf8');
        assert.equal(JSON.parse(log.trim().split('\n').at(-1)).status, 'idle');
      } });
    assert.equal(outcomes.get('sibling').stopReason, 'STALLED');
    assert.equal(local.requests.length, 2);
    await cleanup();
    // The asynchronous exit listener releases this same lock before the job is reusable.
    for (let i = 0; i < 100 && existsSync(lockFile); i++) await delay(10);
    assert.equal(existsSync(lockFile), false);
    assert.equal((await runDshAdaptation(ownerOptions)).stopReason, 'STALLED');
  });

test('actual SDK sends the escalated host review on the first model request after the threshold tool call', { ...runtimeCheck, timeout: 120000 }, async t => {
  const local = await provider(t, async (_body, index) => index <= 2
    ? tool('write_workspace_file', { file: `probe-${index}.py`, content: 'print(1)' }, `probe-${index}`)
    : { content: 'The saved evidence is insufficient.' });
  const f = await fixture(t, local.baseUrl, { maxHttp: 3, name: 'in-turn-review' });
  await runDshAdaptation({ ...f.options, controlLimits: { materialReviewSteps: 1, explorationReviewSteps: 2 } });
  assert.equal(local.requests.length, 3);
  const [first, second, third] = local.requests.map(request => request.messages);
  assert.match(JSON.stringify(first.at(-1).content), /Host review: NO_MATERIAL_REVIEW/);
  assert.doesNotMatch(JSON.stringify(second), /REPEATED_EXPLORATION/);
  assert.equal(third.at(-2).tool_call_id, 'probe-2');
  const notice = third.at(-1);
  assert.equal(notice.role, 'user');
  assert.match(notice.content, /Host review: REPEATED_EXPLORATION/);
  for (const name of ['write_text_adapter', 'write_literal_adapter', 'write_python_adapter', 'validate_adapter', 'manage_native_review']) {
    assert.ok(notice.content.includes(name), name);
  }
});

test('F04: actual SDK survives a 400 context overflow, persists compaction and retries the same session', { ...runtimeCheck, timeout: 180000 }, async t => {
  let reads = 0, overflow = false, summaries = 0, compacted, resumedTool = false;
  const local = await provider(t, async body => {
    const messages = JSON.stringify(body.messages);
    if (messages.includes('You are now acting as a compaction engine')) {
      summaries++;
      return { content: '## Primary Request and Intent\nInvestigate the same source.\n## Critical Context\nOVERFLOW_RECOVERY_CHECKPOINT: source evidence is saved; no adapter has been accepted. Preserve all receipts.' };
    }
    if (messages.includes('<compacted-summary>')) {
      compacted = body;
      if (!resumedTool) { resumedTool = true; return tool('read_resource', { root: 'source', file: 'overflow.txt', offset: 9000, length: 3000 }, 'overflow-recovered-read'); }
      return { content: 'No adapter has been accepted.' };
    }
    if (reads < 3) return tool('read_resource', { root: 'source', file: 'overflow.txt', offset: reads++ * 3000, length: 3000 }, `overflow-read-${reads}`);
    if (!overflow) { overflow = true; return { _httpError: { status: 400, body: { error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' } } } }; }
    return { content: 'No candidate has been accepted.' };
  });
  const f = await fixture(t, local.baseUrl, { maxHttp: 8, name: 'context-overflow-recovery' });
  await writeFile(path.join(f.gameDir, 'overflow.txt'), 'OLD_HISTORY_SENTINEL\n' + 'distinct saved source material\n'.repeat(3000));
  const result = await runDshAdaptation({ ...f.options,
    connection: { ...f.options.connection, contextWindow: 32768, maxOutputTokens: 4096 } });
  assert.equal(overflow, true);
  assert.ok(summaries > 0, JSON.stringify({ stopReason: result.stopReason, requests: local.requests.length }));
  assert.ok(compacted, 'the SDK must use a durable compacted history in a following real HTTP request');
  assert.ok(local.requests.some(body => body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'overflow-recovered-read')),
    'the recovered default-capacity SDK must execute a normal tool and consume its receipt');
  assert.notEqual(result.stopReason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.match(JSON.stringify(compacted.messages), /OVERFLOW_RECOVERY_CHECKPOINT/);
  assert.equal(JSON.stringify(compacted.messages).includes('OLD_HISTORY_SENTINEL'), false);
  assert.notEqual(result.stopReason, 'TECHNICAL_CONFIGURATION_ERROR');
  assert.equal(f.owner.snapshot().httpSentKnown, local.requests.length, 'failed request, summary and retry retain their actual accounting');
  const state = await readAdaptationState(f.options.statePath);
  const events = (await readFile(path.join(state.backend.runtimeHome, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(row => row.event?.type === 'compaction/end'));
});

for (const [scenario, successfulRead, expectedRequests] of [['consecutive', false, 3], ['cumulative across steps', true, 5]]) {
  test(`malformed tool JSON stops at the ${scenario} retry limit`, { ...runtimeCheck, timeout: 120000 }, async t => {
    const local = await provider(t, async (_body, index) => {
      if (successfulRead && index === 3) return tool('read_resource', { root: 'source', file: 'story.json' }, 'corrected');
      return malformedCall('read_resource', index);
    });
    const f = await fixture(t, local.baseUrl, { maxHttp: 8 });
    const result = await runDshAdaptation(f.options);
    assert.equal(result.stopReason, 'MALFORMED_RESPONSE', JSON.stringify(result.error));
    assert.match(result.error.message, /Tool call "read_resource": Unterminated string/);
    assert.equal(local.requests.length, expectedRequests);
    assert.equal(f.owner.snapshot().httpSentKnown, expectedRequests);
    const messages = local.requests.at(-1).messages;
    assert.equal(messages.filter(row => row.role === 'user' && JSON.stringify(row.content).includes('concise, valid JSON')).length, successfulRead ? 3 : 2);
    assert.equal(messages.some(row => row.role === 'tool' && row.tool_call_id === 'corrected'), successfulRead);
  });
}
