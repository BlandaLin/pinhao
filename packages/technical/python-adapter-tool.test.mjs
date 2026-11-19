import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adaptationTools } from './adaptation.mjs';
import { createAdapterLab } from './adaptation/adapter-lab.mjs';
import { createDshToolBridge } from './dsh-tool-bridge.mjs';

test('explicit Python tool supplies module protocol while JavaScript rejects execution metadata', async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'pinhao-python-tool-'));
  let session;
  try {
    const writes = [];
    session = adaptationTools({ project: { id: 'tool-contract', engine: 'Godot' }, inventory: {},
      gameDir: workspaceDir, workspaceDir, assignment: { id: 'story', files: ['story.json'] },
      state: { events: [], attempts: 0, failures: {} },
      lab: { writeAdapter: async input => { writes.push(input); return { candidateId: 'module', codeHash: 'hash' }; } } });
    const { tools } = session;
    const manifest = { id: 'story-python', version: '1.0.0', engine: 'Godot', license: 'GPL-3.0-or-later', scope: { files: ['story.json'] } };
    const code = 'def detect(host,input): return True';
    const output = await tools.write_python_adapter.execute({ manifest, code, readFiles: ['roles.txt'] });
    assert.equal(output.candidateId, 'module');
    assert.deepEqual(writes[0].manifest.execution, { runtime: 'python', protocol: 'python-module-v1', wheels: [], readFiles: ['roles.txt'] });
    assert.equal(writes[0].code, code);
    assert.equal(manifest.execution, undefined);
    const rejected = await tools.write_adapter.execute({ manifest: { ...manifest, execution: { runtime: 'python' } }, code });
    assert.equal(rejected.error.code, 'ADAPTER_PROTOCOL_MISMATCH');
    assert.match(rejected.error.message, /write_python_adapter/);
    const outside = await tools.write_python_adapter.execute({ manifest: { ...manifest, scope: { files: ['other.json'] } }, code });
    assert.match(outside.error.message, /assignment.files/);
    assert.equal(writes.length, 1);
  } finally { await session?.close(); await rm(workspaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); }
});

test('Python writer preserves manifest versions across the DSH bridge and candidate storage', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-python-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }));
  const gameDir = path.join(root, 'game'), workspaceDir = path.join(root, 'work');
  await mkdir(gameDir); await mkdir(workspaceDir);
  await writeFile(path.join(gameDir, 'story.json'), '{"text":"A neutral caption."}');
  const project = { id: 'manifest-test', engine: 'Godot' };
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), workspaceFor: () => workspaceDir,
    execution: { authorize: async context => context.projectId === project.id } });
  const bridge = await createDshToolBridge({ project, lab, gameDir, workspaceDir, inventory: {},
    binding: { projectId: project.id, adaptationRequestId: 'local', jobId: 'coordinator', jobExecutionId: 'e', sessionId: 's' },
    state: { id: 'task', executionWindow: 1, events: [], failures: {}, attempts: 0 } });
  const manifest = { id: 'story-python', version: '1.0.0', engine: project.engine, license: 'MIT', scope: { files: ['story.json'] } };
  const verification = { profile: 'story-json', status: 'proposal-only' };
  const write = async (toolCallId, fields) => bridge.execute(await bridge.allocateCall({
    toolCallId, toolName: 'write_python_adapter', arguments: { manifest: { ...manifest, ...fields }, code: 'def detect(host, input): return True' },
  }));
  try {
    for (const [label, fields, version] of [
      ['unspecified version defaults to v1', {}, 1],
      ['explicit v2 without proposal', { schemaVersion: 2 }, 2],
      ['explicit v2 with proposal', { schemaVersion: 2, verification }, 2],
    ]) await t.test(label, async () => {
      const result = await write(label, fields);
      assert.ok(result.candidateId, result.error?.message);
      const saved = await lab.inspectAdapter({ candidateId: result.candidateId, projectId: project.id, workDir: workspaceDir });
      assert.equal(saved.manifest.schemaVersion, version);
      assert.deepEqual(saved.manifest.verification, fields.verification);
      assert.equal(saved.manifest.execution.protocol, 'python-module-v1');
    });
    await t.test('explicit v1 cannot carry a verification proposal', async () => {
      const rejected = await write('invalid-v1', { schemaVersion: 1, verification });
      assert.equal(rejected.candidateId, undefined);
      assert.match(rejected.error.message, /schemaVersion 2/);
    });
  } finally { await bridge.close(); }
});
