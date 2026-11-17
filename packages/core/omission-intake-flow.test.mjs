import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';
import { runAdaptation } from '../technical/adaptation.mjs';

async function fixture(t, options = {}) {
  const base = os.tmpdir(), root = await mkdtemp(path.join(base, 'omission-intake-')), gameDir = path.join(root, 'game'), dataDir = path.join(root, 'profile');
  await mkdir(gameDir); await writeFile(path.join(gameDir, 'scene.json'), JSON.stringify({ text: 'Known scene.', padding: options.large ? ' '.repeat(4 * 1024 * 1024) : '' }));
  await writeFile(path.join(gameDir, 'notes.txt'), 'ordinary developer notes');
  const calls = { technical: [], text: 0, build: 0 };
  const service = await createService({ dataDir, scriptTools: null, imageTools: null, adaptationLimits: options.limits,
    secrets: { encrypt: value => value, decrypt: value => value },
    provider: async () => { calls.text++; throw new Error('Omission intake cannot translate'); },
    adaptationProvider: async args => { calls.technical.push(args); return options.investigate ? options.investigate(args) : { status: 'needs-review', retryable: false, reason: 'Synthetic evidence is insufficient', continuation: { action: 'pause', reasonCode: 'EVIDENCE_REQUIRED' } }; },
    worker: async (command, args) => {
      if (command === 'catalog') return { engines: [] };
      if (command === 'probe') return { engine: 'MV', root: '.', capabilities: { extract: true, nativeBuild: true } };
      if (command === 'assistInfo') return { supported: false, modes: [] };
      if (command === 'extract') {
        await mkdir(path.join(args.workspaceDir, 'technical'), { recursive: true });
        const digest = value => createHash('sha256').update(value).digest('hex'), bytes = await readFile(path.join(args.gameDir, 'scene.json'));
        const manifest = JSON.stringify({ schema: 'rpgmaker-ai-work-v1', files: { 'scene.json': { sha256: digest(bytes) } }, units: { line: { file: 'scene.json', source: 'Known scene.', controls: {}, targets: [['text']] } } });
        await writeFile(path.join(args.workspaceDir, 'manifest.json'), manifest); await writeFile(path.join(args.workspaceDir, 'technical/manifest.sha256'), digest(manifest));
        return { workspaceDir: args.workspaceDir, units: [{ id: 'line', source: 'Known scene.', tokens: [], context: { file: 'scene.json' } }] };
      }
      if (command === 'roundtrip' || command === 'validate') return { valid: true, passed: true };
      if (command === 'build' || command === 'assemble') { calls.build++; throw new Error('Omission intake cannot build'); }
      throw new Error(`Unexpected fixture command ${command}`);
    } });
  t.after(async () => { await service.close(); const rel = path.relative(base, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); await rm(root, { recursive: true, force: true }); });
  const settings = defaultSettings(); settings.connection.model = 'synthetic'; settings.pauseOnLocalFailure = true; await service.saveSettings(settings);
  const created = await service.createProject({ gameDir });
  const inspect = action => { const db = createStore(dataDir); try { return action(db); } finally { db.close(); } };
  const unit = inspect(db => db.units(created.id)[0]);
  const saved = await service.saveText({ projectId: created.id, unitId: unit.id, translation: 'Manual text.', notes: 'Keep notes.', expectedRevision: unit.revision, action: 'confirm' });
  return { root, gameDir, service, created, calls, inspect, saved, settings };
}

test('explicit omission reaches a bounded technical job without altering text or production config', async t => {
  const f = await fixture(t), omission = { files: ['scene.json'], reason: 'Reported missing text in this file.' };
  assert.equal(f.created.adaptationAvailable, false);
  await assert.rejects(f.service.retryAdaptation({ projectId: f.created.id }), /已完成/);
  await f.service.saveSettings({ ...f.settings, targetLanguage: 'fr' });
  f.inspect(db => db.putTask(f.created.id, { id: 'retained-text-task', fingerprint: 'retained-text-fingerprint', role: 'translation', status: 'queued', unitIds: [f.saved.id], attempts: 0 }));
  const before = f.inspect(db => db.one('projects', f.created.id));
  await f.service.retryAdaptation({ projectId: f.created.id, omission });
  let current;
  for (let i = 0; i < 400; i++) { current = await f.service.getProject({ projectId: f.created.id }); if (current.status === 'paused' && !current.runtime.active) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(f.calls.technical.length, 1);
  assert.deepEqual(f.calls.technical[0].assignment.files, omission.files);
  assert.deepEqual(f.calls.technical[0].failure.omission, omission);
  await assert.rejects(access(path.join(f.calls.technical[0].gameDir, 'notes.txt')), { code: 'ENOENT' });
  assert.equal(f.calls.text, 0); assert.equal(f.calls.build, 0);
  const retained = f.inspect(db => ({ project: db.one('projects', f.created.id), unit: db.unit(f.created.id, f.saved.id) }));
  assert.equal(retained.project.targetLanguage, before.targetLanguage);
  assert.deepEqual(retained.project.textRound, before.textRound);
  assert.deepEqual(retained.unit, f.saved);
  assert.equal(f.inspect(db => db.tasks(f.created.id).find(task => task.id === 'retained-text-task').status), 'queued');
  const requestId = retained.project.adaptationRequest.id;
  await assert.rejects(f.service.retryAdaptation({ projectId: f.created.id, omission }), /已有|当前|阻碍/);
  assert.equal(f.inspect(db => db.one('projects', f.created.id).adaptationRequest.id), requestId);
  await assert.rejects(f.service.retryAdaptation({ projectId: f.created.id }), /Synthetic evidence is insufficient/);
  assert.equal(f.calls.technical.length, 1);
});

test('invalid omission inputs never create a request or buy technical work', async t => {
  const f = await fixture(t);
  for (const omission of [{ files: [], reason: 'Missing' }, { files: ['../outside'], reason: 'Missing' }, { files: ['save/slot.sav'], reason: 'Missing' },
    { files: ['absent.txt'], reason: 'Missing' }, { files: ['scene.json'], reason: '' }, { files: Array(9).fill('scene.json'), reason: 'Missing' }]) {
    await assert.rejects(f.service.retryAdaptation({ projectId: f.created.id, omission }));
    assert.equal(f.inspect(db => db.one('projects', f.created.id).adaptationRequest), undefined);
  }
  assert.equal(f.calls.technical.length, 0); assert.equal(f.calls.text, 0);
});

for (const large of [false, true]) test(`sealed native-file review finishes technical-only (large=${large})`, async t => {
  const f = await fixture(t, { large, investigate: args => runAdaptation({ ...args, generate: async ({ tools }) => {
    const denied = await tools.run_workspace.execute({ program: 'python', args: ['-c', 'raise RuntimeError("must not run")'] });
    assert.ok(denied.error); assert.match(denied.error.message, /允许|授权/);
    const page = await tools.inspect_coverage.execute({ kind: 'resource-file' }), resource = page.records.find(item => item.file === 'scene.json');
    assert.equal(resource.boundReferenceAllowed, true);
    for (let offset = 0;;) { const page = await tools.read_resource.execute({ file: 'scene.json', offset, length: 262144 }); if (page.nextOffset === null) break; offset = page.nextOffset; }
    const result = await tools.record_coverage_decisions.execute({ decisions: [{ id: resource.id, evidenceHash: resource.evidenceHash,
      disposition: 'bound-reference', reason: 'Read the complete file; its only display value already has the accepted native pointer.' }] });
    assert.equal(result.accepted, true, JSON.stringify(result));
  } }) });
  await f.service.retryAdaptation({ projectId: f.created.id, omission: { files: ['scene.json', 'scene.json'], reason: 'Check this reported omission.' } });
  let current;
  for (let i = 0; i < 500; i++) { current = await f.service.getProject({ projectId: f.created.id }); if (current.status !== 'running' && !current.runtime.active) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(f.calls.technical.length, 1); assert.equal(f.calls.text, 0); assert.equal(f.calls.build, 0);
  assert.equal(current.status, 'ready'); assert.equal(current.adaptationAvailable, false);
  assert.deepEqual(f.inspect(db => db.unit(f.created.id, f.saved.id)), f.saved);
});

test('missing technical configuration, ambiguous sources and unresolved side effects cannot open a new request', async t => {
  const f = await fixture(t), input = { projectId: f.created.id, omission: { files: ['scene.json'], reason: 'Missing scene.' } };
  await f.service.saveSettings({ ...f.settings, connection: { ...f.settings.connection, model: '' } });
  await assert.rejects(f.service.retryAdaptation(input));
  assert.equal(f.inspect(db => db.one('projects', f.created.id).adaptationRequest), undefined);
  await f.service.saveSettings(f.settings);
  const other = path.join(f.root, 'other'); await mkdir(other); await writeFile(path.join(other, 'scene.json'), '{"text":"Different source."}');
  f.inspect(db => db.patchProject(f.created.id, { technicalSourceRoots: [other] }));
  await assert.rejects(f.service.retryAdaptation(input), /歧义/);
  f.inspect(db => db.patchProject(f.created.id, { technicalSourceRoots: [], adaptationProgress: { blocked: true, stopReasonCode: 'SIDE_EFFECTS_UNKNOWN' } }));
  await assert.rejects(f.service.retryAdaptation(input), /阻碍/);
  assert.equal(f.inspect(db => db.one('projects', f.created.id).adaptationProgress.stopReasonCode), 'SIDE_EFFECTS_UNKNOWN');
  assert.equal(f.calls.technical.length, 0); assert.equal(f.calls.text, 0);
});

test('an exhausted omission retry keeps its request identity, spent budget and execution permission', async t => {
  const f = await fixture(t, { limits: { maxWindows: 1 } });
  await f.service.retryAdaptation({ projectId: f.created.id, omission: { files: ['scene.json'], reason: 'Missing scene.' } });
  let current;
  for (let i = 0; i < 400; i++) { current = await f.service.getProject({ projectId: f.created.id }); if (current.status === 'paused' && !current.runtime.active) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  const before = f.inspect(db => db.one('projects', f.created.id));
  await assert.rejects(f.service.retryAdaptation({ projectId: f.created.id }), error => error.code === 'ADAPTATION_BUDGET_EXHAUSTED');
  const after = f.inspect(db => db.one('projects', f.created.id));
  assert.equal(after.adaptationRequest.id, before.adaptationRequest.id);
  const { revision: oldRevision, updatedAt: oldTime, ...spent } = before.adaptationAccounting[before.adaptationRequest.id];
  const { revision: newRevision, updatedAt: newTime, ...retained } = after.adaptationAccounting[before.adaptationRequest.id];
  assert.deepEqual(retained, spent); assert.ok(newRevision >= oldRevision);
  assert.notEqual(after.workspaceExecution?.granted, true);
  assert.equal(f.calls.technical.length, 1); assert.equal(f.calls.text, 0);
});

test('a scope-change reply cannot add unsubmitted resources to omission jobs', async t => {
  const f = await fixture(t, { limits: { maxWindows: 2 }, investigate: async () => ({ status: 'needs-review', retryable: true,
    continuation: { action: 'replan', reasonCode: 'SCOPE_REQUEST' }, scopeRequests: [{ files: ['scene.json', 'notes.txt'] }] }) });
  await f.service.retryAdaptation({ projectId: f.created.id, omission: { files: ['scene.json'], reason: 'Only this resource.' } });
  let current;
  for (let i = 0; i < 500; i++) { current = await f.service.getProject({ projectId: f.created.id }); if (current.status === 'paused' && !current.runtime.active) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(f.calls.technical.length, 2);
  assert.ok(f.calls.technical.every(args => JSON.stringify(args.assignment.files) === JSON.stringify(['scene.json'])));
  assert.equal(f.calls.text, 0); assert.equal(f.calls.build, 0);
});
