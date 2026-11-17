import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { commandErrorRecord, restoreCommandError } from '../../../../packages/contracts/command-errors.js';
import { serviceMethods } from '../host.mjs';
import { primaryProjectAction, requestProjectWork, technicalNeeds } from '../../src/technical-action.ts';

const project = adaptation => ({ id: 'interface-project', status: 'paused', adaptationPending: true, adaptation });

test('the UI extraction action invokes retryAdaptation rather than ordinary production', async () => {
  const calls = [];
  const api = { retryAdaptation: async input => calls.push(['retryAdaptation', input]), startProject: async input => calls.push(['startProject', input]) };
  const pending = project({ status: 'needs-review', retryable: true });
  assert.equal(primaryProjectAction(pending), 'retry-adaptation');
  await requestProjectWork(api, pending);
  assert.deepEqual(calls, [['retryAdaptation', { projectId: pending.id }]]);
  await requestProjectWork(api, { ...pending, adaptationPending: false });
  assert.equal(calls[1][0], 'startProject');
});

test('a host format blocker is not a prompt to switch models or to rerun paid investigation', () => {
  const blocked = project({ blocked: true, retryable: false, stopReasonCode: 'HOST_VERIFICATION_BLOCKED' });
  assert.equal(primaryProjectAction(blocked), 'blocked');
  assert.equal(primaryProjectAction({ ...blocked, adaptation: { ...blocked.adaptation, retryContextChanged: true } }), 'retry-adaptation');
  assert.equal(primaryProjectAction(project({ blocked: true, stopReasonCode: 'MODEL_CAPACITY_REQUIRED' })), 'settings');
});

test('requirements from a non-first job remain visible and aggregate duplicates do not create a second row', () => {
  const need = { requirementRef: 'requirement-two', kind: 'FORMAT_UNSUPPORTED', nextActions: ['补齐资源验证能力'] };
  const p = project({ jobs: [{ id: 'first', status: 'verified' }, { id: 'second', status: 'needs-review', files: ['archive.pck'], candidateId: 'candidate-two', validationId: 'validation-two', blockedNeeds: [need] }], blockedNeeds: [need] });
  const rows = technicalNeeds(p);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].jobId, 'second'); assert.equal(rows[0].candidateId, 'candidate-two');
  assert.equal(rows[0].validationId, 'validation-two'); assert.equal(rows[0].need.requirementRef, need.requirementRef);
});

test('controlled error envelopes preserve recovery facts without arbitrary error internals', () => {
  const error = Object.assign(new Error('Please wait'), { code: 'RATE_LIMITED', category: 'rate_limit', statusCode: 429, retryAfterMs: 2200,
    candidateId: 'candidate-one', validationId: 'validation-one', blockedNeeds: [{ requirementRef: 'requirement-one', kind: 'FORMAT_UNSUPPORTED', missingEvidence: { locatorType: 'archive-member', secret: 'not-for-renderer' } }],
    stack: 'private stack', request: { headers: { authorization: 'private' } }, apiKey: 'private' });
  const envelope = JSON.parse(JSON.stringify(commandErrorRecord(error)));
  const restored = restoreCommandError(envelope);
  assert.equal(restored.message, 'Please wait'); assert.equal(restored.code, 'RATE_LIMITED');
  assert.equal(restored.statusCode, 429); assert.equal(restored.category, 'rate_limit'); assert.equal(restored.retryAfterMs, 2200);
  assert.equal(restored.candidateId, 'candidate-one'); assert.equal(restored.validationId, 'validation-one');
  assert.deepEqual(envelope.blockedNeeds[0].missingEvidence, { locatorType: 'archive-member' });
  assert.equal(envelope.stack, undefined); assert.equal(envelope.request, undefined); assert.equal(envelope.apiKey, undefined);
  assert.doesNotMatch(commandErrorRecord(new Error('api_key=neutral-private-value')).message, /neutral-private-value/);
});

async function preloadApi(invoke) {
  const exposed = new Map();
  const output = await build({ entryPoints: [fileURLToPath(new URL('../preload.mjs', import.meta.url))], bundle: true, write: false,
    format: 'cjs', platform: 'node', external: ['electron'] });
  const electron = { contextBridge: { exposeInMainWorld: (name, value) => exposed.set(name, value) },
    ipcRenderer: { invoke, on() {}, removeListener() {} }, webUtils: { getPathForFile: () => 'neutral.exe' } };
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(name => { assert.equal(name, 'electron'); return electron; }, loaded, loaded.exports);
  return exposed.get('pinhao');
}

test('project permission changes and completion reports reach their desktop service commands', async () => {
  const calls = [];
  const api = await preloadApi(async (...args) => { calls.push(args); return { ok: true, result: 'received' }; });
  for (const [method, input] of [
    ['setWorkspaceExecution', { projectId: 'interface-project', granted: true }],
    ['setWorkspaceExecution', { projectId: 'interface-project', granted: false }],
    ['completionReport', { projectId: 'interface-project' }],
  ]) {
    assert.ok(serviceMethods.has(method));
    assert.equal(await api[method](input), 'received');
    assert.deepEqual(calls.at(-1), ['pinhao:command', method, input]);
  }
  assert.equal(calls.length, 3);
});

test('the actual preload API reconstructs structured command failures', async () => {
  const error = { message: 'Too many requests', code: 'RATE_LIMITED', category: 'rate_limit', statusCode: 429, retryAfterMs: 5000 };
  const api = await preloadApi(async () => ({ ok: false, error: commandErrorRecord(error) }));
  await assert.rejects(api.retryAdaptation({ projectId: 'interface-project' }), e =>
    e.code === 'RATE_LIMITED' && e.statusCode === 429 && e.category === 'rate_limit' && e.retryAfterMs === 5000);
});

test('the browser API fallback preserves the same structured command failure', async () => {
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch;
  globalThis.window = {};
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: commandErrorRecord({
    message: 'Please wait', code: 'RATE_LIMITED', category: 'rate_limit', statusCode: 429, retryAfterMs: 3200,
  }) }), { status: 400, headers: { 'content-type': 'application/json' } });
  try {
    const browser = await import('../../src/api.ts?browser-interface-contract');
    await assert.rejects(browser.api.retryAdaptation({ projectId: 'interface-project' }), error =>
      error.code === 'RATE_LIMITED' && error.statusCode === 429 && error.category === 'rate_limit' && error.retryAfterMs === 3200);
  } finally { globalThis.window = previousWindow; globalThis.fetch = previousFetch; }
});

test('actual overview components show candidate and non-first-job blocker identities honestly', async () => {
  const previous = globalThis.window; globalThis.window = { pinhao: {} };
  let view;
  try {
    const output = await build({ entryPoints: [fileURLToPath(new URL('../../src/App.tsx', import.meta.url))], bundle: true, write: false,
      format: 'cjs', platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'lucide-react'] });
    const loaded = { exports: {} };
    new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
    view = loaded.exports;
  } finally { globalThis.window = previous; }
  const p = project({ jobs: [{ id: 'first', status: 'verified' }, { id: 'second', status: 'needs-review', resource: 'archive.pck', candidateId: 'candidate-two', validationId: 'validation-two', blockedNeeds: [{ requirementRef: 'requirement-two', kind: 'FORMAT_UNSUPPORTED' }] }] });
  const html = renderToStaticMarkup(createElement(view.TechnicalBlockers, { project: p }));
  assert.match(html, /archive\.pck/); assert.match(html, /candidate-two/); assert.match(html, /validation-two/); assert.match(html, /requirement-two/);
  const outcomes = renderToStaticMarkup(createElement(view.AdaptationOutcome, { adaptation: { status: 'needs-review', addedUnits: 0, remainingCandidates: 4000 }, coverage: { truncated: true } }));
  assert.match(outcomes, /待甄别候选 4,000 项/); assert.match(outcomes, /扫描尚未完整/);
  assert.match(outcomes, /本次新增文字 0 条/);
  assert.match(outcomes, /候选.*检查后加入工作台/);
  assert.doesNotMatch(outcomes, /待确认文字.*条/);
});

test('actual omission form validates, cancels without submission and forwards its exact desktop payload', async () => {
  const previous = globalThis.window; globalThis.window = { pinhao: {} }; let view;
  try {
    const output = await build({ entryPoints: [fileURLToPath(new URL('../../src/App.tsx', import.meta.url))], bundle: true, write: false,
      format: 'cjs', platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'lucide-react'] });
    const loaded = { exports: {} };
    new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports); view = loaded.exports;
  } finally { globalThis.window = previous; }
  assert.equal(view.omissionInput('', 'Missing'), null);
  assert.equal(view.omissionInput(Array(9).fill('scene.json').join('\n'), 'Missing'), null);
  assert.equal(view.omissionInput('scene.json', 'x'.repeat(1001)), null);
  const calls = [], api = await preloadApi(async (...args) => { calls.push(args); return { ok: true, result: 'accepted' }; });
  let closed = 0;
  const props = { files: ' scene.json\nscene.json ', reason: ' Missing scene. ', busy: false, error: '', onChange() {},
    onClose: () => { closed++; }, onSubmit: omission => api.retryAdaptation({ projectId: 'interface-project', omission }) };
  const modal = view.OmissionIntake(props), form = modal.props.children;
  const html = renderToStaticMarkup(createElement(view.OmissionIntake, props));
  assert.match(html, /资源相对文件/); assert.match(html, /只调查指定资源/);
  form.props.children.at(-1).props.children[0].props.onClick();
  assert.equal(closed, 1); assert.equal(calls.length, 0);
  view.OmissionIntake({ ...props, files: '' }).props.children.props.onSubmit({ preventDefault() {} });
  assert.equal(calls.length, 0);
  await form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['pinhao:command', 'retryAdaptation', { projectId: 'interface-project', omission: { files: ['scene.json'], reason: 'Missing scene.' } }]]);
});
