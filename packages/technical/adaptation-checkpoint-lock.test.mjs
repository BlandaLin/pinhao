import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdtemp, mkdir, readFile, readdir, writeFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAdaptationStateWriter, runAdaptation, readAdaptationState } from './adaptation.mjs';
import { createAcceptanceLedger, readAcceptedBatch } from '../core/accepted-batches.mjs';
import { createStore } from '../core/store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-checkpoint-lock-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }));
  const gameDir = path.join(root, 'game'); await mkdir(gameDir); await writeFile(path.join(gameDir, 'story.json'), '{"text":"A complete scene."}');
  const extraction = { workspaceDir: path.join(root, 'extraction'), units: [{ id: 'line-1', source: 'A complete scene.', kind: 'message',
    context: { file: 'story.json' }, locator: { file: 'story.json', pointer: '/text' } }], binding: { recipeId: 'recipe-1' } };
  let submitted = 0;
  const lab = { tryRecipes: async () => null, listRecipes: async () => [], listTools: async () => [],
    writeAdapter: async () => ({ candidateId: 'candidate-1', codeHash: 'code-1' }),
    validateAdapter: async () => ({ validationId: 'proof-1', passed: true, checks: { roundtrip: true, sample: true } }),
    submitRecipe: async () => { submitted++; return { recipeId: 'recipe-1' }; }, extractRecipe: async () => extraction };
  return { root, statePath: path.join(root, 'progress.jsonl'), get submitted() { return submitted; },
    input: { lab, project: { id: 'lock-1', name: 'Checkpoint lock', engine: 'Godot' }, gameDir, workspaceDir: path.join(root, 'work'), inventory: { unitCount: 0 } } };
}

async function readLock(file, holdMs) {
  const encoded = Buffer.from(file, 'utf8').toString('base64');
  const wait = holdMs === undefined ? '$null=[Console]::In.ReadLine()' : `Start-Sleep -Milliseconds ${holdMs}`;
  const command = `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'));$f=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);try{[Console]::Out.WriteLine('lock-ready');[Console]::Out.Flush();${wait}}finally{$f.Dispose()}`;
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Lock helper exited ${code}`))); });
  let output = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Windows lock helper did not become ready')), 10000);
    child.stdout.on('data', bytes => { output += bytes; if (output.includes('lock-ready')) { clearTimeout(timeout); resolve(); } });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { if (!output.includes('lock-ready')) { clearTimeout(timeout); reject(new Error('Windows lock helper exited before ready')); } });
  });
  return { closed, release: () => child.stdin.end('release\n') };
}

async function prepared(tools) {
  const candidate = await tools.write_adapter.execute({ manifest: { id: 'lock-adapter' }, code: '({})' });
  const validation = await tools.validate_adapter.execute({ candidateId: candidate.candidateId });
  assert.equal(validation.passed, true);
  return { candidateId: candidate.candidateId, validationId: validation.validationId, metadata: {} };
}

test('real Windows short non-Delete read lock retries the same checkpoint save, not the model', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t); let generated = 0, lock;
  const result = await runAdaptation({ ...f.input, statePath: f.statePath, generate: async ({ tools }) => {
    generated++; const candidate = await prepared(tools);
    ({ closed: lock } = await readLock(f.statePath, 350));
    await assert.rejects(rename(f.statePath, `${f.statePath}.lock-check`), error => ['EPERM', 'EACCES', 'EBUSY'].includes(error.code));
    assert.equal((await tools.submit_recipe.execute(candidate)).taskComplete, true);
  } });
  await lock;
  assert.equal(result.status, 'verified'); assert.equal(generated, 1); assert.equal(f.submitted, 1);
  const state = await readAdaptationState(f.statePath);
  assert.equal(state.candidateId, 'candidate-1'); assert.equal(state.validationId, 'proof-1'); assert.equal(state.status, 'verified');
});

test('a persistent Windows rename lock allows one verified submission and publication while retaining the last checkpoint', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t); let generated = 0, lock;
  const projectId = f.input.project.id, store = createStore(path.join(f.root, 'db'));
  const ledger = createAcceptanceLedger({ projectId, adaptationRequestId: 'local',
    store: { ...store, transaction: (_id, action) => store.transaction(action) } });
  try {
    const result = await runAdaptation({ ...f.input, statePath: f.statePath, onAcceptedBatch: async record => {
      const extraction = await readAcceptedBatch({ directory: path.dirname(record.receiptFile), record });
      ledger.enqueue(record);
      return ledger.commit(record.id, () => {
        extraction.units.forEach((unit, index) => store.putUnit(projectId, unit, index));
        return { addedUnits: extraction.units.length };
      });
    }, generate: async ({ tools }) => {
      generated++; const candidate = await prepared(tools);
      lock = await readLock(f.statePath);
      assert.equal((await tools.submit_recipe.execute(candidate)).taskComplete, true);
    } });
    assert.equal(result.status, 'verified'); assert.equal(generated, 1); assert.equal(f.submitted, 1);
    assert.deepEqual(ledger.summary(), { accepted: 1, integrated: 1, pendingIntegration: 0, stale: 0 });
    assert.deepEqual(store.units(projectId).map(unit => unit.id), ['line-1']);
    const state = await readAdaptationState(f.statePath);
    assert.equal(state.candidateId, 'candidate-1'); assert.equal(state.validationId, 'proof-1'); assert.equal(state.validation.passed, true);
    assert.equal(state.status, 'verified');
    assert.deepEqual(state.acceptedBatches.map(batch => batch.recipeId), ['recipe-1']);
    const reopened = await runAdaptation({ ...f.input, statePath: f.statePath,
      lab: { ...f.input.lab, listRecipes: async () => [{ recipeId: 'recipe-1' }] },
      verifyCoverage: async ({ units }) => ({ needsAdaptation: !units.some(unit => unit.id === 'line-1') }),
      generate: async () => assert.fail('the reopened accepted batch must not call the model') });
    assert.equal(reopened.status, 'verified'); assert.equal(reopened.reused, true);
    assert.equal(f.submitted, 1);
    const latest = await readAdaptationState(f.statePath);
    lock.release(); await lock.closed; lock = undefined;
    assert.deepEqual(await readAdaptationState(f.statePath), latest);
  } finally { store.close(); lock?.release(); await lock?.closed; }
});

function interceptRename(t, intercept) {
  const original = fs.rename;
  const mocked = t.mock.method(fs, 'rename', (from, to) => {
    const code = intercept(from, to);
    if (code) throw Object.assign(new Error(code), { code, syscall: 'rename' });
    return original(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
}

const snapshot = revision => ({ format: 'pinhao-adaptation-task-1', revision });

test('EBUSY, EPERM and EACCES during rotation recover on the same save before queued readers or writers run', async t => {
  const { statePath } = await fixture(t), write = createAdaptationStateWriter(statePath);
  await write(snapshot(1));
  const errors = ['EBUSY', 'EPERM', 'EACCES'];
  interceptRename(t, from => from === statePath && errors.shift());
  const [, intermediate] = await Promise.all([
    write(snapshot(2)), readAdaptationState(statePath), createAdaptationStateWriter(statePath)(snapshot(3)),
  ]);
  assert.equal(errors.length, 0);
  assert.deepEqual(intermediate, snapshot(2));
  assert.deepEqual(JSON.parse(await readFile(`${statePath}.previous`, 'utf8')), snapshot(2));
  assert.deepEqual(await readAdaptationState(statePath), snapshot(3));
});

test('a persistently busy checkpoint installation commits each new snapshot and promotes the latest after recovery', async t => {
  const { root, statePath } = await fixture(t), write = createAdaptationStateWriter(statePath);
  await write(snapshot(1));
  let held = true, failures = 0;
  interceptRename(t, (from, to) => {
    if (held && from === `${statePath}.pending` && to === statePath) { failures++; return 'EBUSY'; }
  });
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  await write(snapshot(2));
  assert.equal(failures, 6);
  assert.deepEqual(await readAdaptationState(statePath), snapshot(2));
  assert.deepEqual(JSON.parse(await readFile(`${statePath}.previous`, 'utf8')), snapshot(1));
  assert.equal((await readdir(root)).includes('progress.jsonl.pending'), false);
  await write(snapshot(3));
  assert.equal(failures, 7);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[1].code, 'ADAPTATION_CHECKPOINT_DEFERRED');
  held = false;
  assert.deepEqual(await readAdaptationState(statePath), snapshot(3));
  await createAdaptationStateWriter(statePath)(snapshot(4));
  assert.deepEqual(await readAdaptationState(statePath), snapshot(4));
  assert.deepEqual(JSON.parse(await readFile(`${statePath}.previous`, 'utf8')), snapshot(3));
  assert.equal((await readdir(root)).includes('progress.jsonl.recovery'), false);
});

test('checkpoint preparation errors remain visible and do not poison the next save', async t => {
  const { statePath } = await fixture(t), write = createAdaptationStateWriter(statePath);
  for (const operation of ['open', 'writeFile']) {
    const original = fs[operation];
    const mocked = t.mock.method(fs, operation, (file, ...args) => {
      if (file === (operation === 'open' ? statePath : `${statePath}.pending`)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return original(file, ...args);
    });
    syncBuiltinESMExports();
    try { await assert.rejects(write(snapshot(1)), { code: 'EACCES' }); }
    finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  }
  await write(snapshot(2));
  assert.deepEqual(await readAdaptationState(statePath), snapshot(2));
});

test('a non-lock rotation failure and unavailable recovery slot preserve the last complete save', async t => {
  const { statePath } = await fixture(t), write = createAdaptationStateWriter(statePath);
  await write(snapshot(1));
  interceptRename(t, from => from === `${statePath}.pending` && 'EIO');
  const warning = t.mock.method(process, 'emitWarning', () => {});
  await write(snapshot(2));
  assert.deepEqual(await readAdaptationState(statePath), snapshot(1));
  assert.match(warning.mock.calls[0].arguments[0], /备用检查点也无法更新/);
});

test('interruption while reopening a corrupt recovery slot preserves the valid current checkpoint', async t => {
  const { statePath } = await fixture(t);
  await writeFile(statePath, JSON.stringify(snapshot(1)));
  await writeFile(`${statePath}.recovery`, '{"broken":');
  const write = createAdaptationStateWriter(statePath);
  const interrupted = t.mock.method(fs, 'writeFile', () => { throw Object.assign(new Error('interrupted'), { code: 'EIO' }); });
  syncBuiltinESMExports();
  try { await assert.rejects(write(snapshot(2)), { code: 'EIO' }); }
  finally { interrupted.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readAdaptationState(statePath), snapshot(1));
  await write(snapshot(2));
  assert.deepEqual(await readAdaptationState(statePath), snapshot(2));
  assert.deepEqual(JSON.parse(await readFile(`${statePath}.previous`, 'utf8')), snapshot(1));
});
