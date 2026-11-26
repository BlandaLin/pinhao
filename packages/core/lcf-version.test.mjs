import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNativeTools } from './native-tools.mjs';
import { createAdapterLab } from '../technical/adaptation/adapter-lab.mjs';

test('technical LCF extraction and acceptance use the current project selection across disk cache reuse', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinhao-lcf-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { gameDir: path.join(root, 'game'), workDir: path.join(root, 'work'), projectId: 'local-project' };
  await mkdir(input.gameDir);
  const project = { engine: 'RPG Maker 2000/2003', requestedLcfEngine: '2k3' }, modes = [];
  const worker = async (command, args) => {
    if (command === 'probe') return { engine: project.engine, lcfEngineSource: 'unconfirmed' };
    if (command === 'roundtrip') return { passed: true, byteIdentical: true };
    assert.equal(command, 'extract');
    modes.push(args.lcfEngine);
    await mkdir(args.workspaceDir, { recursive: true });
    await writeFile(path.join(args.workspaceDir, 'manifest.json'), '{}');
    return { workspaceDir: args.workspaceDir, lcfEngine: args.lcfEngine, lcfEngineSource: 'explicit', units: [] };
  };
  const open = () => {
    const tools = createNativeTools({ worker, lcfProjectFor: id => {
      assert.equal(id, input.projectId);
      return project;
    } });
    return createAdapterLab({ dataDir: path.join(root, 'lab'), trustedTools: tools.trustedTools, nativeResultResolver: tools.resolveNativeResult });
  };
  let lab = await open();
  const run = tool => lab.runTool({ ...input, tool, args: [] });
  const first = await run('native_extract');
  await run('native_accept');
  assert.equal((await lab.resolveNativeResult({ ...input, resultId: first.nativeResultId })).extraction.lcfEngine, '2k3');
  lab = await open();
  assert.equal((await run('native_extract')).reused, true);
  project.requestedLcfEngine = '2k';
  await assert.rejects(run('native_accept'), { code: 'LCF_CACHE_MODE_CHANGED' });
  await assert.rejects(lab.resolveNativeResult({ ...input, resultId: first.nativeResultId }), { code: 'LCF_CACHE_MODE_CHANGED' });
  const second = await run('native_extract');
  assert.equal(second.lcfEngine, '2k');
  assert.notEqual(second.nativeResultId, first.nativeResultId);
  await run('native_accept');
  assert.equal((await lab.resolveNativeResult({ ...input, resultId: second.nativeResultId })).extraction.lcfEngine, '2k');
  assert.deepEqual(modes, ['2k3', '2k']);
});
