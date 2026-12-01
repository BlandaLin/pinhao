import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fetchModel } from './model-network.mjs';
import { createRequestArtifact, readRequestArtifact, resolveRequestMaterial, redactRequestMaterial, readUnfinishedTextArtifact, recoverTextRequest, textReplayContext, textReplaySettlement, textRequestBindingHash, loadRequestUsageSummary, loadTextRequestLedger } from './request-artifacts.mjs';
import { createStore } from './store.mjs';
import { receiveTextResponse, sdkProvider } from './provider.mjs';
import { createService, defaultSettings } from './service.mjs';
import { mergeTextRequest, resetUsage, textRequestAwaiting, usageEntries, usageSummary } from './usage.mjs';

test('a bound pre-write proof survives interruption between journal append and ledger update', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pinhao-no-write-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const artifact = await createRequestArtifact({ directory, requestId: 'bound', request: { role: 'translation', projectId: 'project' },
    onLedger(patch) { if (patch.notWritten) throw new Error('ledger write interrupted'); } });
  await artifact.observe({ type: 'send-intent', index: 1 });
  await artifact.observe({ type: 'send', index: 1, dispatched: true });
  await artifact.observe({ type: 'send-intent', index: 2 });
  await artifact.observe({ type: 'send', index: 2, dispatched: true });
  let proof;
  await assert.rejects(fetchModel(`http://127.0.0.1:${port}`, { method: 'POST', body: '{}' },
    { requestId: 'bound', sendIndex: 2, onPreWriteFailure: value => { proof = value; } }));
  assert.deepEqual(proof, { requestId: 'bound', sendIndex: 2, stage: 'tcp', code: 'ECONNREFUSED' });
  await artifact.observe({ type: 'send-not-written', index: 2, proof: { ...proof } });
  await artifact.observe({ type: 'send-not-written', index: 1, proof });
  await assert.rejects(artifact.observe({ type: 'send-not-written', index: 2, proof }), /ledger write interrupted/);

  const eventsText = await readFile(path.join(artifact.reference().directory, 'events.jsonl'), 'utf8');
  const events = eventsText.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.filter(event => event.type === 'send-not-written').map(({ index, proof }) => ({ index, proof })), [{ index: 2, proof }]);
  const { entries } = await loadTextRequestLedger(directory, { projectId: 'project' });
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.deepEqual(entry.sends[2].notWritten, proof);
  assert.equal(textRequestAwaiting(entry), true);
  assert.deepEqual(textReplaySettlement({ complete: true, index: 2 }, entry), {});
  assert.deepEqual(textReplaySettlement({ complete: true, index: 1 }, entry), { index: 1, sendTerminal: 'response', resolvedSendIndex: 1 });
});

test('unfinished capture replays only the verified exact prefix bound to this request', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-crash-capture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { system: 'Neutral fixture', prompt: 'A', textRecovery: { revision: 2, dependencyHash: 'fixture' } };
  const artifact = await createRequestArtifact({ directory: root, requestId: 'crashed', request });
  const directory = artifact.reference().directory, expectedRequestHash = textRequestBindingHash(request);
  await artifact.observe({ type: 'text-delta', text: '[u1]\nclosed\n[u2]\nunflushed' });
  assert.deepEqual(await readUnfinishedTextArtifact({ directory, expectedRequestHash }), {
    text: '[u1]\nclosed\n[u2]\n', finishReason: 'interrupted', exact: true, tailMayBeMissing: true,
  });
  assert.equal(await readUnfinishedTextArtifact({ directory, expectedRequestHash: textRequestBindingHash({ ...request, prompt: 'changed' }) }), undefined);
  await writeFile(path.join(directory, 'final.txt'), '[u1]\nforged\n[u2]\n');
  assert.equal(await readUnfinishedTextArtifact({ directory, expectedRequestHash }), undefined);
});

test('redacted and terminal captures are never replayable as exact unfinished bodies', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-replay-redacted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { prompt: 'Neutral' }, expectedRequestHash = textRequestBindingHash(request);
  for (const redacted of [false, true]) {
    const artifact = await createRequestArtifact({ directory: root, requestId: String(redacted), request, secrets: ['neutral-secret'] });
    await artifact.observe({ type: 'text-delta', text: redacted ? '[u1]\nneutral-secret\n[完成]\n' : '[u1]\nsafe\n[完成]\n' });
    const directory = artifact.reference().directory;
    if (!redacted) await artifact.finish({ finishReason: 'stop' });
    assert.equal(await readUnfinishedTextArtifact({ directory, expectedRequestHash }), undefined);
  }
});

test('parsed response seals the exact buffered tail and awaits terminal receipt until recovered', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pinhao-parsed-capture-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const request = { role: 'translation', prompt: 'Neutral' };
  let ledger;
  const artifact = await createRequestArtifact({ directory, requestId: 'parsed-without-result', request,
    onLedger: patch => { ledger = mergeTextRequest(ledger, patch); },
  });
  const replay = () => readUnfinishedTextArtifact({ directory: artifact.reference().directory,
    expectedRequestHash: textRequestBindingHash(request) });
  await artifact.observe({ type: 'send', index: 1, dispatched: true });
  await artifact.observe({ type: 'text-delta', text: '[u1]\nExact\n[完成]' });
  assert.equal((await replay()).text, '[u1]\nExact\n');
  await artifact.observe({ type: 'parsed', finishReason: 'stop', transportRequests: 1, usage: { inputTokens: 10 } });
  assert.deepEqual(await replay(), { text: '[u1]\nExact\n[完成]', finishReason: 'stop', exact: true, tailMayBeMissing: false });
  assert.equal(textRequestAwaiting(ledger), true);
  await artifact.finish({ transportRequests: 1, usage: { inputTokens: 10 } });
  assert.equal(textRequestAwaiting(ledger), false);
  assert.equal(await replay(), undefined);
});

test('capture replay uses sent aliases and receipts and rejects changed binding or stale reads', async t => {
  const requestsDirectory = await mkdtemp(path.join(tmpdir(), 'pinhao-bound-replay-'));
  t.after(() => rm(requestsDirectory, { recursive: true, force: true }));
  const evidence = [{ kind: 'query', id: 'old-evidence' }];
  const makeRequest = (prompt, alias, receipts = evidence) => {
    const wire = { version: 'pinhao-text-1', state: { entries: [[alias, 'unit']], unitIds: ['unit'], markerDepth: 1 },
      targetIds: ['unit'], review: false, payload: { units: [{ id: 'unit', source: 'Original' }] } };
    return { role: 'translation', projectId: 'project', taskId: 'task', logicalStepId: 'step', stage: 'translation', prompt,
      recoveryBinding: { projectId: 'project', taskId: 'task', role: 'translation', targets: [{ id: 'unit', sourceHash: 'original', revision: 2 }],
        system: 'same-system', prompt, dependencyHash: 'original-dependencies', wire: wire.state, replayContext: textReplayContext(wire, undefined, receipts, []) } };
  };
  const request = makeRequest('original-prompt', 'u1');
  const artifact = await createRequestArtifact({ directory: requestsDirectory, requestId: 'original-send', request });
  await artifact.observe({ type: 'text-delta', text: '[u1]\n恢复译文\n[完成]' });
  await artifact.observe({ type: 'parsed', index: 2, finishReason: 'stop' });
  await artifact.fail(new DOMException('Stopped before commit', 'AbortError'));
  const args = { last: { id: 'original-send', status: 'cancelled', artifact: artifact.reference(), recoveryBindingHash: textRequestBindingHash(request) },
    requestsDirectory, current: makeRequest('updated-prompt', 'u2', [{ kind: 'query', id: 'other-evidence' }]),
    dependenciesFresh: () => true, evidenceFresh: receipt => receipt.id === 'old-evidence' };
  const replay = await recoverTextRequest(args);
  assert.equal(replay.index, 2);
  assert.deepEqual(replay.evidence, evidence);
  assert.deepEqual(receiveTextResponse(replay.text, replay).records, [{ id: 'unit', translation: '恢复译文', notes: '' }]);
  assert.equal(await recoverTextRequest({ ...args, evidenceFresh: () => false }), undefined);
  assert.equal(await recoverTextRequest({ ...args, dependenciesFresh: () => false }), undefined);
  const current = { ...args.current, recoveryBinding: { ...args.current.recoveryBinding, targets: [{ id: 'unit', sourceHash: 'original', revision: 3 }] } };
  assert.equal(await recoverTextRequest({ ...args, current }), undefined);
  assert.equal(await recoverTextRequest({ ...args, last: { ...args.last, replayConsumed: true } }), undefined);
});

test('legacy complete captures use journal indexes when reading notes and history change', async t => {
  const requestsDirectory = await mkdtemp(path.join(tmpdir(), 'pinhao-legacy-bound-replay-'));
  t.after(() => rm(requestsDirectory, { recursive: true, force: true }));
  const wire = { state: { entries: [['u1', 'unit']], unitIds: ['unit'], markerDepth: 1 }, targetIds: ['unit'],
    review: true, payload: { units: [{ id: 'unit', source: 'Original' }], readingNotes: 'New reading note' } };
  const recoveryBinding = { targets: [{ id: 'unit', sourceHash: 'original', revision: 2 }], wire: wire.state, prompt: 'old' };
  const request = { role: 'proofreading', projectId: 'project', taskId: 'task', logicalStepId: 'step', stage: 'scene',
    prompt: 'Review\n【累计阅读笔记】\nPrevious reading note\n\n【待处理文字】\n[u1]\nOriginal', recoveryBinding };
  const artifact = await createRequestArtifact({ directory: requestsDirectory, requestId: 'legacy-send', request });
  await artifact.observe({ type: 'text-delta', text: '[完成]' });
  await artifact.observe({ type: 'parsed', transportRequests: 2, finishReason: 'stop' });
  const captureFile = path.join(artifact.reference().directory, 'capture.json');
  const { parsedIndex, ...legacyCapture } = JSON.parse(await readFile(captureFile, 'utf8'));
  await writeFile(captureFile, JSON.stringify(legacyCapture));
  assert.equal(parsedIndex, 2);
  const current = { ...request, prompt: 'Review\n【已读页面收据】\n[{"id":"new"}]\n\n【累计阅读笔记】\nNew reading note\n\n【待处理文字】\n[u1]\nOriginal',
    recoveryBinding: { ...recoveryBinding, prompt: 'new', replayContext: textReplayContext(wire, undefined, [{ id: 'new' }], []) } };
  const last = { id: 'legacy-send', status: 'receiving', artifact: artifact.reference(), recoveryBindingHash: textRequestBindingHash(request) };
  const args = { last, requestsDirectory, current, dependenciesFresh: () => true, evidenceFresh: () => false };
  const replay = await recoverTextRequest(args);
  assert.equal(replay.index, 2);
  assert.deepEqual(replay.evidence, []);
  assert.deepEqual(receiveTextResponse(replay.text, replay).review.reviewedIds, ['unit']);
  assert.equal(await recoverTextRequest({ ...args, current: { ...current, prompt: current.prompt.replace('Original', 'Different original') } }), undefined);
});

test('default evidence retains the final answer once, without raw transport, reasoning or repeated request bodies', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-request-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const secret = 'neutral-private-fixture-key'; let actualRequest;
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    actualRequest = JSON.parse(body);
    response.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'neutral-real-response' });
    response.end(JSON.stringify({ choices: [{ message: { content: '{"records":[{"id":"u1","translation":"欢迎"}]}', reasoning_content: 'Neutral thought.' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = { role: 'translation', system: 'Return records.', prompt: 'Neutral inn scene.' };
  const artifact = await createRequestArtifact({ directory: root, requestId: 'fixture-1', request: { ...request, connection: { apiKey: secret } }, secrets: [secret] });
  const result = await sdkProvider({ ...request, connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'neutral-fixture', apiKey: secret }, onTransport: artifact.observe });
  const reference = await artifact.finish(result);
  assert.equal(reference.finalBodyCaptured, true);
  assert.equal(reference.textCharacters, '{"records":[{"id":"u1","translation":"欢迎"}]}'.length);
  assert.equal(reference.reasoningCharacters, 'Neutral thought.'.length);
  assert.ok(reference.sentAt <= reference.responseAt); assert.ok(reference.responseAt <= reference.parsedAt);
  assert.equal(await readFile(path.join(reference.directory, 'final.txt'), 'utf8'), '{"records":[{"id":"u1","translation":"欢迎"}]}');
  const events = (await readFile(path.join(reference.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.find(event => event.type === 'send').body, undefined);
  const recordedCeiling = actualRequest.max_tokens ?? actualRequest.max_completion_tokens;
  assert.ok(Number.isInteger(recordedCeiling) && recordedCeiling > 0,
    `the actual HTTP body carries a positive output ceiling, got ${JSON.stringify({ max_tokens: actualRequest.max_tokens, max_completion_tokens: actualRequest.max_completion_tokens })}`);
  assert.deepEqual((await readdir(reference.directory)).sort(), ['capture.json', 'events.jsonl', 'final.txt', 'request.json', 'result.json']);
  const stored = JSON.parse(await readFile(path.join(reference.directory, 'result.json'), 'utf8'));
  assert.equal(stored.parsedResult, undefined);
  assert.equal(stored.summary.records, 1);
  assert.equal(stored.finalBodyStatus, 'complete');
  assert.deepEqual(stored.files, reference.files);
  assert.equal(events.some(event => event.type.endsWith('-delta') || event.type === 'raw-chunk'), false);
  for (const file of await readdir(reference.directory)) assert.equal((await readFile(path.join(reference.directory, file), 'utf8')).includes(secret), false);
  assert.equal(JSON.stringify(reference).includes('欢迎'), false, 'database references contain metadata only');
});

test('split secrets and credential URLs are redacted before chunks are persisted', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-redaction-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const secret = 'secret-with-neutral-suffix';
  const credentialUrl = new URL('https://host.invalid/');
  credentialUrl.username = 'user'; credentialUrl.password = 'password'; credentialUrl.searchParams.set('api_key', secret);
  const artifact = await createRequestArtifact({ directory: root, requestId: 'split', request: { prompt: credentialUrl.toString() }, secrets: [secret], diagnostics: true });
  for (const text of ['start ', 'secret-with-', 'neutral-suffix ', 'https://user:', 'pass@host.invalid/?token=opaque ', 'Bearer ', 'unknown-credential ']) {
    await artifact.observe({ type: 'raw-chunk', text, index: 1 });
  }
  const reference = await artifact.fail(Object.assign(new Error(`failed ${secret}`), { code: 'ETIMEDOUT', category: 'timeout' }));
  const combined = (await Promise.all((await readdir(reference.directory)).map(file => readFile(path.join(reference.directory, file), 'utf8')))).join('\n');
  for (const hidden of [secret, 'user:password', 'user:pass', 'opaque', 'unknown-credential']) assert.equal(combined.includes(hidden), false, hidden);
  assert.match(combined, /ETIMEDOUT/); assert.equal(reference.finalBodyCaptured, false);
  assert.equal(redactRequestMaterial({ authorization: 'Bearer neutral' }).authorization, '[REDACTED]');
});

test('injected providers retain metadata without falsely inventing a captured raw response', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-parsed-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const artifact = await createRequestArtifact({ directory: root, requestId: 'parsed-only', request: { system: 'Neutral', prompt: 'Test' } });
  const reference = await artifact.finish({ records: [] });
  assert.equal(reference.finalBodyCaptured, false);
  assert.equal(reference.files.includes('final.txt'), false);
  assert.equal(reference.files.includes('transport-1.txt'), false);
  const result = JSON.parse(await readFile(path.join(reference.directory, 'result.json'), 'utf8'));
  assert.equal(result.summary.records, 0);
  assert.equal(result.finalBodyStatus, 'not-captured');
  assert.deepEqual(await artifact.finish({ records: [] }), reference, 'finalization is idempotent');
});

test('diagnostics explicitly preserves full transport and reasoning while result stays metadata only', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-detailed-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const artifact = await createRequestArtifact({ directory: root, requestId: 'diagnostics', diagnostics: true, request: { prompt: 'Original request.' } });
  await artifact.observe({ type: 'send', body: { messages: [{ role: 'user', content: 'Original request.' }] } });
  await artifact.observe({ type: 'raw-chunk', text: 'raw transport\n' });
  await artifact.observe({ type: 'reasoning-delta', text: 'Reasoning recorded on request.\n' });
  await artifact.observe({ type: 'text-delta', text: '{"records":[]}' });
  const reference = await artifact.finish({ records: [], finishReason: 'stop', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 } });
  assert.equal(await readFile(path.join(reference.directory, 'transport-1.txt'), 'utf8'), 'raw transport\n');
  assert.match(await readFile(path.join(reference.directory, 'reasoning.txt'), 'utf8'), /Reasoning recorded/);
  const result = JSON.parse(await readFile(path.join(reference.directory, 'result.json'), 'utf8'));
  assert.equal(result.parsedResult, undefined);
  assert.equal(result.summary.usage.totalTokens, 28);
  const events = (await readFile(path.join(reference.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal((await resolveRequestMaterial(events[0], reference)).body.messages[0].content, 'Original request.');
});

test('project request content is shared across jobs and diagnostics while exact redacted inputs remain readable', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-request-content-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const contentDirectory = path.join(root, 'request-content'), clock = () => '2026-10-26T00:00:00.000Z';
  const messages = [{ role: 'system', content: 'Shared instructions.' }, { role: 'user', content: '文字 private-neutral-key' },
    { role: 'assistant', tool_calls: [{ id: 'call_1', function: { name: 'read_resource', arguments: '{"file":"data/dialogue.json"}' } }] }];
  const tools = [{ type: 'function', function: { name: 'read_resource', parameters: { type: 'object', properties: { file: { type: 'string' } } } } }];
  const request = { url: 'https://neutral.invalid', body: { model: 'neutral', messages, tools, temperature: 0.2 } };
  const refs = [];
  for (let index = 0; index < 2; index++) {
    const artifact = await createRequestArtifact({ directory: path.join(root, `job-${index}`), contentDirectory, requestId: `request-${index}`, request,
      secrets: ['private-neutral-key'], diagnostics: true, clock });
    await artifact.observe({ type: 'send', body: request.body });
    await artifact.observe({ type: 'text-delta', text: 'Complete final reply.' });
    refs.push(await artifact.finish({ usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'stop' }));
  }
  assert.equal((await readdir(contentDirectory)).length, 4, 'three distinct messages plus one tool schema are stored only once');
  for (const ref of refs) {
    const manifest = JSON.parse(await readFile(path.join(ref.directory, 'request.json'), 'utf8'));
    assert.equal(manifest.body.messages, undefined); assert.equal(manifest.body.tools, undefined);
    assert.equal(manifest.requestContent.messages.length, 3);
    const restored = await readRequestArtifact(ref), expected = { schema: 'pinhao-request-artifact-1', capturedAt: clock(), ...redactRequestMaterial(request, ['private-neutral-key']) };
    assert.deepEqual(restored, expected); assert.equal(JSON.stringify(restored), JSON.stringify(expected), 'all request field ordering is preserved too');
    const event = JSON.parse((await readFile(path.join(ref.directory, 'events.jsonl'), 'utf8')).trim());
    assert.deepEqual((await resolveRequestMaterial(event, ref)).body, redactRequestMaterial(request.body, ['private-neutral-key']));
    assert.equal(await readFile(path.join(ref.directory, 'final.txt'), 'utf8'), 'Complete final reply.');
  }
  for (const file of await readdir(contentDirectory)) assert.doesNotMatch(await readFile(path.join(contentDirectory, file), 'utf8'), /private-neutral-key/);
  assert.equal(request.body.messages[1].content, '文字 private-neutral-key', 'capturing evidence does not alter the outgoing input');
});

test('concurrent request captures publish complete shared blobs and reject missing, escaping or corrupted contents', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-request-content-race-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const contentDirectory = path.join(root, 'content'), request = { body: { messages: [{ role: 'user', content: 'shared '.repeat(4000) }], tools: [] } };
  const refs = await Promise.all(Array.from({ length: 12 }, async (_, index) => (await createRequestArtifact({ directory: root, contentDirectory,
    requestId: `r${index}`, request })).finish({})));
  assert.deepEqual((await readRequestArtifact(refs[0])).body, request.body);
  assert.equal((await readdir(contentDirectory)).length, 2);
  const record = JSON.parse(await readFile(path.join(refs[0].directory, 'request.json'), 'utf8'));
  await assert.rejects(resolveRequestMaterial({ ...record, requestContent: { ...record.requestContent, messages: ['../outside'] } }, { contentDirectory }), /引用无效/);
  await assert.rejects(resolveRequestMaterial(record), /内容目录/);
  const file = path.join(contentDirectory, `${record.requestContent.messages[0]}.json`);
  await writeFile(file, '{}');
  await assert.rejects(readRequestArtifact(refs[0]), /内容已改变/);
  await assert.rejects(createRequestArtifact({ directory: root, contentDirectory, requestId: 'corrupted', request }), /内容已改变/);
  await unlink(file);
  await assert.rejects(readRequestArtifact(refs[0]), { code: 'ENOENT' });
});

test('request content references never follow a substituted symlink', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-request-content-link-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const artifact = await createRequestArtifact({ directory: root, requestId: 'link', request: { body: { messages: [{ role: 'user', content: 'original' }] } } });
  const ref = await artifact.finish({}), manifest = JSON.parse(await readFile(path.join(ref.directory, 'request.json'), 'utf8'));
  const file = path.join(ref.contentDirectory, `${manifest.requestContent.messages[0]}.json`), outside = path.join(root, 'outside.json');
  await writeFile(outside, await readFile(file)); await unlink(file);
  try { await symlink(outside, file, 'file'); } catch (error) { if (error.code !== 'EPERM') throw error; t.skip('host does not permit isolated symlink fixture'); return; }
  await assert.rejects(readRequestArtifact(ref), /普通内容文件/);
});

test('local validation failures retain the already returned provider usage without becoming successful', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-request-billing-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const artifact = await createRequestArtifact({ directory: root, requestId: 'billing', request: {} });
  await artifact.observe({ type: 'text-delta', text: 'Complete reply.' });
  await artifact.observe({ type: 'body-end' });
  const ref = await artifact.fail(Object.assign(new Error('Local validation rejected the target'), { code: 'INVALID_REVIEW' }),
    { usage: { inputTokens: 30, outputTokens: 10 }, rawUsage: { cost: 0.012 }, requestId: 'provider-1', transportRequests: 1, finishReason: 'stop' });
  const result = JSON.parse(await readFile(path.join(ref.directory, 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed'); assert.equal(result.error.code, 'INVALID_REVIEW');
  assert.equal(result.summary.usage.totalTokens, 40); assert.equal(result.summary.usage.cost, 0.012);
  assert.equal(result.summary.transportRequests, 1); assert.equal(result.finalBodyStatus, 'complete');
});

test('SDK text request usage agrees with its receipt and a fresh-process completion report', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-sdk-usage-'));
  const gameDir = path.join(root, 'original'), dataDir = path.join(root, 'data');
  let service;
  t.after(async () => {
    await service?.close();
    resetUsage();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const source = 'The bell rang.';
  await mkdir(gameDir);
  await writeFile(path.join(gameDir, 'original.txt'), source);

  const cases = [
    { name: 'raw hit with SDK zero', cache: { prompt_cache_hit_tokens: 64 }, expectedRead: 64 },
    { name: 'explicit zero', cache: { prompt_tokens_details: { cached_tokens: 0 } }, expectedRead: 0 },
    { name: 'unreported cache hit', cache: {}, expectedRead: null },
    { name: 'currency without a reported charge or returned model', cache: {}, expectedRead: null, noCost: true },
    { name: 'paid truncated stream', cache: { prompt_cache_hit_tokens: 23, cache_creation_input_tokens: 4 },
      expectedRead: 23, expectedWrite: 4, failure: 'MODEL_OUTPUT_TRUNCATED' },
  ];
  const rawUsage = { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92,
    completion_tokens_details: { reasoning_tokens: 3 }, cost: 0.125 };
  const usageFor = scenario => {
    const usage = { ...rawUsage, ...scenario.cache };
    if (scenario.noCost) { delete usage.cost; usage.currency = 'CNY'; }
    return usage;
  };
  let active, requests = 0, terminal;
  const server = createServer((request, response) => {
    request.resume();
    requests++;
    const usage = usageFor(active);
    if (active.failure) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ model: 'neutral-served-model', choices: [{ index: 0, delta: { content: '[u1]\n钟声' } }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage })}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: active.noCost ? undefined : 'neutral-served-model',
        choices: [{ index: 0, message: { content: '[u1]\n钟声响了。\n[完成]' }, finish_reason: 'stop' }], usage }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  service = await createService({ dataDir, scriptTools: null, imageTools: null,
    provider: async input => {
      try { return terminal = await sdkProvider(input); }
      catch (error) { terminal = error; throw error; }
    },
    worker: async (command, input) => {
      if (command === 'probe') return { engine: 'MV' };
      if (command === 'extract') {
        await mkdir(input.workspaceDir, { recursive: true });
        await writeFile(path.join(input.workspaceDir, 'manifest.json'), '{}');
        return { workspaceDir: input.workspaceDir,
          units: [{ id: 'neutral-bell', kind: 'message', source, context: { file: 'scene.json' }, tokens: [] }] };
      }
      if (command === 'build') {
        await mkdir(input.outputDir, { recursive: true });
        return { buildDir: input.outputDir };
      }
      if (command === 'assemble') {
        await mkdir(input.outputDir, { recursive: true });
        const launchPath = path.join(input.outputDir, 'Game.exe');
        await writeFile(launchPath, 'Neutral fixture executable.');
        return { outputDir: input.outputDir, launchPath };
      }
      assert.ok(['catalog', 'roundtrip', 'validate'].includes(command), command);
      return {};
    } });
  await service.saveSettings({ ...defaultSettings(), concurrency: 1,
    connection: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'neutral-usage-fixture' } });

  const reports = [];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    active = scenario;
    requests = 0;
    terminal = undefined;
    resetUsage();
    const failed = Boolean(scenario.failure);
    const { id: projectId, workspaceDir, status } = await service.createProject({ gameDir });
    assert.equal(status, 'ready');
    await service.startProject({ projectId, mode: 'translation' });
    const deadline = Date.now() + 8000;
    let project;
    do {
      project = await service.getProject({ projectId });
      if (project.status !== 'running') break;
      await delay(10);
    } while (Date.now() < deadline);
    assert.equal(project.status, failed ? 'paused' : 'completed', project.lastError ?? project.stage);
    assert.equal(requests, 1);
    assert.deepEqual(terminal.rawUsage, usageFor(scenario));
    assert.equal(terminal.usage.inputTokenDetails.cacheReadTokens, 0, 'the SDK normalizes an absent cache count to zero');
    if (failed) assert.equal(terminal.code, scenario.failure);

    const expected = { promptTokens: 80, completionTokens: 12, totalTokens: 92, reasoningTokens: 3,
      cacheReadTokens: scenario.expectedRead, cacheWriteTokens: scenario.expectedWrite ?? null, cost: scenario.noCost ? null : 0.125 };
    const entries = usageEntries({ role: 'translation' });
    assert.deepEqual(entries, [], 'project requests use the durable ledger exclusively');
    assert.equal(usageSummary().total.requests, 0);

    const requestDir = path.join(workspaceDir, 'requests');
    const [id, ...extra] = (await readdir(requestDir)).filter(name => name !== '.request-content');
    assert.deepEqual(extra, []);
    const receiptDir = path.join(requestDir, id);
    const receipt = JSON.parse(await readFile(path.join(receiptDir, 'result.json'), 'utf8'));
    assert.equal(receipt.status, failed ? 'failed' : 'received');
    assert.equal(receipt.summary.transportRequests, 1);
    assert.deepEqual(receipt.summary.usage, expected);
    const events = (await readFile(path.join(receiptDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const terminalEvent = events.find(event => event.type === 'send-terminal' && event.terminal === 'response');
    assert.equal(terminalEvent.responseModel, scenario.noCost ? undefined : 'neutral-served-model');
    assert.equal(terminalEvent.referenceCurrency, scenario.noCost ? 'CNY' : undefined);
    assert.equal(terminalEvent.costCurrency, undefined);
    if (failed) {
      const failures = events.filter(event => event.type === 'failure');
      assert.equal(failures.length, 1);
      assert.equal(receipt.error.code, scenario.failure);
      assert.deepEqual(failures[0].usage, expected);
    }

    const report = await service.completionReport({ projectId });
    const { cost, ...tokens } = expected;
    const counters = { requests: 1, httpAttempts: 1, receivedRequests: failed ? 0 : 1, failedRequests: failed ? 1 : 0,
      unknownUsageAttempts: 0, unknownCostAttempts: Number(scenario.noCost === true), knownCost: cost, ...tokens };
    assert.deepEqual(Object.fromEntries(Object.keys(counters).map(key => [key, report.textUsage.total[key]])), counters);
    assert.equal(report.textUsage.evidenceComplete, true);
    assert.equal(report.textUsage.referenceEstimate.coveredAttempts, 0);
    assert.equal(report.textUsage.referenceEstimate.unpricedAttempts, 1);
    assert.match(report.text, new RegExp(`缓存读取 ${scenario.expectedRead ?? '未知'}；`));
    assert.equal(report.textUsage.delivery.acceptedSourceCharacters, failed ? 0 : source.length);
    reports.push({ projectId, report });
  });

  await service.close();
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { createService } from ${JSON.stringify(import.meta.resolve('./service.mjs'))};
    const [dataDir, ...projectIds] = process.argv.slice(1);
    const service = await createService({ dataDir, worker: async () => ({}) });
    try {
      const reports = await Promise.all(projectIds.map(async projectId => ({ projectId, report: await service.completionReport({ projectId }) })));
      process.stdout.write(JSON.stringify(reports));
    } finally { await service.close(); }
  `, dataDir, ...reports.map(({ projectId }) => projectId)], { timeout: 15000, windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(reports)));
  assert.equal(requests, 1, 'opening the saved reports does not send another request');
});

test('21 text artifacts rebuild the live ledger and its old database migration after dispatch without a receipt', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-text-ledger-rebuild-'));
  const directory = path.join(root, 'requests');
  let store = createStore(root);
  t.after(async () => {
    if (store.db.isOpen) store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const projectId = 'p', taskId = 'physical-task', logicalStepId = 'logical-task';
  store.put('projects', { id: projectId, name: 'Fixture' });
  store.putTask(projectId, { id: taskId, fingerprint: 'current', logicalStepId, requestHistory: Array.from({ length: 20 }, (_, i) => ({ id: `r${i + 1}` })) });
  for (let i = 0; i < 21; i++) {
    const requestId = `r${i}`, evidenceContinuation = i === 1, targetUnitIds = [`line-${i}`];
    const binding = { requestId, projectId, taskId, logicalStepId, role: 'translation', evidenceContinuation, targetUnitIds };
    const artifact = await createRequestArtifact({ directory, requestId,
      request: { role: 'translation', evidenceContinuation, targetUnitIds, logicalStepId, requestContext: { projectId, taskId } },
      onLedger: patch => store.observeTextRequest(projectId, { ...binding, ...patch }),
    });
    await artifact.observe({ type: 'queued' });
    const transportRequests = i === 1 ? 2 : 1;
    for (let index = 1; index <= transportRequests; index++) {
      assert.deepEqual(store.reserveTextSend(projectId, { ...binding, index }), { ok: true });
      await artifact.observe({ type: 'send', index, dispatched: true });
      if (i < 20) await artifact.observe({ type: 'headers', index, statusCode: i === 1 && index === 1 ? 400 : 200 });
      if (i === 1 && index === 1) await artifact.observe({ type: 'send-terminal', index, terminal: 'rejection' });
    }
    if (i === 20) continue;
    if (i === 0) {
      await artifact.observe({ type: 'evidence-processed', evidenceRounds: 1, evidenceQueries: 2, localPages: 1, pageHits: 1 });
    }
    const cache = i % 3 === 0 ? { prompt_cache_hit_tokens: 7 } : i % 3 === 1 ? { prompt_cache_hit_tokens: 0 } : {};
    const usage = { inputTokens: 10, outputTokens: 2, inputTokenDetails: { cacheReadTokens: 0 }, raw: {} };
    const rawUsage = { ...cache, total_cost: 0.125 };
    if (i === 19) {
      await artifact.observe({ type: 'failure', category: 'response_structure', transportRequests, usage, rawUsage });
      await artifact.fail(Object.assign(new Error('invalid shape'), { category: 'response_structure' }), { transportRequests });
    } else await artifact.finish({ transportRequests, usage, rawUsage });
  }
  await cp(path.join(directory, 'r0'), path.join(directory, 'duplicate-r0'), { recursive: true });
  const live = store.textRequestUsage(projectId), read = async () => loadTextRequestLedger(directory, { projectId });
  assert.deepEqual(Object.fromEntries(Object.entries(live.total).filter(([key]) => [
    'requests', 'httpAttempts', 'promptTokens', 'completionTokens', 'cacheReadTokens', 'unknownCostAttempts',
    'unknownUsageAttempts', 'knownCost', 'unresolvedRequests', 'uncertainDispatchAttempts', 'paidEvidenceContinuations',
    'evidenceRounds', 'evidenceQueries', 'localPages', 'pageHits',
  ].includes(key))), {
    requests: 21, httpAttempts: 22, promptTokens: 200, completionTokens: 40, cacheReadTokens: 49, unknownCostAttempts: 2, unknownUsageAttempts: 2,
    knownCost: 2.5, unresolvedRequests: 1, uncertainDispatchAttempts: 0, paidEvidenceContinuations: 1,
    evidenceRounds: 1, evidenceQueries: 2, localPages: 1, pageHits: 1,
  });
  const history = await read();
  assert.equal(history.entries.length, 22);
  assert.equal(history.entries.find(({ requestId }) => requestId === 'r0').usage.cacheReadTokens, 7);
  assert.equal(history.entries.find(({ requestId }) => requestId === 'r1').usage.cacheReadTokens, 0);
  assert.equal(history.entries.find(({ requestId }) => requestId === 'r2').usage.cacheReadTokens, null);
  assert.deepEqual(store.textRequestAwaiting(projectId, logicalStepId).map(({ requestId, targetUnitIds }) => ({ requestId, targetUnitIds })),
    [{ requestId: 'r20', targetUnitIds: ['line-20'] }]);
  store.close();
  store = createStore(root, { expectedProjectId: projectId });
  store.backfillTextRequests(projectId, history);
  assert.deepEqual(store.textRequestUsage(projectId), live);
  const taskBefore = store.one('tasks', taskId);

  store.db.exec('DROP TABLE text_request_ledger');
  store.close();
  store = createStore(root, { expectedProjectId: projectId });
  assert.equal(store.textRequestUsage(projectId).total.requests, 0);
  store.backfillTextRequests(projectId, await read());
  store.backfillTextRequests(projectId, await read());
  assert.deepEqual(store.textRequestUsage(projectId), live);
  assert.deepEqual(store.one('tasks', taskId), taskBefore);
  assert.equal(store.textRequestAwaiting(projectId, logicalStepId)[0].requestId, 'r20');
});

test('failed reasoning-only streams retain counters, usage and timings but not repeated provider payloads', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-reasoning-only-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const artifact = await createRequestArtifact({ directory: root, requestId: 'timeout', request: { prompt: 'Original request.' } });
  await artifact.observe({ type: 'send', at: '2026-10-24T00:00:00.000Z', body: { large: 'Duplicate material.' } });
  for (let index = 0; index < 100; index++) {
    await artifact.observe({ type: 'raw-chunk', text: 'data: repeated wire material\n\n' });
    await artifact.observe({ type: 'reasoning-delta', at: '2026-10-24T00:00:01.000Z', text: 'thinking ' });
  }
  await artifact.observe({ type: 'failure', code: 'ETIMEDOUT', category: 'timeout', providerMetadata: { unbounded: 'ignored' },
    rawUsage: { prompt_tokens: 30, completion_tokens: 100, prompt_cache_hit_tokens: 17, cost: 0.01 } });
  const reference = await artifact.fail(Object.assign(new Error('Response timed out'), { code: 'ETIMEDOUT', category: 'timeout',
    transportRequests: 1, usage: { inputTokens: 30, outputTokens: 100, cacheReadTokens: 0 } }));
  assert.equal(reference.reasoningCharacters, 900);
  assert.equal(reference.firstOutputAt, '2026-10-24T00:00:01.000Z');
  assert.equal(reference.sentAt, '2026-10-24T00:00:00.000Z');
  assert.deepEqual((await readdir(reference.directory)).sort(), ['events.jsonl', 'request.json', 'result.json']);
  const eventsText = await readFile(path.join(reference.directory, 'events.jsonl'), 'utf8');
  assert.equal(eventsText.trim().split('\n').length, 2);
  assert.doesNotMatch(eventsText, /Duplicate material|providerMetadata|unbounded|thinking/);
  const failureEvent = JSON.parse(eventsText.trim().split('\n')[1]);
  assert.equal(failureEvent.usage.cost, 0.01);
  const resultPath = path.join(reference.directory, 'result.json');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  assert.deepEqual(result.summary.usage, failureEvent.usage);
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal(result.finalBodyStatus, 'not-captured');

  const current = await loadRequestUsageSummary(root);
  assert.equal(current.total.requests, 1);
  assert.equal(current.total.httpAttempts, 1);
  assert.equal(current.total.failedRequests, 1);
  assert.equal(current.total.totalTokens, 130);
  assert.equal(current.total.cacheReadTokens, 17);
  assert.equal(current.total.knownCost, 0.01);
  result.summary.usage.cacheReadTokens = 0;
  result.summary.usage.cost = null;
  await writeFile(resultPath, JSON.stringify(result));
  assert.deepEqual(await loadRequestUsageSummary(root), current, 'an older failed receipt can recover usage from its own terminal event');
});

test('interrupted final text is preserved once and labelled partial, with split credentials removed', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-partial-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const secret = 'private-split-test-credential';
  const artifact = await createRequestArtifact({ directory: root, requestId: 'partial', request: {}, secrets: [secret] });
  for (const text of ['answer ', 'private-split-', 'test-credential ', 'Bearer ', 'another-credential ', 'unfinished']) await artifact.observe({ type: 'text-delta', text });
  const reference = await artifact.fail(Object.assign(new Error(`${'x'.repeat(4090)}${secret}`), { code: 'ECONNRESET', category: 'transport' }));
  assert.equal(reference.finalBodyStatus, 'partial');
  const final = await readFile(path.join(reference.directory, 'final.txt'), 'utf8');
  assert.equal(final, 'answer [REDACTED] Bearer [REDACTED] unfinished');
  const result = await readFile(path.join(reference.directory, 'result.json'), 'utf8');
  assert.doesNotMatch(result, /unfinished|privat|another-credential/);
});
