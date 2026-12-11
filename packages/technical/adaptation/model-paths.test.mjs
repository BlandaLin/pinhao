import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createModelPathProjection } from './model-paths.mjs';
import { createEvidenceStore } from './evidence.mjs';

for (const root of [String.raw`X:\测试 路径\private-root`, String.raw`\\fixture\share\测试 路径`, '/fixture/测试 路径']) {
  test(`model projection preserves relative evidence across encodings of ${root}`, () => {
    const slash = root.startsWith('/') ? '/' : '\\';
    const source = root + slash + 'input', work = source + slash + 'nested';
    const project = createModelPathProjection({ gameDir: source, workspaceDir: work });
    for (const spelling of [work, work.replaceAll('\\', '/'), JSON.stringify(work).slice(1, -1),
      encodeURI(work), encodeURIComponent(work), new URLSearchParams({ path: work }).toString().slice(5)]) {
      assert.equal(project(`location = ${spelling}`), 'location = <work>');
    }
    const local = { [work]: { file: source + slash + 'data' + slash + 'story.json', pointer: '/text/0' },
      url: 'https://example.org/reference/files', resource: 'res://scenes/main.gd' };
    const visible = JSON.parse(project(JSON.stringify(local)));
    assert.deepEqual(visible, { '<work>': { file: '<source>/data/story.json', pointer: '/text/0' },
      url: local.url, resource: local.resource });
    assert.ok(Object.hasOwn(local, work));
    assert.deepEqual(project(visible), visible);
  });
}

test('unmapped filesystem diagnostics hide host locations and retain their error code', () => {
  const project = createModelPathProjection();
  for (const file of [String.raw`Z:\other directory\private.txt`, '/srv/other directory/private.txt', '/external/other directory/private.txt']) {
    assert.deepEqual(project({ code: 'ENOENT', message: `ENOENT: open '${file}'` }), { code: 'ENOENT', message: "ENOENT: open '<host>'" });
  }
  assert.deepEqual(project({ path: '/external/private/output', opLog: { op: 'replace', path: '/units/0' } }),
    { path: '<host>', opLog: { op: 'replace', path: '/units/0' } });
});

test('evidence cursors address the logical view and receipts still load original content', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), '测试 路径 PINHAO_SECRET_HOST_ROOT_SENTINEL-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = createModelPathProjection({ workspaceDir: root }), store = createEvidenceStore(root);
  const content = `cwd=${root}; ready`, { evidenceId } = await store.save({ content });
  const input = { evidenceId, pointer: '/content', length: 5 };
  let visible = '', offset = 0;
  do {
    const page = await store.read({ ...input, offset }, project);
    visible += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(visible, 'cwd=<work>; ready');
  assert.equal((await store.load(evidenceId)).value.content, content);
  const encoded = text => Buffer.from(text).toString('base64');
  assert.equal(project({ encoding: 'base64', content: encoded(content) }).content, encoded(visible));
  const binary = Buffer.from([255, 255, 253, 255]).toString('base64');
  assert.equal(project({ encoding: 'base64', content: binary }).content, binary);
});
