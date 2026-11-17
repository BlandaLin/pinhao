import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { isModelEndpoint, readCredential, readEvaluationDatabase, evaluationProvider, evaluationRoute, runTechnicalService } from './run-service.mjs';
import { compareTechnicalRuns } from './compare.mjs';
import { runtimeFrozen } from './io.mjs';
import { EVALUATION_SCHEMA, digest, canonical } from './events.mjs';
test('default assembly loads the selected source factory without starting the provider', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-eval-provider-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const marker of ['first', 'second']) {
    const sourceRoot = path.join(root, marker);
    await mkdir(path.join(sourceRoot, 'packages/technical'), { recursive: true });
    await writeFile(path.join(sourceRoot, 'packages/technical/dsh-runner.mjs'),
      `export const createDshAdaptationProvider=options=>Object.assign(()=>{throw Error('must not start')},{marker:'${marker}',options});`);
    const provider = await evaluationProvider({ sourceRoot, dshRuntimeRoot: path.join(root, 'runtime') });
    assert.equal(provider.marker, marker); assert.equal(provider.options.sourceRoot, path.join(root, 'runtime'));
  }
  const injected = () => {};
  assert.equal(await evaluationProvider({}, injected), injected);
  const normal = evaluationRoute(undefined, undefined), resumed = evaluationRoute(normal, injected);
  assert.equal(normal.focused, false); assert.equal(resumed.focused, true);
  assert.deepEqual(resumed.injectedComponents, ['adaptationProvider']);
  assert.deepEqual(evaluationRoute(resumed, undefined), resumed);
  await assert.rejects(runTechnicalService({ sourceRoot: root }, { apiKey: 'synthetic' }), /runtime/i);
  const sourceRoot = path.join(root, 'assembled'), runtime = path.join(root, 'runtime');
  for (const directory of ['packages/technical', 'apps/desktop/electron', 'adapters/python', 'kits/workbench-tutorial/toolkit', 'dependencies', 'game'])
    await mkdir(path.join(sourceRoot, directory), { recursive: true });
  await mkdir(runtime);
  for (const [file, content] of Object.entries({ 'package.json': '{}', 'package-lock.json': '{}', 'python.exe': 'synthetic',
    'game/original.txt': 'synthetic original', 'packages/core/usage.mjs': 'export const normalizeUsage=()=>({});',
    'apps/desktop/electron/host.mjs': 'export const productWorker=()=>({});',
    'packages/core/service.mjs': `export const defaultSettings=()=>({}); export const createService=async options=>{globalThis.__w10Provider=options.adaptationProvider;throw Error('assembly-only stop');};` })) {
    await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true }); await writeFile(path.join(sourceRoot, file), content);
  }
  await writeFile(path.join(runtime, 'node.exe'), 'synthetic-node');
  const payload = { 'node.exe': 'synthetic-node', 'sdk.js': '// synthetic SDK', 'cli.js': '// synthetic CLI', 'provider.js': '// synthetic provider', 'transitive.js': '// dependency',
    'node.json': JSON.stringify({ schema: 'pinhao-managed-node-1', sha256: digest('synthetic-node'), platform: process.platform, arch: process.arch }) };
  for (const [file, bytes] of Object.entries(payload)) await writeFile(path.join(runtime, file), bytes);
  await writeFile(path.join(runtime, 'pinhao-runtime-provenance.json'), JSON.stringify({ schema: 'pinhao-dsh-runtime-1', commit: '22ddee3792402c3e70ec5f86a63c3e3e895a2f60', nodeProvenance: 'node.json', files: Object.entries(payload).map(([file, bytes]) => ({ path: file, sha256: digest(bytes) })) }));
  for (const file of ['dsh-profile.patch.yml', 'dsh-tools-plugin/index.mjs', 'dsh-runtime-entry.mjs']) {
    await mkdir(path.dirname(path.join(sourceRoot, 'packages/technical', file)), { recursive: true }); await writeFile(path.join(sourceRoot, 'packages/technical', file), '// synthetic');
  }
  const runner = path.join(sourceRoot, 'packages/technical/dsh-runner.mjs');
  await writeFile(runner, `export const createDshAdaptationProvider=options=>Object.assign(()=>{throw Error('must not start')},{marker:'assembled',options});
    export const DSH_BACKEND_VERSION='22ddee3792402c3e70ec5f86a63c3e3e895a2f60',DSH_PROFILE='sdk-minimal';
    export const inspectDshRuntime=async()=>(${JSON.stringify({ mode: 'compiled', sdkEntry: path.join(runtime, 'sdk.js'), runtimeEntry: path.join(runtime, 'cli.js'), modelProviderEntry: path.join(runtime, 'provider.js'), nodeExecutable: path.join(runtime, 'node.exe'), nodeDigest: digest('synthetic-node') })});`);
  const config = { sourceRoot, dshRuntimeRoot: runtime, gameDir: path.join(sourceRoot, 'game'), outputRoot: path.join(root, 'episodes'),
    pythonPath: path.join(sourceRoot, 'python.exe'), dependencyDir: path.join(sourceRoot, 'dependencies'), limits: { maxHttp: 1, maxMinutes: 1 }, caseId: 'case', pairId: 'pair' };
  try {
    const initial = await runTechnicalService(config, { apiKey: 'synthetic' });
    assert.equal(globalThis.__w10Provider.marker, 'assembled'); assert.equal(initial.report.route.focused, false);
    const resumed = await runTechnicalService(config, { apiKey: 'synthetic', resume: initial.episodeDir, adaptationProvider: injected });
    assert.equal(globalThis.__w10Provider, injected); assert.equal(resumed.report.route.focused, true);
    const later = await runTechnicalService(config, { apiKey: 'synthetic', resume: initial.episodeDir });
    assert.deepEqual(later.report.route.injectedComponents, ['adaptationProvider']); assert.equal(later.report.route.focused, true);
    for (const file of ['sdk.js', 'transitive.js', 'node.exe']) {
      await writeFile(path.join(runtime, file), 'changed bytes');
      await assert.rejects(runTechnicalService(config, { apiKey: 'synthetic', resume: initial.episodeDir, adaptationProvider: injected }), /Frozen/);
      await writeFile(path.join(runtime, file), payload[file]);
    }
  } finally { delete globalThis.__w10Provider; }
});

test('configured provider origin and exact API path are observed, not one vendor hostname', () => {
  assert.equal(isModelEndpoint('https://provider.invalid/v1/chat/completions', { method: 'POST' }, 'https://provider.invalid/v1/'), true);
  assert.equal(isModelEndpoint('https://provider.invalid/v1/responses', { method: 'POST' }, 'https://provider.invalid/v1'), true);
  assert.equal(isModelEndpoint('https://other.invalid/v1/chat/completions', { method: 'POST' }, 'https://provider.invalid/v1'), false);
  assert.equal(isModelEndpoint('https://provider.invalid/other/chat/completions', { method: 'POST' }, 'https://provider.invalid/v1'), false);
  assert.equal(isModelEndpoint('https://provider.invalid/v1/models', { method: 'GET' }, 'https://provider.invalid/v1'), false);
});

test('missing or malformed private stdin credential fails instead of substituting fake success', async () => {
  for (const text of ['', '{}\n', 'bad json\n', '{"apiKey":" "}\n']) await assert.rejects(readCredential(Readable.from([text])));
  assert.equal(await readCredential(Readable.from(['{"apiKey":"neutral-placeholder"}\n'])), 'neutral-placeholder');
});

test('evaluation snapshot joins actual cold coverage and retains legacy hot-only databases', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-eval-cold-'));
  t.after(async () => { assert.equal(path.dirname(directory), os.tmpdir()); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  for (const cold of [false, true]) {
    const file = path.join(directory, `${cold ? 'cold' : 'legacy'}.sqlite`), database = new DatabaseSync(file);
    database.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE units(project_id TEXT,position INTEGER,body TEXT); CREATE TABLE tasks(project_id TEXT,body TEXT); CREATE TABLE builds(project_id TEXT,body TEXT)');
    const project = { id: 'project', status: 'paused', adaptationRequest: { id: 'request' }, coverage: { sourceContextHash: 'legacy', summary: { unresolvedCandidates: 9 } } };
    database.prepare('INSERT INTO projects VALUES(?,?)').run(project.id, JSON.stringify(project));
    if (cold) {
      database.exec('CREATE TABLE project_resources(id TEXT PRIMARY KEY,body TEXT)');
      database.prepare('INSERT INTO project_resources VALUES(?,?)').run(project.id, JSON.stringify({
        inventory: { unitCount: 1 }, coverage: { sourceContextHash: 'current', stale: true, summary: { unresolvedCandidates: 2 } },
      }));
      database.exec('CREATE TABLE acceptance_receipts(id TEXT PRIMARY KEY,project_id TEXT,body TEXT)');
      database.prepare('INSERT INTO acceptance_receipts VALUES(?,?,?)').run('receipt', project.id, JSON.stringify({ id: 'receipt', status: 'pending' }));
    }
    database.prepare('INSERT INTO units VALUES(?,?,?)').run(project.id, 0, JSON.stringify({ id: 'unit', source: 'Neutral text' }));
    database.close();
    const before = await readFile(file), result = readEvaluationDatabase(file, project.id);
    assert.equal(result.project.coverage.sourceContextHash, cold ? 'current' : 'legacy');
    assert.equal(result.project.coverage.summary.unresolvedCandidates, cold ? 2 : 9);
    assert.equal(result.project.adaptationRequest.id, 'request');
    assert.equal(result.units.length, 1); assert.deepEqual(result.tasks, []); assert.deepEqual(result.builds, []);
    assert.deepEqual(result.acceptanceReceipts, cold ? [{ id: 'receipt', status: 'pending' }] : null);
    assert.deepEqual(await readFile(file), before, 'read-only evaluation never rewrites either source table');
  }
});

test('comparison keeps negative outcomes and labels earlier stop as no delivery gain', () => {
  const entries = Object.fromEntries(['sdkEntry', 'runtimeEntry', 'modelProviderEntry', 'nodeExecutable', 'nodeProvenance', 'provenance'].map(key => [key, `${key}.bin`]));
  const files = Object.fromEntries(Object.values(entries).map(file => [file, digest(`synthetic:${file}`)]));
  const runtime = { 'dsh/status': 'complete', 'dsh/commit': '22ddee3792402c3e70ec5f86a63c3e3e895a2f60', 'dsh/profile': 'sdk-minimal',
    'dsh/node': files[entries.nodeExecutable], 'dsh/inventoryDigest': digest(canonical(files)),
    ...Object.fromEntries(Object.entries(entries).map(([key, file]) => [`dsh/${key}`, file])), ...Object.fromEntries(Object.entries(files).map(([file, hash]) => [`dsh/files/${file}`, hash])),
    ...Object.fromEntries(['dsh-profile.patch.yml', 'dsh-tools-plugin/index.mjs', 'dsh-runtime-entry.mjs'].map(file => [`source/packages/technical/${file}`, digest(`synthetic:${file}`)])) };
  const config = { baseUrl: 'https://provider.invalid/v1', model: 'model', reasoning: 'auto', concurrency: 3, mode: 'adaptation', limits: { maxHttp: 4, maxMinutes: 1 } };
  const base = { schema: EVALUATION_SCHEMA, pairId: 'pair', caseId: 'case', evidenceTier: 'autonomy', answerIsolation: 'unisolated-development', configuration: config,
    route: { service: 'createService', worker: 'productWorker', defaultDisplayVerifier: true, injectedComponents: [], preseededRecipes: false, focused: false },
    freeze: { sourceBefore: { 'source/package-lock.json': 'same', 'source/code': 'old' }, sourceAfter: { 'source/package-lock.json': 'same', 'source/code': 'old' }, originalBefore: { game: 'same' }, originalAfter: { game: 'same' } },
    artifacts: {}, attempts: [{ id: 'one', fetchStartedAt: 'now', settledAt: 'later', usage: { cost: 0.1 } }] };
  const before = { ...base, episodeDir: 'before' }, after = structuredClone({ ...base, episodeDir: 'after', attempts: [] });
  for (const run of [before, after]) for (const side of ['sourceBefore', 'sourceAfter']) Object.assign(run.freeze[side], runtime);
  after.freeze.sourceBefore['source/code'] = 'new'; after.freeze.sourceAfter['source/code'] = 'new';
  const result = compareTechnicalRuns(before, after);
  assert.equal(result.comparable, true);
  assert.equal(result.before.autonomyStatus, 'not-achieved'); assert.equal(result.after.autonomyStatus, 'not-achieved');
  assert.equal(result.conclusion, 'lower-spend-or-earlier-stop-without-proven-delivery-gain');
  for (const key of ['dsh/files/transitive.js', 'dsh/files/entry.js', 'dsh/node', 'source/packages/technical/dsh-profile.patch.yml', 'source/packages/technical/dsh-tools-plugin/index.mjs']) {
    const changed = structuredClone(after);
    changed.freeze.sourceBefore[key] = changed.freeze.sourceAfter[key] = digest('changed');
    for (const side of ['sourceBefore', 'sourceAfter']) changed.freeze[side]['dsh/inventoryDigest'] = digest(canonical(Object.fromEntries(Object.entries(changed.freeze[side]).filter(([name]) => name.startsWith('dsh/files/')).map(([name, hash]) => [name.slice(10), hash]))));
    if (key !== 'dsh/node') assert.ok(runtimeFrozen(before.freeze.sourceBefore) && runtimeFrozen(changed.freeze.sourceBefore), key);
    assert.ok(compareTechnicalRuns(before, changed).reasons.includes('runtime-or-lockfile-mismatch'), key);
  }
  after.configuration.model = 'another-model';
  assert.equal(compareTechnicalRuns(before, after).comparable, false);
});
