import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createService, defaultSettings } from './service.mjs';
import { createStore } from './workspace-store.mjs';

for (const scenario of ['scan-only', 'native-incomplete', 'native-complete']) test(`public coverage completion: ${scenario}`, async t => {
  const base = os.tmpdir(), root = await mkdtemp(path.join(base, 'coverage-flow-')), gameDir = path.join(root, 'game');
  await mkdir(gameDir); await writeFile(path.join(gameDir, 'scene.json'), '{"text":"Known scene."}');
  let scans = 0, model = 0, nativeResult;
  const native = scenario !== 'scan-only', probe = { engine: 'MV', root: '.', capabilities: { extract: true, nativeBuild: true } };
  const service = await createService({ dataDir: path.join(root, 'profile'), scriptTools: null, imageTools: null,
    secrets: { encrypt: value => value, decrypt: value => value },
    coverageScanner: async () => {
      const pending = ++scans <= (native ? 2 : 1), incomplete = pending || scenario !== 'native-complete';
      return { resources: [], summary: {}, triggers: pending ? ['suspected-omission'] : [], needsAdaptation: pending,
        completeness: incomplete ? 'review-required' : 'complete', issues: incomplete ? [{ kind: 'scan-incomplete', file: 'other.txt', reason: 'sample-limit' }] : [] };
    },
    adaptationProvider: async () => { model++; return { status: 'verified', nativeExtraction: nativeResult, nativeProbe: probe }; },
    provider: async ({ wire }) => ({ records: wire.payload.units.map(unit => ({ id: unit.id, translation: 'Translated scene.' })) }),
    worker: async (command, args) => {
      if (command === 'catalog') return { engines: [] };
      if (command === 'probe') return probe;
      if (command === 'assistInfo') return { supported: false, modes: [] };
      if (command === 'extract') {
        await mkdir(args.workspaceDir, { recursive: true });
        await writeFile(path.join(args.workspaceDir, 'manifest.json'), JSON.stringify({ units: { line: { controls: {} } } }));
        return nativeResult = { workspaceDir: args.workspaceDir, units: [{ id: 'line', source: 'Known scene.', tokens: [], context: { file: 'scene.json' } }] };
      }
      if (command === 'validate' || command === 'roundtrip') return { valid: true, passed: true };
      if (command === 'build' || command === 'assemble') { await mkdir(args.outputDir, { recursive: true }); await writeFile(path.join(args.outputDir, 'scene.json'), '{"text":"Translated scene."}'); return command === 'build' ? { buildDir: args.outputDir } : { outputDir: args.outputDir }; }
      throw new Error(`Unexpected fixture command ${command}`);
    } });
  t.after(async () => { await service.close(); const rel = path.relative(base, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); await rm(root, { recursive: true, force: true }); });
  const settings = defaultSettings(); settings.connection.model = 'fixture'; settings.pauseOnLocalFailure = true; settings.proofreading = false;
  await service.saveSettings(settings);
  const created = await service.createProject({ gameDir });
  assert.equal(created.total, 1);
  const initialStore = createStore(path.join(root, 'profile'));
  const requestId = initialStore.one('projects', created.id).adaptationRequest.id; initialStore.close();
  await service.grantAdaptationBudget({ projectId: created.id, grantId: 'coverage-fixture', httpAttempts: 5, windows: 1, reason: 'Isolated synthetic coverage test' });
  await service.startProject({ projectId: created.id });
  let current;
  for (let i = 0; i < 500; i++) { current = await service.getProject({ projectId: created.id }); if (['paused', 'completed'].includes(current.status) && !current.runtime.active) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(model, native ? 1 : 0);
  assert.ok(scans > 1, 'the actual adaptation service must consume the refreshed incomplete scan');
  assert.equal(current.total, 1); assert.equal(current.canContinueAvailableText, true);
  const complete = scenario === 'native-complete', store = createStore(path.join(root, 'profile'));
  try {
    const project = store.one('projects', created.id), task = store.tasks(created.id).find(item => item.kind === 'adaptation');
    assert.equal(Boolean(project.adaptationRequest), !complete);
    if (!complete) assert.equal(project.adaptationRequest.id, requestId);
    assert.equal(task.status, complete ? 'succeeded' : 'paused');
    assert.equal(store.counts(created.id).total, 1);
    assert.equal(store.units(created.id)[0].source, 'Known scene.');
  } finally { store.close(); }
  assert.equal(current.coverage.completeness, complete ? 'complete' : 'review-required');
  assert.equal(current.adaptationAvailable, !complete);
  if (!complete) assert.notEqual(current.adaptation?.status, 'verified');
});
