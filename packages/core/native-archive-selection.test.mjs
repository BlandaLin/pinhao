import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createNativeTools } from './native-tools.mjs';
import { productWorker } from '../../apps/desktop/electron/host.mjs';
import { createAdapterLab } from '../technical/adaptation/adapter-lab.mjs';
import { adaptationTools } from '../technical/adaptation.mjs';
import { scanCoverage } from '../technical/coverage.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
async function fixture(t) {
  const parent = path.join(os.tmpdir(), 'pinhao-native-archive-selection');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'case-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }));
  const gameDir = path.join(root, 'game'), workDir = path.join(root, 'task'), source = path.join(root, 'source');
  for (const dir of [gameDir, workDir, path.join(source, 'data')]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(source, 'data/story.txt'), 'A complete source caption.');
  await writeFile(path.join(source, 'media.bin'), Buffer.alloc(1024 * 1024, 17));
  const bundledPython = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundledPython).then(() => bundledPython, () => process.platform === 'win32' ? 'python' : 'python3');
  const realWorker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'),
    toolkitPath: path.resolve('kits/workbench-tutorial/toolkit'), dependencyDir: path.resolve('local/dependencies'), timeoutMs: 60000 });
  const calls = [], native = createNativeTools({ worker: async (command, input, options) => {
    calls.push({ command, input }); return realWorker(command, input, options);
  } });
  return { root, source, gameDir, workDir, realWorker, native, calls };
}

test('Agent indexes, selects, reuses and safely repacks actual ZIP/XP3/RGSS carriers', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  for (const format of ['zip', 'xp3', 'rgss']) {
    const file = `game.${format === 'rgss' ? 'rgssad' : format}`, archive = path.join(f.gameDir, file);
    await f.realWorker('native_repack', { inputDir: f.source, outputFile: archive, format });
    const before = digest(await readFile(archive)), tools = f.native.trustedTools;
    const page = await tools.native_archive_index.execute({ ...f, args: [file, format, '--limit', '1'] });
    assert.equal(page.archiveMembers, 2); assert.equal(page.total, 2); assert.equal(page.nextOffset, 1);
    assert.equal(page.filesMaterialized, 0); assert.equal(page.capabilities.repack, true);
    await assert.rejects(access(path.join(f.workDir, 'native-archives')), { code: 'ENOENT' });
    const filtered = await tools.native_archive_index.execute({ ...f, args: [file, '--contains', 'STORY'] });
    assert.equal(filtered.members.length, 1); assert.equal(filtered.members[0].path, 'data/story.txt');
    const query = { ...f, args: [file, format, '--files', '["data/story.txt"]'] };
    const selected = await tools.native_unpack.execute(query), reused = await tools.native_unpack.execute(query);
    assert.equal(reused.artifactId, selected.artifactId); assert.equal(reused.reused, true);
    assert.deepEqual(selected.selectedFiles, ['data/story.txt']); assert.equal(selected.completeFilesystemView, false);
    assert.equal(selected.unselectedMembers, 1); assert.deepEqual(selected.opaqueMembers, []);
    const selectedDir = path.join(f.workDir, selected.memberRoot);
    await assert.rejects(access(path.join(selectedDir, 'media.bin')), { code: 'ENOENT' });
    const other = await tools.native_unpack.execute({ ...f, args: [file, format, '--files', '["media.bin"]'] });
    assert.notEqual(other.artifactId, selected.artifactId);
    await writeFile(path.join(selectedDir, 'data/story.txt'), 'A changed and much longer complete caption.');
    const result = await tools.native_repack.execute({ ...f, args: [selected.memberRoot, `output/${file}`, format, file] });
    assert.equal(result.files, 2); assert.equal(result.memberReadback, true);
    const checked = path.join(f.root, `checked-${format}`);
    await f.realWorker('native_unpack', { archive: path.join(f.workDir, 'output', file), outputDir: checked, format });
    assert.equal(await readFile(path.join(checked, 'data/story.txt'), 'utf8'), 'A changed and much longer complete caption.');
    assert.equal(digest(await readFile(path.join(checked, 'media.bin'))), digest(await readFile(path.join(f.source, 'media.bin'))));
    assert.equal(digest(await readFile(archive)), before);
    // Preserve the previous task output, but use another task for the next carrier's no-materialization assertion.
    f.workDir = path.join(f.root, `task-${format}`); await mkdir(f.workDir);
  }
});

test('ZIP discovery shares member and byte limits across JSON, CSV and TSV and binds bytes to the original archive', async t => {
  const f = await fixture(t);
  const pack = async (name, entries) => {
    const source = path.join(f.root, 'members-' + name), archive = path.join(f.gameDir, name);
    for (const [file, text] of entries) {
      await mkdir(path.join(source, path.dirname(file)), { recursive: true });
      await writeFile(path.join(source, file), text);
    }
    const result = await f.realWorker('native_repack', { inputDir: source, outputFile: archive, format: 'zip' });
    assert.equal(result.memberReadback, true, JSON.stringify(result.error));
    return archive;
  };
  const inspect = (file, native = f.native) => native.readZipJsonMembers({ gameDir: f.gameDir, workDir: f.workDir, container: { file, format: 'zip' } });
  const text = '{"text":"A new beginning."}', big = '"' + 'x'.repeat(256 * 1024 - 2) + '"';
  const metadata = ['package.json', 'node_modules/lib/story.json', 'package-lock.json', 'save/slot.json', '__MACOSX/cache.json',
    'docs/LICENSE.csv', 'data/config.tsv', 'movie.bin'];
  const empty = await pack('framework.dat', metadata.map(file => [file, text]));
  assert.deepEqual(await inspect('framework.dat'), { archiveHash: digest(await readFile(empty)), members: [], truncated: false });
  assert.ok(f.calls.every(call => call.input.indexOnly), 'No payloads materialized for dependencies, private data or media');
  const samples = ['samples/0.json', 'samples/1.csv', 'samples/2.tsv', 'samples/3.json'];
  const archive = await pack('story.pak', [['data/story.json', text], ['oversize.csv', big + ' '], ...samples.map(file => [file, big])]);
  const found = await inspect('story.pak');
  assert.equal(found.archiveHash, digest(await readFile(archive))); assert.equal(found.truncated, true);
  assert.deepEqual(found.members.map(row => row.file), ['data/story.json', ...samples.slice(0, 3)]);
  assert.deepEqual(found.members[0].bytes, Buffer.from(text));
  assert.deepEqual(f.calls.at(-1).input.files, found.members.map(row => row.file));
  await pack('many', Array.from({ length: 17 }, (_, i) => [`row-${i}.${['json', 'csv', 'tsv'][i % 3]}`, text]));
  const many = await inspect('many');
  assert.equal(many.members.length, 16); assert.equal(many.truncated, true);
  await writeFile(path.join(f.gameDir, 'plain.bin'), Buffer.from('plain material'));
  assert.equal(await inspect('plain.bin'), null);
  await writeFile(path.join(f.gameDir, 'broken.bin'), Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3]));
  await assert.rejects(inspect('broken.bin'));
  const changing = createNativeTools({ worker: async (command, input, options) => {
    if (!input.indexOnly) await writeFile(archive, await readFile(empty));
    return f.realWorker(command, input, options);
  } });
  await assert.rejects(inspect('story.pak', changing));
});

test('the text writer refuses a stale ZIP baseline even when the selected line is unchanged', { timeout: 60000 }, async t => {
  const f = await fixture(t), file = 'scene.dat', member = 'scene.json', source = 'Come to the tower.';
  const members = path.join(f.root, 'story'), working = path.join(f.root, 'working');
  await mkdir(members); await mkdir(working);
  const pack = async (archive, flag) => {
    await writeFile(path.join(members, member), JSON.stringify({ text: source, flag }));
    const result = await f.realWorker('native_repack', { inputDir: members, outputFile: archive, format: 'zip' });
    assert.equal(result.memberReadback, true);
  };
  const original = path.join(f.gameDir, file), copy = path.join(working, file);
  await pack(original, 1);
  await copyFile(original, copy);
  await writeFile(path.join(f.gameDir, member), JSON.stringify({ text: source }));
  const coverage = await scanCoverage({ rootDir: f.gameDir, scanCache: false,
    readZipJsonMembers: input => f.native.readZipJsonMembers({ ...input, workDir: f.workDir }) });
  const lab = await createAdapterLab({ dataDir: path.join(f.root, 'lab'), archiveResolver: f.native, trustedTools: f.native.trustedTools });
  const session = adaptationTools({ project: { id: 'stale-zip', engine: 'unknown' }, inventory: {}, lab, coverage,
    gameDir: working, readDir: f.gameDir, workspaceDir: f.workDir, state: { status: 'running', failures: {}, events: [] } });
  try {
    const tools = session.tools, { dynamicCandidates } = await tools.inspect_coverage.execute({});
    const archived = dynamicCandidates.find(item => item.container?.file === file);
    const loose = dynamicCandidates.find(item => item.file === member);
    assert.equal(archived.source, loose.source);
    const mixed = await tools.write_text_adapter.execute({ candidateIds: [archived.id, loose.id] });
    assert.match(mixed.error.message, /同一个包/);
    const select = () => tools.write_text_adapter.execute({ candidateIds: [archived.id] });
    const saved = await select();
    assert.match(saved.candidateId, /^candidate-/);
    await pack(path.join(f.root, 'changed.zip'), 2);
    await copyFile(path.join(f.root, 'changed.zip'), copy);
    assert.notEqual(digest(await readFile(copy)), archived.carrierHash);
    const validation = await tools.validate_adapter.execute({ candidateId: saved.candidateId });
    assert.equal(validation.error?.code, 'ARCHIVE_SOURCE_CHANGED');
    assert.equal(validation.validationId, undefined);
    assert.equal((await select()).error?.code, 'ARCHIVE_SOURCE_CHANGED');
    assert.equal(digest(await readFile(original)), archived.carrierHash);
  } finally { await session.close(); await session.flush(); }
});

test('overlapping ZIP discoveries share the same version and a cancelled reader leaves the other reader running', async t => {
  const f = await fixture(t), container = { file: 'story.pak', format: 'zip' };
  await writeFile(path.join(f.source, 'data/story.json'), '{"text":"Ready to go."}');
  const archive = path.join(f.gameDir, container.file);
  await f.realWorker('native_repack', { inputDir: f.source, outputFile: archive, format: 'zip' });
  const input = { gameDir: f.gameDir, workDir: f.workDir, container };
  const read = () => f.native.readZipJsonMembers(input);
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual(first, second);
  assert.notEqual(first.members[0].bytes, second.members[0].bytes);
  assert.equal(f.calls.filter(call => call.input.indexOnly).length, 1);
  assert.equal(f.calls.filter(call => call.input.outputDir).length, 1);
  assert.deepEqual(await readdir(f.workDir), []);

  const started = Promise.withResolvers(), proceed = Promise.withResolvers(), calls = [];
  const native = createNativeTools({ worker: async (command, args, options) => {
    calls.push(args);
    if (args.files) { started.resolve(options.signal); await proceed.promise; }
    return f.realWorker(command, args, options);
  } });
  const one = new AbortController(), two = new AbortController();
  const stopped = native.readZipJsonMembers({ ...input, signal: one.signal });
  const completing = native.readZipJsonMembers({ ...input, signal: two.signal });
  const workerSignal = await started.promise;
  try {
    one.abort(new DOMException('First reader left', 'AbortError'));
    await assert.rejects(stopped, { name: 'AbortError' });
    assert.equal(workerSignal.aborted, false);
  } finally { proceed.resolve(); }
  assert.deepEqual(await completing, first);
  assert.equal(calls.filter(call => call.files).length, 1);
  assert.deepEqual(await readdir(f.workDir), []);
});

test('archive directory caching is bound to current file identity and cancellation', async t => {
  const f = await fixture(t), file = path.join(f.gameDir, 'game.zip');
  await writeFile(file, 'first carrier');
  let reads = 0;
  const native = createNativeTools({ worker: async (_command, input) => {
    reads++;
    return { format: 'zip', archiveHash: digest(await readFile(input.archive)), members: [{ path: 'caption.txt', size: 10 }] };
  } });
  const query = { ...f, args: ['game.zip'] };
  const first = await native.trustedTools.native_archive_index.execute(query);
  await native.trustedTools.native_archive_index.execute(query); assert.equal(reads, 1);
  const sibling = { ...query, workDir: path.join(f.root, 'sibling') };
  await native.trustedTools.native_archive_index.execute(sibling);
  native.release({ workDir: f.workDir });
  await native.trustedTools.native_archive_index.execute(sibling); assert.equal(reads, 1);
  native.release({ workDir: sibling.workDir });
  await native.trustedTools.native_archive_index.execute(query); assert.equal(reads, 2);
  await writeFile(file, 'second larger carrier');
  const next = await native.trustedTools.native_archive_index.execute(query);
  assert.equal(reads, 3); assert.notEqual(next.archiveHash, first.archiveHash);
  const controller = new AbortController(); controller.abort(new DOMException('Stopped', 'AbortError'));
  await assert.rejects(native.trustedTools.native_archive_index.execute({ ...query, signal: controller.signal }), { name: 'AbortError' });
});

test('normal Agent run_tool reaches indexed selection with positional prefix and validated flags', { timeout: 60000 }, async t => {
  const f = await fixture(t), archive = path.join(f.gameDir, 'normal.zip');
  await f.realWorker('native_repack', { inputDir: f.source, outputFile: archive });
  const lab = await createAdapterLab({ dataDir: path.join(f.root, 'lab'), trustedTools: f.native.trustedTools });
  const session = adaptationTools({ project: { id: 'archive-agent', engine: 'Fixture' }, inventory: {}, lab,
    gameDir: f.gameDir, workspaceDir: f.workDir, state: { status: 'running', failures: {}, events: [] } });
  t.after(async () => { await session.close(); await session.flush(); });
  const indexed = await session.tools.run_tool.execute({ tool: 'native_archive_index',
    args: ['normal.zip', '--contains', '.txt', '--offset', '0', '--limit', '1000'] });
  assert.equal(indexed.error, undefined, JSON.stringify(indexed.error));
  assert.equal(indexed.total, 1); assert.equal(indexed.limit, 100);
  const selected = await session.tools.run_tool.execute({ tool: 'native_unpack',
    args: ['normal.zip', 'zip', '--files', '["data/story.txt"]'] });
  assert.equal(selected.error, undefined, JSON.stringify(selected.error));
  assert.equal(selected.members.length, 1); assert.equal(selected.completeFilesystemView, false);
  await assert.rejects(access(path.join(f.workDir, selected.memberRoot, 'media.bin')), { code: 'ENOENT' });
  const invalid = await session.tools.run_tool.execute({ tool: 'native_unpack', args: ['normal.zip', '--invented', 'value'] });
  assert.equal(invalid.error.code, 'TOOL_ARGS_REJECTED');
  assert.match(invalid.error.message, /--files/);
});

test('agent follows a renamed ZIP from discovery to the selected original even when the working copy differs', { timeout: 60000 }, async t => {
  const f = await fixture(t), alternate = path.join(f.root, 'alternate'), working = path.join(f.root, 'working'), file = 'payload.dat';
  await mkdir(alternate); await mkdir(working);
  for (const [directory, caption] of [[working, 'Wrong working copy'], [f.gameDir, 'First original'], [alternate, 'Selected original']]) {
    await writeFile(path.join(f.source, 'data/story.txt'), caption);
    await f.realWorker('native_repack', { inputDir: f.source, outputFile: path.join(directory, file), format: 'zip' });
  }
  const lab = await createAdapterLab({ dataDir: path.join(f.root, 'lab'), trustedTools: f.native.trustedTools });
  const archiveHint = { format: 'zip', evidence: 'zip-signature' };
  const source = 'A complete menu caption', locator = { file: 'menu.json', pointer: '/caption' };
  await writeFile(path.join(f.gameDir, locator.file), JSON.stringify({ caption: source }));
  const coverage = { resources: [{ file, sourceIndex: 1, archiveHint }], dynamicCandidates: [{ file: locator.file, source, locator, classification: 'display_unresolved' }] };
  const session = adaptationTools({ project: { id: 'archive-agent', engine: 'unknown' }, inventory: {}, lab, coverage,
    gameDir: working, readDir: f.gameDir, readRoots: [alternate], workspaceDir: f.workDir, state: { status: 'running', failures: {}, events: [] } });
  t.after(async () => { await session.close(); await session.flush(); });
  const tools = session.tools, run = call => tools[call.tool].execute(call.input);
  const context = await tools.inspect_context.execute({});
  const [candidate] = context.coverage.dynamicCandidates;
  assert.match(candidate.id, /^display-/);
  assert.equal((await tools.inspect_coverage.execute({})).dynamicCandidates[0].id, candidate.id);
  const call = context.archiveCandidates[0].indexCall;
  assert.deepEqual(call.input, { tool: 'native_archive_index', args: [file, 'zip'], sourceIndex: 1 });
  const listing = await run(context.archiveListCall);
  assert.equal(listing.files.find(row => row.path === file).indexCall.input.sourceIndex, 0);
  assert.deepEqual(listing.alternateArchiveIndexCalls, [call]);
  const hits = await tools.search_files.execute({ root: 'source', route: 'container', query: file, content: false, sourceIndex: 1 });
  assert.deepEqual(hits.items[0].indexCall, call);
  const index = await run(call);
  assert.equal(index.archiveHash, digest(await readFile(path.join(alternate, file))));
  assert.equal(index.filesMaterialized, 0);
  const selected = await run(index.unpackCall);
  assert.equal(selected.archiveHash, index.archiveHash);
  assert.equal(await readFile(path.join(f.workDir, selected.memberRoot, 'data/story.txt'), 'utf8'), 'Selected original');
  assert.ok((await tools.run_tool.execute({ tool: 'native_unpack', sourceIndex: 1, args: [file, 'zip'] })).error);
  assert.ok((await tools.run_tool.execute({ tool: 'native_archive_index', sourceIndex: 1, args: ['save/private.dat', 'zip'] })).error);
});

test('ASAR selection binds external member changes without requiring unrelated sidecars', { timeout: 60000 }, async t => {
  const f = await fixture(t), archive = path.join(f.gameDir, 'app.asar');
  const original = 'First caption.', changed = 'Other caption.';
  assert.equal(original.length, changed.length);
  const tree = { files: { 'caption.txt': { size: original.length, unpacked: true }, 'missing.bin': { size: 8192, unpacked: true } } };
  const raw = Buffer.from(JSON.stringify(tree)), padded = Buffer.alloc(Math.ceil(raw.length / 4) * 4); raw.copy(padded);
  const header = Buffer.alloc(16); header.writeUInt32LE(4); header.writeUInt32LE(padded.length + 8, 4);
  header.writeUInt32LE(padded.length + 4, 8); header.writeUInt32LE(raw.length, 12);
  await writeFile(archive, Buffer.concat([header, padded]));
  await mkdir(`${archive}.unpacked`); await writeFile(path.join(`${archive}.unpacked`, 'caption.txt'), original);
  const before = digest(await readFile(archive)), query = { ...f, args: ['app.asar', 'asar', '--files', '["caption.txt"]'] };
  const indexed = await f.native.trustedTools.native_archive_index.execute({ ...f, args: ['app.asar'] });
  assert.equal(indexed.capabilities.repack, false); assert.equal(indexed.archiveMembers, 2);
  const first = await f.native.trustedTools.native_unpack.execute(query);
  await writeFile(path.join(`${archive}.unpacked`, 'caption.txt'), changed);
  const second = await f.native.trustedTools.native_unpack.execute(query);
  assert.notEqual(first.artifactId, second.artifactId);
  assert.equal(await readFile(path.join(f.workDir, first.memberRoot, 'caption.txt'), 'utf8'), original);
  assert.equal(await readFile(path.join(f.workDir, second.memberRoot, 'caption.txt'), 'utf8'), changed);
  assert.equal(digest(await readFile(archive)), before);
  assert.equal(second.completeFilesystemView, false);
});

test('archive tools reject malformed selection and paging rather than silently expanding everything', () => {
  const tools = createNativeTools({ worker: () => { throw new Error('must not execute'); } }).trustedTools;
  for (const args of [[], ['../private.zip'], ['game.zip', '--files', '[]'], ['game.zip', '--files', '["../outside"]'],
    ['game.zip', '--files', '["A.txt","a.txt"]'], ['game.zip', '--files', 'no json'], ['game.zip', '--unknown', '1']]) {
    assert.equal(tools.native_unpack.validateArgs(args), false, JSON.stringify(args));
  }
  for (const args of [['game.zip', '--limit', '101'], ['game.zip', '--offset', '-1'], ['game.zip', '--offset'], ['game.zip', '--limit', '1', '--limit', '2']]) {
    assert.equal(tools.native_archive_index.validateArgs(args), false, JSON.stringify(args));
  }
  assert.equal(tools.native_unpack.validateArgs(['app.asar', 'asar', '--files', '["story.txt"]']), true);
  assert.equal(tools.native_repack.validateArgs(['members', 'output/app.asar', 'asar', 'app.asar']), false);
});

test('unchecked dialogue members and empty game JSON keep ZIP inspection open without creating adaptation work', async t => {
  const f = await fixture(t);
  for (const [name, entries] of [
    ['dialogue', [['scenario/intro.ks', 'Hello.'], ['locales/subtitles.srt', 'Hello.']]],
    ['empty', [['data/scene.json', '']]],
    ['other', [['media/intro.ogg', 'audio'], ['__main__.py', 'import sys'], ['scripts/loader.js', 'render(data)'],
      ['LICENSE.txt', 'License'], ['docs/README.en.txt', 'Instructions'], ['node_modules/lib/words.csv', 'vendor'], ['save/slot.txt', 'private']]],
  ]) {
    const source = path.join(f.root, name), packed = path.join(f.root, name + '.zip');
    for (const [file, content] of entries) {
      await mkdir(path.dirname(path.join(source, file)), { recursive: true });
      await writeFile(path.join(source, file), content);
    }
    await f.realWorker('native_repack', { inputDir: source, outputFile: packed, format: 'zip' });
    await writeFile(path.join(f.gameDir, name + '.zip'), await readFile(packed));
  }
  const coverage = await scanCoverage({ rootDir: f.gameDir, inventory: { unitCount: 1 },
    readZipJsonMembers: input => f.native.readZipJsonMembers({ ...input, workDir: f.workDir }) });
  assert.deepEqual(coverage.resources.map(row => [row.file, row.archiveInspectionTruncated]),
    [['dialogue.zip', true], ['empty.zip', true], ['other.zip', false]]);
  assert.equal(coverage.summary.archiveInspectionIncomplete, 2);
  assert.equal(coverage.summary.archivePendingFields, 0);
  assert.equal(coverage.completeness, 'review-required'); assert.equal(coverage.needsAdaptation, false);
  assert.ok(f.calls.every(call => call.input.indexOnly));
});
