import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { decideTextRetry, textFailureFacts, parseRetryAfter } from './text-retry-policy.mjs';
import { retryAfterMilliseconds } from './provider.mjs';
import { reconcileCandidates } from './result-acceptance.mjs';
import { providerFailure, createRequestCooldown, isTransientRequestFailure } from './request-recovery.mjs';
import { outputManifest, verifyOutput } from './output-manifest.mjs';

test('candidate recovery uses linked-field equality and preserves unrelated records', () => {
  const units = ['a', 'b', 'c'].map(id => ({ id, translation: 'source', context: id === 'c' ? {} : { syncGroup: 'linked' } }));
  const candidates = new Map([['a', { translation: '甲' }], ['b', { translation: '乙' }], ['c', { translation: '丙' }]]);
  const result = reconcileCandidates({ units, candidates, validate() {} });
  assert.deepEqual(result.accepted.map(unit => unit.id), ['c']);
  assert.equal(result.errors.length, 1);
  candidates.set('a', { translation: '甲' }); candidates.set('b', { translation: '甲' });
  assert.equal(reconcileCandidates({ units, candidates, validate() {} }).accepted.length, 3);
});

test('linked recovery checks existing group members and isolates incomplete candidates', () => {
  const a = { id: 'a', translation: '原文', context: { syncGroup: 'g' } };
  const b = { id: 'b', translation: '现译', context: { syncGroup: 'g' } };
  assert.equal(reconcileCandidates({ units: [a], allUnits: [a, b], candidates: new Map([['a', { translation: '冲突' }]]), validate() {} }).accepted.length, 0);
  assert.equal(reconcileCandidates({ units: [a, b], candidates: new Map([['a', { translation: '现译' }]]), validate() {} }).accepted.length, 0);
});

test('provider failure retains truncation metadata and parses Retry-After without real waiting', async () => {
  let time = 1000;
  const waits = [];
  const error = Object.assign(new Error('truncated'), { finishReason: 'length', usage: { inputTokens: 12 }, cause: { responseHeaders: { 'Retry-After': '2' } } });
  assert.deepEqual(providerFailure(error, time), { finishReason: 'length', usage: { inputTokens: 12 }, retryAfterMs: 2000 });
  const cooldown = createRequestCooldown({ clock: () => time, sleep: async ms => { waits.push(ms); time += ms; } });
  cooldown.defer('connection', error); await cooldown.wait('connection');
  assert.deepEqual(waits, [2000]);
  assert.equal(providerFailure({ headers: { 'retry-after': new Date(7000).toUTCString() } }, 1000).retryAfterMs, 6000);
});

test('shared cooldown can be interrupted and its future deadline remains valid', async () => {
  const cooldown = createRequestCooldown();
  cooldown.defer('connection', { headers: { 'retry-after': '20' } });
  const controller = new AbortController();
  const pending = cooldown.wait('connection', controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('transient recovery distinguishes real connection failures from authentication, credit and safety errors', () => {
  for (const error of [
    { code: 'UND_ERR_SOCKET' }, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } },
    { name: 'TimeoutError', message: 'The operation was aborted due to timeout' },
    { statusCode: 408 }, { statusCode: 429 }, { cause: { statusCode: 503 } },
    { code: 'PROVIDER_CAPACITY', statusCode: 402 }, { message: 'Cannot connect to API: other side closed' },
  ]) assert.equal(isTransientRequestFailure(error), true, JSON.stringify(error));
  for (const error of [
    { statusCode: 401, message: 'network authentication failed' }, { statusCode: 403 }, { statusCode: 402 },
    { code: 'EACCES', message: 'network access denied' }, { code: 'ENOSPC' }, { code: 'ERR_MODULE_NOT_FOUND' },
    { code: 'MODEL_OUTPUT_TRUNCATED' }, { code: 'MODEL_REASONING_ONLY' }, { code: 'READ_NO_PROGRESS' },
    { code: 'INVALID_REVIEW' }, { code: 'INVALID_RESPONSE', message: 'network is a term in this malformed reply' },
    { message: 'API key is missing' }, { message: 'model was not found' },
  ]) assert.equal(isTransientRequestFailure(error), false, JSON.stringify(error));
});

test('output proof detects changed managed resources and ignores player saves and logs', async t => {
  const base = path.resolve('local/acceptance-tests'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'Game.exe'), 'fixture');
  await writeFile(path.join(root, 'Map001.json'), '中文');
  const proof = await outputManifest(root);
  await mkdir(path.join(root, 'save')); await writeFile(path.join(root, 'save/file1.rmmzsave'), 'player');
  await writeFile(path.join(root, 'game.log'), 'runtime');
  assert.equal((await verifyOutput(root, proof)).valid, true);
  await writeFile(path.join(root, 'Map001.json'), 'English');
  assert.equal((await verifyOutput(root, proof)).valid, false);
});

const policyNow = Date.UTC(2026, 0, 1);
for (const [value, expected] of [
  [' 2 ', 2000], ['0.25', 250], [new Date(policyNow + 7000).toUTCString(), 7000],
  [new Date(policyNow - 1000).toUTCString(), 0], ['-1', undefined], ['+0.5', undefined],
  ['not a date', undefined], ['', undefined], ['9'.repeat(400), undefined],
]) test(`Retry-After agrees across transport and recovery for ${value.slice(0, 32)}`, () => {
  assert.equal(parseRetryAfter(value, policyNow), expected);
  assert.equal(retryAfterMilliseconds(value, policyNow), expected);
  assert.equal(providerFailure({ cause: { headers: { 'Retry-After': value } } }, policyNow).retryAfterMs, expected);
});

for (const [label, error, phase, used, accepted, extra, action, reason, wait] of [
  ['timeout on first transport', { code: 'ETIMEDOUT' }, 'translation', 0, [], {}, 'retry', 'ETIMEDOUT', 500],
  ['last review transport', { code: 'ECONNRESET' }, 'review', 2, [], {}, 'pause', 'ECONNRESET'],
  ['rate limit after partial acceptance', { statusCode: 429 }, 'translation', 1, ['a'], { retryAfterMs: 2500 }, 'retry', 'network', 2500],
  ['review format progress', { code: 'INVALID_REVIEW' }, 'review', 2, ['a'], {}, 'save-progress', 'INVALID_REVIEW'],
  ['translation format progress', { code: 'INVALID_RESPONSE' }, 'translation', 2, ['a'], {}, 'save-progress', 'INVALID_RESPONSE'],
  ['accepted all targets', { code: 'INVALID_RESPONSE' }, 'translation', 2, ['a', 'b'], { hasUnfinished: false }, 'complete', 'INVALID_RESPONSE'],
  ['unknown billing before retry', { code: 'ECONNRESET' }, 'translation', 0, ['a'], { awaiting: true }, 'reconcile', 'unconfirmed-send'],
  ['exhausted refusal', { code: 'MODEL_REFUSAL' }, 'translation', 2, [], { lastEligibleTask: true }, 'pause', 'MODEL_REFUSAL'],
  ['review refusal within allowance', { code: 'MODEL_REFUSAL' }, 'review', 1, [], {}, 'retry', 'MODEL_REFUSAL'],
  ['third refused task', { code: 'MODEL_REFUSAL' }, 'translation', 2, [], { refusalCount: 3 }, 'pause', 'MODEL_REFUSAL'],
  ['connection cooldown after exhaustion', { statusCode: 503 }, 'transport', 2, [], {}, 'defer', 'network', 2000],
  ['missing local progress', { code: 'READ_NO_PROGRESS' }, 'review', 1, [], {}, 'pause', 'READ_NO_PROGRESS'],
]) test(`retry policy handles ${label}`, () => {
  const targets = [{ id: 'a', revision: 1 }, { id: 'b', revision: 2 }];
  const facts = { ...textFailureFacts(error), hasUnfinished: true, ...extra };
  assert.deepEqual(decideTextRetry(facts, phase, targets, new Set(accepted), { awaiting: extra.awaiting ? [{ requestId: 'sent', targetUnitIds: ['b'] }] : [] }, { used }, policyNow),
    { action, reason, deadline: wait === undefined ? undefined : policyNow + wait, remainingIds: ['a', 'b'].filter(id => !accepted.includes(id)) });
});

test('admission reconciles only overlapping sends and permits local replay of the matching receipt', () => {
  const awaiting = [{ requestId: 'previous', targetUnitIds: ['a'] }];
  const decide = (id, replayId) => decideTextRetry({}, 'admission', [{ id }], new Set(), { awaiting, replayId }, {}, policyNow).action;
  assert.equal(decide('a'), 'reconcile');
  assert.equal(decide('a', 'previous'), 'admit');
  assert.equal(decide('a', 'another'), 'reconcile');
  assert.equal(decide('b'), 'admit');
  awaiting.push({ requestId: 'legacy' });
  assert.equal(decide('a', 'previous'), 'reconcile');
});
