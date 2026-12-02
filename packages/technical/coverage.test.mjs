import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { scanCoverage, resolveNativeLocations } from './coverage.mjs';
import { planAdaptationJobs, scopeAdaptationCoverage } from './adaptation-pool.mjs';
import { displayCandidateIdentity } from './coverage-decisions.mjs';
import { readSourceSlice } from './adaptation/paths.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const quoted = (file, text, literal, source, last = false) => {
  const start = last ? text.lastIndexOf(literal) : text.indexOf(literal);
  assert.notEqual(start, -1);
  return { file, source, classification: 'display_unresolved', target: {
    start: Array.from(text.slice(0, start)).length, end: Array.from(text.slice(0, start + literal.length)).length, render: 'quoted',
  } };
};

async function fixture(t) {
  const base = os.tmpdir(), root = await mkdtemp(path.join(base, 'pinhao-coverage-'));
  t.after(async () => {
    const relative = path.relative(base, root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await writeFile(path.join(root, 'known.json'), '{"text":"Known scene."}');
  return { root, known: { id: 'known', source: 'Known scene.', context: { file: 'known.json' }, locator: { file: 'known.json', pointer: '/text' } } };
}

test('whole-file review blocks only children in its own origin, or legacy children with no origin', async t => {
  const { root } = await fixture(t), first = path.join(root, 'first'), second = path.join(root, 'second');
  const file = 'side.txt';
  for (const dir of [first, second]) {
    await mkdir(dir);
    await writeFile(path.join(dir, file), 'DESCRIPTION en "Material parameter documentation."');
  }
  const scan = async inventory => (await scanCoverage({ rootDir: first, sourceRoots: [second], inventory })).resources
    .filter(resource => resource.file === file).map(resource => [resource.sourceIndex, resource.unresolvedCandidates, resource.nonDisplayAllowed]);
  const child = { file, kind: 'native_record_roundtrip_failed' };
  assert.deepEqual(await scan({ reviewItems: [{ ...child, sourceIndex: 1 }] }), [[0, 0, true], [1, 0, false]]);
  assert.deepEqual(await scan({ reviewItems: [child] }), [[0, 0, false], [1, 0, false]]);
  assert.deepEqual(await scan({ dynamicCandidates: [{ file, sourceIndex: 1, source: 'Material parameter documentation.' }] }),
    [[0, 0, true], [1, 1, false]]);
});

test('Godot Canvas hands the technical task exact expression bytes in the recovered script', async t => {
  const { root } = await fixture(t);
  const work = path.join(root, 'work'), original = path.join(root, 'original'), recovered = path.join(root, 'recovered');
  for (const directory of [path.join(work, 'technical'), original, recovered]) await mkdir(directory, { recursive: true });
  const file = 'board.gd', source = 'caption_for(page)', gd = '# 船🛶\nfunc _draw():\n\tdraw_string(font, Vector2(1, 2), ' + source + ')\n';
  const raw = Buffer.from('\uFEFF' + gd);
  for (const dir of [original, recovered]) await writeFile(path.join(dir, file), raw);
  const manifest = JSON.stringify({ schema: 'rpgmaker-ai-work-v1', files: { [file]: { sha256: hash(raw) } }, units: {} });
  const nativeManifestPath = path.join(work, 'manifest.json');
  await writeFile(nativeManifestPath, manifest);
  await writeFile(path.join(work, 'technical', 'manifest.sha256'), hash(manifest));
  await writeFile(path.join(work, 'technical', 'product-source.json'), JSON.stringify({
    schema: 'pinhao-native-source-v1', engine: 'Godot', nativeSource: recovered,
  }));
  const point = word => [...gd.slice(0, gd.indexOf(word))].length;
  const target = { start: point(source), end: point(source) + source.length, render: 'expression' };
  const site = { file, line: 3, call: 'draw_string', start: point('draw_string'), end: [...gd.trimEnd()].length };
  const item = { file, source, sourceHash: hash(raw), target, kind: 'godot_canvas_display_expression',
    classification: 'adapter_required', context: { line: 3, displaySite: site } };
  const scan = candidate => scanCoverage({ rootDir: original, sourceRoots: [recovered], inventory: {
    nativeManifestPath, unitCount: 1, dynamicCandidates: [candidate],
  } });
  const report = await scan(item);
  assert.equal(report.summary.unresolvedExpressions, 1);
  assert.equal(report.summary.unresolvedCandidates, 0);
  const [expression] = report.classifiedCandidates;
  assert.equal(expression.sourceIndex, 1);
  assert.equal(expression.kind, 'script_display_expression_candidate');
  assert.equal(raw.subarray(expression.byteStart, expression.byteEnd).toString(), source);
  assert.equal(report.displaySites[0].id, expression.id);
  assert.deepEqual(planAdaptationJobs(report, { partition: true }).map(job => job.files), [[file]]);
  assert.equal((await scan({ ...item, target: { ...target, start: target.start + 1 } })).summary.unresolvedExpressions, 0);
  await writeFile(path.join(recovered, file), Buffer.from('\uFEFF' + gd.replace('caption_for', 'message_for')));
  const stale = await scan(item);
  assert.equal(stale.summary.unresolvedExpressions, 0);
  assert.equal(stale.extractionIssues[0].file, file);
  assert.equal(stale.needsAdaptation, true);
});

test('Godot CSV display proof binds only the exact live scene, script, table column and submitted cells', async t => {
  const { root } = await fixture(t), game = path.join(root, 'game'), copy = path.join(root, 'copy');
  const table = 'chapters/route.csv', script = 'ferry.gd', scene = 'Ferry.tscn';
  const gd = '$Caption.text = fields[1]\n$Other.text = fields[1]\n', tscn = '[gd_scene format=3]\n';
  const text = 'id|caption|flag\r\n🛶|"Come, ""quickly""!"|yes\r\nnext|Welcome aboard.|yes\r\n';
  const sites = [{ table, scene, line: 1, expression: 'fields[1]', delimiter: '|', column: 1, unitIds: ['day', 'night'] }];
  const manifest = { schema: 'rpgmaker-ai-work-v1', files: { [script]: { sha256: hash(gd), godotCsvDisplaySites: sites }, [scene]: { sha256: hash(tscn) },
    [table]: { sha256: hash('\uFEFF' + text) } }, units: {} };
  const units = [];
  for (const [id, literal, value] of [['day', '"Come, ""quickly""!"', 'Come, "quickly"!'], ['night', 'Welcome aboard.', 'Welcome aboard.']]) {
    const start = [...text.slice(0, text.indexOf(literal))].length, end = start + [...literal].length;
    manifest.units[id] = { file: table, kind: 'dialogue', source: value, targets: [{ start, end, render: 'csv' }] };
    units.push({ legacyId: id, source: value, context: { file: table, row: units.length + 2, column: 2 } });
  }
  const work = path.join(root, 'work'), nativeManifestPath = path.join(work, 'manifest.json');
  await mkdir(path.join(work, 'technical'), { recursive: true });
  const seal = path.join(work, 'technical', 'manifest.sha256');
  async function saveManifest() {
    const raw = JSON.stringify(manifest); await writeFile(nativeManifestPath, raw); await writeFile(seal, hash(raw));
  }
  await saveManifest();
  for (const dir of [game, copy]) {
    await mkdir(path.join(dir, 'chapters'), { recursive: true });
    await writeFile(path.join(dir, script), gd); await writeFile(path.join(dir, scene), tscn);
  }
  await writeFile(path.join(game, table), '\uFEFF' + text);
  await writeFile(path.join(copy, table), 'unused copy');
  const scan = (submitted = units) => scanCoverage({ rootDir: game, sourceRoots: [copy], units: submitted,
    inventory: { nativeManifestPath, units } });
  const report = await scan(), bound = report.displaySites.filter(site => site.status === 'bound-reference');
  assert.deepEqual(bound.map(site => [site.sourceIndex, site.line, site.binding.file, site.binding.unitIds]), [[0, 1, table, ['day', 'night']]]);
  assert.equal(report.summary.unresolvedExpressions, 3);
  assert.equal((await scan(units.slice(0, 1))).summary.resolvedExpressions, 0); // The inventory alone cannot submit the other row.
  for (const alter of [{ source: 'Different source' }, { context: { ...units[1].context, file: 'drafts/route.csv' } },
    { context: { ...units[1].context, column: 1 } }]) {
    assert.equal((await scan([units[0], { ...units[1], ...alter }])).summary.resolvedExpressions, 0);
  }
  for (const [file, before] of [[script, gd], [scene, tscn], [table, '\uFEFF' + text]]) {
    await writeFile(path.join(game, file), before + '\n');
    assert.equal((await scan()).summary.resolvedExpressions, 0);
    await writeFile(path.join(game, file), before);
  }
  const target = manifest.units.day.targets[0]; target.start++;
  await saveManifest();
  assert.equal((await scan()).summary.resolvedExpressions, 0);
  target.start--; sites[0].expression = 'fields[0]'; await saveManifest();
  assert.equal((await scan()).summary.resolvedExpressions, 0);
  sites[0].expression = 'fields[1]'; await saveManifest();
  await writeFile(seal, '0'.repeat(64));
  assert.equal((await scan()).summary.resolvedExpressions, 0);
});

test('cached ZIP fields are owned only by matching carrier, baseline, member, pointer and source', async t => {
  const { root, known } = await fixture(t), carrier = 'content.dat', member = 'scenes/intro.json';
  const file = path.join(root, carrier), source = 'Welcome to the old inn.';
  const header = Buffer.from([0x50, 0x4b, 3, 4, 7]);
  await writeFile(file, header);
  let reads = 0;
  const scan = units => scanCoverage({ rootDir: root, units: [known, ...units], scanCacheFile: path.join(root, '.index', 'index.json'),
    readZipJsonMembers: async () => {
      reads++;
      return { archiveHash: hash(await fs.promises.readFile(file)), truncated: false,
        members: [{ file: member, bytes: Buffer.from(JSON.stringify({ caption: source, text: source, id: 'keep' })) }] };
    } });
  const bound = (pointer, context = {}) => ({ source, locator: { file: member, pointer }, context: { carrier, carrierHash: hash(header), ...context } });
  const result = await scan([]);
  assert.equal(result.summary.archivePendingFields, 2);
  assert.equal(result.summary.unresolvedCandidates, 2);
  assert.deepEqual(result.dynamicCandidates.map(row => [row.file, row.container, row.carrierHash, row.sourceIndex,
    row.locator.file, row.locator.pointer, row.source, row.classification]), ['/caption', '/text'].map(pointer =>
    [carrier, { file: carrier, format: 'zip' }, hash(header), 0, member, pointer, source, 'display_unresolved']));
  assert.deepEqual((await scan([])).dynamicCandidates, result.dynamicCandidates);
  assert.equal(scopeAdaptationCoverage(result, [carrier]).summary.unresolvedCandidates, 2);
  assert.deepEqual(result.resources.find(row => row.file === carrier).archiveMembers, [member]);
  assert.deepEqual(planAdaptationJobs(result, { partition: true }).map(job => job.files), [[carrier]]);
  const partial = await scan([bound('/caption'), bound('/text', { carrier: 'another.zip' }), bound('/text', { carrierHash: hash('older') }),
    { ...bound('/text'), source: 'Wrong caption' }, { ...bound('/text'), locator: { file: 'other.json', pointer: '/text' } }]);
  assert.equal(partial.summary.archivePendingFields, 1);
  assert.deepEqual(partial.dynamicCandidates.map(item => item.locator.pointer), ['/text']);
  const accepted = await scan([bound('/caption'), bound('/text')]);
  assert.equal(accepted.summary.archivePendingFields, 0);
  assert.deepEqual(accepted.dynamicCandidates, []);
  assert.equal(reads, 1);
  await mkdir(path.join(root, 'scenes'));
  await writeFile(path.join(root, member), JSON.stringify({ text: source }));
  const loose = await scan([bound('/caption'), bound('/text')]);
  assert.equal(loose.resources.find(row => row.file === member).hasExtractedText, false);
  assert.ok(loose.dynamicCandidates.some(candidate => candidate.file === member && candidate.locator.pointer === '/text'));
  await writeFile(file, Buffer.concat([header, Buffer.from([8])]));
  const updated = await scan([bound('/caption'), bound('/text')]);
  assert.equal(updated.summary.archivePendingFields, 2);
  const updatedIds = updated.dynamicCandidates.filter(item => item.container).map(displayCandidateIdentity);
  assert.ok(updatedIds.every(id => !result.dynamicCandidates.some(item => item.id === id)));
  assert.equal(reads, 2);
});

test('identical ZIP members in two carriers and a loose file receive separate writer targets', async t => {
  const { root, known } = await fixture(t);
  const carriers = ['one.zip', 'two.zip'], member = 'scene.json', source = 'Still hidden in the tower.';
  const document = JSON.stringify({ text: source, id: 'do-not-translate' }), bytes = Buffer.from(document);
  const sameArchive = Buffer.from([0x50, 0x4b, 3, 4, 9]);
  for (const file of carriers) await writeFile(path.join(root, file), sameArchive);
  await writeFile(path.join(root, member), bytes);
  const scan = extra => scanCoverage({ rootDir: root, units: [known, ...extra], scanCache: false,
    readZipJsonMembers: async () => ({ archiveHash: hash(sameArchive), truncated: false, members: [{ file: member, bytes }] }) });
  const result = await scan([]);
  assert.equal(result.summary.unresolvedCandidates, 3);
  assert.equal(new Set(result.dynamicCandidates.map(displayCandidateIdentity)).size, 3);
  for (const file of [...carriers, member]) {
    const scoped = scopeAdaptationCoverage(result, [file]);
    assert.equal(scoped.summary.unresolvedCandidates, 1);
    assert.deepEqual(scoped.dynamicCandidates.map(candidate => candidate.file), [file]);
  }
  const partial = await scan([{ source, locator: { file: member, pointer: '/text' },
    context: { carrier: carriers[0], carrierHash: hash(sameArchive) } }]);
  assert.deepEqual(partial.dynamicCandidates.map(item => item.file).sort(), [member, carriers[1]].sort());
});

test('cached ZIP table cells keep their identity across carriers with identical bytes', async t => {
  const { root, known } = await fixture(t);
  const carriers = ['part-one.dat', 'part-two.pak'], member = 'chapters/lines.csv';
  const archive = Buffer.from([0x50, 0x4b, 3, 4, 9]), carrierHash = hash(archive);
  const bytes = Buffer.from('\uFEFFid,text\r\nintro,"Wait, traveler!"\r\n');
  for (const file of carriers) await writeFile(path.join(root, file), archive);
  let reads = 0;
  const scan = extra => scanCoverage({ rootDir: root, units: [known, ...extra], scanCacheFile: path.join(root, '.index', 'cache.json'),
    readZipJsonMembers: async () => {
      reads++;
      return { archiveHash: carrierHash, truncated: false, members: [{ file: member, bytes },
        { file: 'chapters/broken.csv', bytes: Buffer.concat([bytes, Buffer.from([0xff])]) }] };
    } });
  const report = await scan([]);
  const cells = report.dynamicCandidates;
  assert.equal(cells.length, 2);
  assert.equal(new Set(cells.map(cell => cell.id)).size, 2);
  assert.deepEqual(cells.map(cell => cell.container.file).sort(), carriers);
  for (const cell of cells) {
    assert.equal(cell.locator.file, member);
    assert.equal(cell.locator.format, 'table-cell');
    assert.equal(cell.carrierHash, carrierHash);
    assert.equal(bytes.subarray(cell.locator.byteStart, cell.locator.byteEnd).toString(), '"Wait, traveler!"');
    assert.notEqual(displayCandidateIdentity({ ...cell, carrierHash: hash('new-version') }), cell.id);
  }
  const [first] = cells;
  const unit = { source: first.source, locator: first.locator, context: { carrier: first.file, carrierHash } };
  const partial = await scan([unit, { ...unit, context: { carrier: cells[1].file, carrierHash: hash('previous-version') } }]);
  assert.deepEqual(partial.dynamicCandidates.map(cell => cell.id), [cells[1].id]);
  assert.equal(partial.summary.archiveInspectionIncomplete, 2);
  assert.equal(reads, 2, 'Ownership is recomputed from cached facts without reopening either ZIP');
});

test('unreadable and partly inspected ZIPs keep coverage pending without inventing dialogue', async t => {
  const { root, known } = await fixture(t);
  for (const name of ['partial.zip', 'bad.dat']) await writeFile(path.join(root, name), Buffer.from([0x50, 0x4b, 3, 4]));
  const result = await scanCoverage({ rootDir: root, units: [known], scanCache: false, readZipJsonMembers: async ({ container }) => {
    if (container.file === 'bad.dat') throw new Error('Unreadable central directory');
    return { archiveHash: hash('partial'), members: [{ file: 'scene.json', bytes: Buffer.from('{"linePayload":"Follow the distant lighthouse."}') }], truncated: false };
  } });
  assert.equal(result.summary.archivePendingFields, 0);
  assert.equal(result.needsAdaptation, false);
  assert.equal(result.summary.archiveInspectionIncomplete, 2);
  assert.equal(result.completeness, 'review-required');
});

test('resource routes never settle mixed native failures, unknown prose or image review work', async t => {
  const { root, known } = await fixture(t);
  await writeFile(path.join(root, 'title.png'), Buffer.from([137, 80, 78, 71, 0]));
  await writeFile(path.join(root, 'game.pck'), Buffer.from([0, 1, 2]));
  await writeFile(path.join(root, 'menu.gdc'), Buffer.from([0, 1, 2]));
  await writeFile(path.join(root, 'ambiguous.dat'), 'show_message("An untranslated line.")');
  await writeFile(path.join(root, 'font.fnt'), 'info face="Neutral" size=16');
  const input = { rootDir: root, units: [known], scanCache: false };
  const report = await scanCoverage(input);
  const byFile = new Map(report.resources.map(item => [item.file, item]));
  assert.equal(byFile.get('menu.gdc').route, 'container');
  assert.equal(byFile.get('menu.gdc').kind, 'unclassified');
  assert.equal(byFile.get('ambiguous.dat').route, 'unknown');
  assert.equal(byFile.get('ambiguous.dat').kind, 'display-text-candidate');
  assert.equal(byFile.get('font.fnt').kind, 'unclassified');
  assert.equal(byFile.get('title.png').kind, 'image-candidate');
  assert.deepEqual(planAdaptationJobs(report, { partition: true }).flatMap(job => job.files ?? []), ['ambiguous.dat']);
  const unresolved = await scanCoverage({ ...input, inventory: { reviewItems: [
    { file: 'game.pck', kind: 'archive_adapter_required' }, { file: 'title.png', kind: 'custom_engine_display_schema_required' },
  ] } });
  const files = planAdaptationJobs(unresolved, { partition: true }).flatMap(job => job.files ?? []);
  assert.deepEqual(files.sort(), ['ambiguous.dat', 'game.pck', 'title.png']);
  const scoped = scopeAdaptationCoverage(unresolved, ['game.pck']);
  assert.equal(scoped.summary.resourceRoutes.container, 1);
  assert.equal(scoped.summary.resourceRoutes.image, 0);
  assert.equal(scoped.extractionIssues.length, 1);
  assert.equal(scoped.needsAdaptation, true);
});

test('unknown binary samples never exhaust the known-text budget and compiled consumer edits stay visible', async t => {
  const { root, known } = await fixture(t);
  for (let index = 0; index < 5; index++) await writeFile(path.join(root, `a${index}.dat`), Buffer.from([0, 1, 2]));
  await writeFile(path.join(root, 'z-scene.txt'), 'show_message("A scene after binary resources.")');
  const file = 'consumer.dll';
  await writeFile(path.join(root, file), Buffer.from([0, 1, 2]));
  const input = { rootDir: root, units: [known], scanCache: false, sampleFiles: 2 };
  const first = await scanCoverage(input);
  assert.equal(first.resources.find(item => item.file === 'z-scene.txt').kind, 'display-text-candidate');
  assert.equal(first.sampledUnknownResources, 2);
  assert.equal(first.sampledResources, 3);
  assert.ok(first.resources.some(item => item.reviewKind === 'resource-file'), 'a pending resource makes consumer context relevant');
  await writeFile(path.join(root, file), Buffer.from([0, 1, 3]));
  const changed = await scanCoverage(input);
  assert.notEqual(first.sourceContextHash, changed.sourceContextHash, 'same-size compiled consumer edits invalidate the context');
});

test('unknown files stay visible without manufacturing a display task from documentation keywords', async t => {
  const { root, known } = await fixture(t);
  await writeFile(path.join(root, 'framework.config'), '<configuration><section name="message" type="Framework.Handler" /></configuration>');
  await writeFile(path.join(root, 'page.aspx'), '<%@ Page Language="C#" %>\n<!-- description for generated service documentation -->');
  await writeFile(path.join(root, 'dialogue.dat'), '{"text":"A real display-field candidate."}');
  const report = await scanCoverage({ rootDir: root, units: [known], scanCache: false });
  for (const file of ['framework.config', 'page.aspx']) {
    const row = report.resources.find(item => item.file === file);
    assert.equal(row.route, 'unknown');
    assert.equal(row.kind, 'unclassified', 'not a non-display verdict or a hidden resource');
  }
  assert.equal(report.resources.find(item => item.file === 'dialogue.dat').kind, 'display-text-candidate');
  assert.deepEqual(planAdaptationJobs(report, { partition: true }).flatMap(job => job.files ?? []), ['dialogue.dat']);
});

test('searchable source formats do not create broad review jobs or displace established scene checks', async t => {
  const { root, known } = await fixture(t);
  for (let index = 0; index < 5; index++) await writeFile(path.join(root, `a${index}.py`), 'message = "Engine diagnostic label"');
  await writeFile(path.join(root, 'battle.cs'), 'string description = "Audio processing settings";');
  await writeFile(path.join(root, 'z-scene.rpy'), 'message = "A potential player-facing sentence"');
  const report = await scanCoverage({ rootDir: root, units: [known], sampleFiles: 2, scanCache: false });
  for (const file of ['a0.py', 'battle.cs']) {
    const row = report.resources.find(item => item.file === file);
    assert.equal(row.route, 'script'); assert.equal(row.kind, 'script-resource');
  }
  assert.equal(report.resources.find(item => item.file === 'z-scene.rpy').kind, 'display-text-candidate');
  assert.deepEqual(planAdaptationJobs(report, { partition: true }).flatMap(job => job.files ?? []), ['z-scene.rpy']);
});

test('managed Ruby source roots expose literal and indirect display sites without translating all strings', async t => {
  const { root, known } = await fixture(t);
  const source = path.join(root, 'managed');
  await mkdir(path.join(source, '__pinhao_rgss__', 'scripts'), { recursive: true });
  await writeFile(path.join(source, '__pinhao_rgss__/scripts/000001-Window.rb'),
    'class Window_ShopCommand\n  def make_command_list\n    add_command(Vocab::buy, :buy)\n    draw_text(0,0,100,24,"Welcome")\n    hidden = "internal-key"\n  end\nend\n');
  const report = await scanCoverage({ rootDir: root, sourceRoots: [source], inventory: {}, units: [known], scanCache: false });
  const candidates = report.dynamicCandidates.filter(row => row.file.endsWith('.rb'));
  assert.ok(candidates.some(row => row.source === 'Welcome'));
  assert.ok(report.classifiedCandidates.some(row => row.file.endsWith('.rb') && row.requiresAdapter && row.source.includes('Vocab::buy')));
  assert.ok(!candidates.some(row => row.source === 'internal-key'));
  assert.equal(report.needsAdaptation, true);
});

test('sealed native views exclude only unchanged registered engineering metadata, never same-named game JSON', async t => {
  const { root } = await fixture(t);
  const game = path.join(root, 'game'), source = path.join(root, 'native-source'), work = path.join(root, 'work');
  await mkdir(game); await mkdir(source); await mkdir(path.join(work, 'technical'), { recursive: true });
  const file = '__unity_review__/line.json';
  await mkdir(path.join(source, '__unity_review__'));
  const view = JSON.stringify({ entries: [{ path: ['sentences', 0], source: 'A complete line.', kind: 'dialogue',
    codeOrigin: { method: 'System.Void Story::Prepare()' }, displayBinding: { format: 'unity-display-site', version: 'display-protocol' } }] });
  await writeFile(path.join(source, file), view);
  const id = `${file}:00001`, unit = { id, file, source: 'A complete line.', initial_value: 'A complete line.', kind: 'dialogue',
    controls: {}, targets: [['entries', 0, 'source']] };
  const manifestPath = path.join(work, 'manifest.json');
  const rawManifest = JSON.stringify({ schema: 'rpgmaker-ai-work-v1', files: { [file]: { sha256: hash(view), bytes: Buffer.byteLength(view) } }, units: { [id]: unit } });
  await writeFile(manifestPath, rawManifest);
  await writeFile(path.join(work, 'technical', 'manifest.sha256'), hash(rawManifest));
  await writeFile(path.join(work, 'technical', 'product-source.json'), JSON.stringify({ schema: 'pinhao-native-unity-v1', nativeSource: source,
    recordMap: { [file]: { type: 'ManagedMethod', carrier: 'Game_Data/Managed/Assembly-CSharp.dll' } } }));
  const nativeIssue = { file: 'Game_Data/Managed/Assembly-CSharp.dll', kind: 'managed_code_display_schema_required', groupId: 'dynamic', count: 1 };
  const input = { rootDir: game, sourceRoots: [source], inventory: { nativeManifestPath: manifestPath, reviewItems: [nativeIssue] },
    units: [{ id: 'current', legacyId: id, source: unit.source }], scanCache: false };
  const original = await scanCoverage(input);
  assert.equal(original.unknownClusters.length, 0);
  assert.equal(original.dynamicCandidates.length, 0);
  assert.equal(original.unitCount, 1);
  assert.ok(original.resources.some(resource => resource.file === file && resource.classificationEvidence?.rule === 'native-generated-view'));
  assert.equal(original.nativeReviewIssues.length, 1, 'native dynamic/unsupported coverage remains pending');
  await mkdir(path.join(game, '__unity_review__'));
  await writeFile(path.join(game, file), view);
  const sameName = await scanCoverage(input);
  assert.ok(sameName.unknownClusters.some(cluster => cluster.file === file && cluster.field === 'entries/*/codeOrigin/method'));
  assert.equal(sameName.resources.filter(resource => resource.classificationEvidence?.rule === 'native-generated-view').length, 1);
  await writeFile(path.join(source, file), view.replace('A complete line.', 'A replaced line.'));
  const changed = await scanCoverage(input);
  assert.ok(changed.unknownClusters.some(cluster => cluster.examples.some(example => example.source === 'A replaced line.')));
  assert.ok(!changed.resources.some(resource => resource.classificationEvidence?.rule === 'native-generated-view'));
  await writeFile(path.join(source, file), view);
  await writeFile(path.join(work, 'technical', 'manifest.sha256'), '0'.repeat(64));
  const unsealed = await scanCoverage(input);
  assert.ok(!unsealed.resources.some(resource => resource.classificationEvidence?.rule === 'native-generated-view'));
});

test('native schema objects open review without inflating display candidate or font counts', async t => {
  const { root, known } = await fixture(t);
  const file = 'Neutral_Data/resources.assets';
  await mkdir(path.join(root, 'Neutral_Data'));
  await writeFile(path.join(root, file), Buffer.from([0, 1, 2]));
  const reviewItems = [1, 2, 3].map(object => ({ file, object: `@:${object}`, kind: 'custom_monobehaviour_display_schema_required' }));
  reviewItems.push({ file, kind: 'font_typetree_required' }, { file: 'known.json', kind: 'speaker_reference_id' });
  const report = await scanCoverage({ rootDir: root, inventory: { reviewItems }, units: [known] });
  assert.equal(report.needsAdaptation, true);
  assert.deepEqual(report.triggers, ['native-schema-review']);
  assert.equal(report.summary.nativeReviewObjects, 3);
  assert.equal(report.summary.nativeReviewResources, 1);
  assert.equal(report.summary.presentationItems, 1);
  assert.equal(report.summary.unresolvedCandidates, 0);
  assert.equal(report.nativeReviewIssues.length, 1);
  assert.equal(report.extractionIssues.length, 0);
  assert.equal(report.reviewItems.length, 5);
  const settled = await scanCoverage({ rootDir: root, inventory: { reviewItems: reviewItems.slice(-2) }, units: [known] });
  assert.equal(settled.needsAdaptation, false);
  assert.equal(settled.summary.nativeReviewObjects, 0);
});

test('multi-engine required diagnostics retain file recovery and proven non-display classifications', async t => {
  const { root, known } = await fixture(t);
  const reviewItems = [{ file: 'scene.bin', kind: 'custom_engine_display_schema_required', object: 'neutral:1' },
    { file: 'game.arc', kind: 'archive_adapter_required' }, { kind: 'static_or_external_font_requires_adapter' },
    { file: 'scene.bin', kind: 'speaker_reference_id' }];
  const report = await scanCoverage({ rootDir: root, inventory: { reviewItems }, units: [known] });
  assert.equal(report.nativeReviewIssues.length, 1);
  assert.equal(report.extractionIssues.length, 1);
  assert.equal(report.nonTextReviewItems.length, 2);
  assert.deepEqual(report.triggers, ['native-schema-review', 'partial-extraction']);
});

test('one coverage scan shares source reads and the next scan sees same-size edits', async t => {
  const { root, known } = await fixture(t);
  const file = 'caption.js', text = 'drawText("Hello hero");';
  await writeFile(path.join(root, file), text);
  await writeFile(path.join(root, 'unknown.json'), '{"entries":[{"fragment":"A hidden sentence."}]}');
  const candidate = quoted(file, text, '"Hello hero"', 'Hello hero');
  const unit = { id: 'caption', source: 'Hello hero', locator: { file, byteStart: 10, byteEnd: 20 } };
  const original = fs.promises.readFile;
  const canonicalFile = await fs.promises.realpath(path.join(root, file));
  let reads = 0;
  fs.promises.readFile = async (target, ...args) => {
    if (path.resolve(String(target)) === canonicalFile) reads++;
    return original(target, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.promises.readFile = original; syncBuiltinESMExports(); });
  const input = { rootDir: root, inventory: { dynamicCandidates: [candidate] }, units: [known, unit] };
  const first = await scanCoverage(input);
  assert.equal(reads, 1);
  assert.equal(first.displaySites.find(site => site.file === file).status, 'bound');
  await writeFile(path.join(root, file), text.replace('Hello', 'Hullo'));
  const second = await scanCoverage(input);
  assert.equal(reads, 2);
  assert.notEqual(second.sourceContextHash, first.sourceContextHash);
  assert.equal(second.displaySites.find(site => site.file === file).status, 'unresolved');
});

test('large script coverage binds positions directly while retaining every display site', async t => {
  const { root, known } = await fixture(t), file = 'large.js';
  const lines = [], units = [known];
  let offset = 0;
  for (let index = 0; index < 3000; index++) {
    const source = `Scene line ${index}`, line = `drawText("${source}");\n`;
    units.push({ id: `large:${index}`, source, locator: { file, byteStart: offset + 10, byteEnd: offset + 10 + source.length } });
    lines.push(line); offset += line.length;
  }
  await writeFile(path.join(root, file), lines.join(''));
  const report = await scanCoverage({ rootDir: root, units });
  assert.equal(report.displaySites.length, 3000);
  assert.ok(report.displaySites.every(site => site.status === 'bound'));
  assert.equal(report.summary.unresolvedCandidates, 0);
});

test('authoritative native text scans retain their zero-candidate result while unscanned files still receive sampling', async t => {
  const { root, known } = await fixture(t);
  await mkdir(path.join(root, 'scripts'));
  const source = '# message animation helper\nvar icon = "res://icon.png"\n';
  await writeFile(path.join(root, 'scripts/utility.gd'), source);
  const inventory = { coverage: { resources: [{ file: 'scripts/utility.gd', status: 'text_scanned', units: 0 }] } };
  const complete = await scanCoverage({ rootDir: root, inventory, units: [known] });
  assert.equal(complete.needsAdaptation, false);
  assert.equal(complete.resources.find(item => item.file === 'scripts/utility.gd').kind, 'script-resource');
  await writeFile(path.join(root, 'scripts/custom.gd'), source);
  const sampled = await scanCoverage({ rootDir: root, inventory, units: [known] });
  assert.equal(sampled.needsAdaptation, true);
  assert.equal(sampled.resources.find(item => item.file === 'scripts/custom.gd').kind, 'display-text-candidate');
});

test('an explicit unresolved candidate keeps a natively scanned resource in the adaptation queue', async t => {
  const { root, known } = await fixture(t);
  await writeFile(path.join(root, 'utility.gd'), 'var label = "Missing scene."\n');
  const candidate = { file: 'utility.gd', source: 'Missing scene.', classification: 'display_unresolved', target: { start: 12, end: 28, render: 'quoted' } };
  const report = await scanCoverage({ rootDir: root, inventory: { coverage: { resources: [{ file: 'utility.gd', status: 'text_scanned', units: 0 }] }, dynamicCandidates: [candidate] }, units: [known] });
  assert.equal(report.needsAdaptation, true); assert.equal(report.summary.unresolvedCandidates, 1);
});

test('JSON native candidate paths resolve only matching pointers rather than duplicate source strings', async t => {
  const { root, known } = await fixture(t);
  const file = 'scene.json', source = 'Repeated neutral scene.';
  await writeFile(path.join(root, file), JSON.stringify({ entries: [source, source] }));
  const first = { file, source, classification: 'display_unresolved', path: ['entries', 0], target: { start: 12, end: 37, render: 'quoted' } };
  const second = { file, source, classification: 'display_unresolved', locator: { file, pointer: '/entries/1' } };
  const unit = { id: 'extra:0', source, context: { file }, locator: { file, pointer: '/entries/0' } };
  const inventory = { dynamicCandidates: [first, second], coverage: { resources: [{ file, status: 'display_candidates', units: 0 }] } };
  const partial = await scanCoverage({ rootDir: root, inventory, units: [known, unit] });
  assert.equal(partial.summary.resolvedCandidates, 1);
  assert.equal(partial.summary.unresolvedCandidates, 1);
  assert.deepEqual(partial.dynamicCandidates, [second]);
  const complete = await scanCoverage({ rootDir: root, inventory, units: [known, unit, { ...unit, id: 'extra:1', locator: { file, pointer: '/entries/1' } }] });
  assert.equal(complete.needsAdaptation, false); assert.equal(complete.summary.resolvedCandidates, 2);
});

test('JSON candidate ownership verifies real resource values, escaped pointers and protected source evidence', async t => {
  const { root, known } = await fixture(t);
  const file = 'scene.json', source = 'Line\nwith %1 protected.';
  await writeFile(path.join(root, file), JSON.stringify({ 'a~/b': source }));
  const candidate = { file, source, classification: 'display_unresolved', path: ['a~/b'], target: { start: 9, end: 36, render: 'quoted' } };
  const unit = { id: 'extra:0', source: 'Line{{CTRL0001}}with {{CTRL0002}} protected.', context: { file, adaptationLocator: { file, pointer: '/a~0~1b' }, adaptationSourceHash: hash(source) } };
  const inventory = { dynamicCandidates: [candidate], coverage: { resources: [{ file, status: 'display_candidates', units: 0 }] } };
  const report = await scanCoverage({ rootDir: root, inventory, units: [known, unit] });
  assert.equal(report.needsAdaptation, false); assert.equal(report.summary.resolvedCandidates, 1);
  const wrong = await scanCoverage({ rootDir: root, inventory, units: [known, { ...unit, context: { ...unit.context, adaptationSourceHash: hash('wrong baseline') } }] });
  assert.equal(wrong.needsAdaptation, true); assert.equal(wrong.summary.resolvedCandidates, 0);
  const restored = await scanCoverage({ rootDir: root, inventory, units: [known, { ...unit, context: { file }, locator: unit.context.adaptationLocator, controls: { '{{CTRL0001}}': '\n', '{{CTRL0002}}': '%1' } }] });
  assert.equal(restored.needsAdaptation, false);
  await writeFile(path.join(root, file), JSON.stringify({ 'a~/b': 'Resource changed.' }));
  const stale = await scanCoverage({ rootDir: root, inventory, units: [known, unit] });
  assert.equal(stale.needsAdaptation, true); assert.equal(stale.summary.resolvedCandidates, 0);
});

test('font-family arrays classify runtime identities while identical names in dialogue remain display candidates', async t => {
  const { root, known } = await fixture(t);
  const file = 'theme.gd', text = '# 中文😀\nvar font = SystemFont.new()\nfont.font_names = PackedStringArray(["Craft Serif", "Tower Sans"])\nlabel.text = "Craft Serif"\n';
  await writeFile(path.join(root, file), text);
  const candidates = [quoted(file, text, '"Craft Serif"', 'Craft Serif'), quoted(file, text, '"Tower Sans"', 'Tower Sans'), quoted(file, text, '"Craft Serif"', 'Craft Serif', true)];
  const report = await scanCoverage({ rootDir: root, inventory: { dynamicCandidates: candidates }, units: [known] });
  assert.equal(report.summary.nonDisplayCandidates, 2);
  assert.deepEqual(report.dynamicCandidates, [candidates[2]]);
  const classified = report.classifiedCandidates.slice(0, 2);
  assert.ok(classified.every(item => item.classification === 'resource_identity' && item.classificationEvidence.rule === 'font-family-field' && item.classificationEvidence.field === 'font.font_names'));
});

test('JavaScript and Python configuration fields use syntax context rather than font-name text', async t => {
  const { root, known } = await fixture(t);
  const sources = { 'theme.js': 'view.style.fontFamily = "A Future Typeface"; const theme = {"font_names": ["A Future Typeface", "Another Typeface"]}; say("A Future Typeface");',
    'theme.py': 'view.font_family = ("A Future Typeface", "Another Typeface")\nsay("A Future Typeface")\n' };
  const candidates = [];
  for (const [file, text] of Object.entries(sources)) {
    await writeFile(path.join(root, file), text);
    let offset = 0;
    for (const match of text.matchAll(/"([^"]+)"/g)) {
      if (match[1] === 'font_names') continue;
      const candidate = quoted(file, text.slice(offset), match[0], match[1]);
      candidate.target.start += Array.from(text.slice(0, offset)).length;
      candidate.target.end += Array.from(text.slice(0, offset)).length;
      candidates.push(candidate); offset = match.index + match[0].length;
    }
  }
  const report = await scanCoverage({ rootDir: root, inventory: { dynamicCandidates: candidates }, units: [known] });
  assert.equal(report.summary.nonDisplayCandidates, 5);
  assert.equal(report.dynamicCandidates.length, 2);
  assert.ok(report.dynamicCandidates.every(item => item.source === 'A Future Typeface'));
});

test('identity calls classify only structural arguments and retain emitted dialogue payloads', async t => {
  const { root, known } = await fixture(t);
  const file = 'ui.gd', text = 'font.set_font_names(PackedStringArray(["A Future Typeface"]))\nload("An asset reference")\nemit_signal("spoken_line", "A Future Typeface")\n';
  await writeFile(path.join(root, file), text);
  const candidates = [quoted(file, text, '"A Future Typeface"', 'A Future Typeface'), quoted(file, text, '"An asset reference"', 'An asset reference'),
    quoted(file, text, '"spoken_line"', 'spoken_line'), quoted(file, text, '"A Future Typeface"', 'A Future Typeface', true)];
  const report = await scanCoverage({ rootDir: root, inventory: { dynamicCandidates: candidates }, units: [known] });
  assert.equal(report.summary.nonDisplayCandidates, 3);
  assert.deepEqual(report.dynamicCandidates, [candidates[3]]);
});

test('JSON font and resource fields carry classification evidence while ordinary prose retains font names', async t => {
  const { root, known } = await fixture(t);
  const file = 'theme.json', data = { content: { fontFamily: 'A Future Typeface', theme: { font: { family: 'Another Typeface' } }, asset_path: 'Readable asset reference', text: 'A Future Typeface' } };
  await writeFile(path.join(root, file), JSON.stringify(data));
  const report = await scanCoverage({ rootDir: root, units: [known] });
  assert.equal(report.summary.nonDisplayCandidates, 3);
  assert.deepEqual(report.dynamicCandidates.map(item => item.path), [['content', 'text']]);
  assert.ok(report.classifiedCandidates.every(item => item.classificationEvidence.evidence === 'json-field-source'));
});

test('stale and commented font contexts never suppress a display candidate', async t => {
  const { root, known } = await fixture(t);
  const file = 'theme.gd', text = '# font_names = [\nlabel.text = "A Future Typeface"\nfont.font_names = ["Current Typeface"]\n';
  await writeFile(path.join(root, file), text);
  const candidates = [quoted(file, text, '"A Future Typeface"', 'A Future Typeface'), quoted(file, text, '"Current Typeface"', 'Old Typeface')];
  const report = await scanCoverage({ rootDir: root, inventory: { dynamicCandidates: candidates }, units: [known] });
  assert.equal(report.summary.nonDisplayCandidates, 0);
  assert.deepEqual(report.dynamicCandidates, candidates);
});

test('native sealed quoted targets resolve exact Unicode byte positions and JSON paths without conflating repeated text', async t => {
  const { root, known } = await fixture(t);
  const script = '# 中文😀\nvar a = "Hello %1"\nvar b = "Hello %1"\n', file = 'view.gd';
  const data = JSON.stringify({ entries: ['Hello %1', 'Hello %1'] });
  await writeFile(path.join(root, file), '\uFEFF' + script);
  await writeFile(path.join(root, 'scene.json'), data);
  const firstScript = quoted(file, script, '"Hello %1"', 'Hello %1');
  const secondScript = quoted(file, script, '"Hello %1"', 'Hello %1', true);
  const firstJson = quoted('scene.json', data, '"Hello %1"', 'Hello %1');
  firstJson.path = ['entries', 0];
  const secondJson = { ...quoted('scene.json', data, '"Hello %1"', 'Hello %1', true), path: ['entries', 1] };
  const source = 'Hello {{CTRL0001}}', controls = { '{{CTRL0001}}': '%1' };
  const units = [known, { id: 'db-a', legacyId: 'native-a', source, context: { file, line: 2 } },
    { id: 'db-json', legacyId: 'native-json', source, context: { file: 'scene.json', path: ['entries', 0] } }];
  const manifest = { schema: 'rpgmaker-ai-work-v1', files: { [file]: { sha256: hash('\uFEFF' + script) }, 'scene.json': { sha256: hash(data) } }, units: {
    'native-a': { file, source, controls, targets: [firstScript.target], contexts: [{ line: 2 }] },
    'native-json': { file: 'scene.json', source, controls, targets: [firstJson.target], contexts: [{ path: ['entries', 0] }] },
  } };
  const work = path.join(root, '.git', 'work'); await mkdir(path.join(work, 'technical'), { recursive: true });
  const rawManifest = JSON.stringify(manifest), manifestPath = path.join(work, 'manifest.json');
  await writeFile(manifestPath, rawManifest); await writeFile(path.join(work, 'technical', 'manifest.sha256'), hash(rawManifest));
  const inventory = { nativeManifestPath: manifestPath, dynamicCandidates: [firstScript, secondScript, firstJson, secondJson] };
  const report = await scanCoverage({ rootDir: root, inventory, units });
  assert.equal(report.summary.resolvedCandidates, 2);
  assert.deepEqual(report.dynamicCandidates, [secondScript, secondJson]);
  assert.ok(report.resolvedCandidates.every(item => item.evidence.startsWith('native-manifest-') && item.hashes.manifestSha256 === hash(rawManifest)));
  const locations = await resolveNativeLocations({ inventory, units, roots: [root] });
  const scriptPosition = locations.find(item => item.file === file);
  assert.equal(scriptPosition.byteStart, Buffer.byteLength('\uFEFF' + script.slice(0, script.indexOf('"Hello %1"') + 1)));
  assert.equal(scriptPosition.sourceHash, hash('Hello %1'));
  assert.ok(locations.some(item => item.file === 'scene.json' && item.pointer === '/entries/0'));
  assert.ok(!locations.some(item => item.pointer === '/entries/1'));
  await writeFile(path.join(work, 'technical', 'manifest.sha256'), '0'.repeat(64));
  assert.deepEqual(await resolveNativeLocations({ inventory, units, roots: [root] }), []);
  await writeFile(path.join(work, 'technical', 'manifest.sha256'), hash(rawManifest));
  await writeFile(path.join(root, file), '\uFEFF' + script + '# changed bytes\n');
  assert.ok(!(await resolveNativeLocations({ inventory, units, roots: [root] })).some(item => item.file === file));
  assert.ok(!(await resolveNativeLocations({ inventory, units: units.map(unit => unit.legacyId === 'native-json' ? { ...unit, source: 'A different source.' } : unit), roots: [root] })).some(item => item.file === 'scene.json'));
});

test('native JSON context paths verify original fields and keep equal text at other locations pending', async t => {
  const { root, known } = await fixture(t);
  const file = 'scene.json', source = 'Repeated whole scene.';
  const text = JSON.stringify({ entries: [source, source] });
  const candidates = [0, 1].map(index => ({ file, source, path: ['entries', index], classification: 'display_unresolved' }));
  const unit = { id: 'native', source, context: { file, path: ['entries', 0] } };
  for (const bytes of [Buffer.from(text), Buffer.from('\uFEFF' + text, 'utf16le'), Buffer.from('\uFEFF' + text, 'utf16le').swap16()]) {
    await writeFile(path.join(root, file), bytes);
    const report = await scanCoverage({ rootDir: root, inventory: { dynamicCandidates: candidates }, units: [known, unit], scanCache: false });
    assert.equal(report.summary.resolvedCandidates, 1);
    assert.deepEqual(report.dynamicCandidates, [candidates[1]]);
  }
});

test('native JSON array-path ownership does not construct quoted character-offset tables', async t => {
  const { root } = await fixture(t), file = 'map.json', source = 'A neutral protected %1 description.';
  const data = JSON.stringify({ tiles: Array(10000).fill(0), description: source });
  await writeFile(path.join(root, file), data);
  const work = path.join(root, '.git', 'work'); await mkdir(path.join(work, 'technical'), { recursive: true });
  const manifest = JSON.stringify({ schema: 'rpgmaker-ai-work-v1', files: { [file]: { sha256: hash(data) } }, units: {
    native: { file, source: 'A neutral protected {{CTRL0001}} description.', controls: { '{{CTRL0001}}': '%1' }, targets: [['description']] },
  } });
  const manifestPath = path.join(work, 'manifest.json');
  await writeFile(manifestPath, manifest); await writeFile(path.join(work, 'technical', 'manifest.sha256'), hash(manifest));
  const original = Buffer.byteLength;
  let characterOffsets = 0;
  Buffer.byteLength = (value, ...args) => { if (typeof value === 'string' && Array.from(value).length === 1) characterOffsets++; return original(value, ...args); };
  let locations;
  try {
    locations = await resolveNativeLocations({ inventory: { nativeManifestPath: manifestPath },
      units: [{ id: 'native', source: 'A neutral protected {{CTRL0001}} description.' }], roots: [root] });
  } finally { Buffer.byteLength = original; }
  assert.equal(characterOffsets, 0);
  assert.equal(locations.length, 1);
  assert.equal(locations[0].pointer, '/description');
  assert.equal(locations[0].sourceHash, hash(source));
});

test('JSON Schema documents retain technical evidence without scheduling their documentation as game text', async t => {
  const { root, known } = await fixture(t);
  const file = 'arbitrary-name.json';
  await writeFile(path.join(root, file), JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', $id: 'https://example.invalid/data-schema',
    title: 'Resource format', description: 'Documentation for a resource validator.', type: 'object', properties: { text: { type: 'string', description: 'Displayed scene text.' } },
    defaultSnippets: [{ label: 'New resource', body: { text: 'A neutral example.' } }] }));
  const candidate = { file, source: 'Resource format', path: ['title'], classification: 'display_unresolved' };
  const report = await scanCoverage({ rootDir: root, units: [known], inventory: { dynamicCandidates: [candidate] } });
  assert.equal(report.needsAdaptation, false);
  assert.equal(report.summary['technical-metadata'], 1);
  assert.equal(report.summary.unresolvedCandidates, 0);
  assert.equal(report.summary.nonDisplayCandidates, 5);
  assert.ok(report.classifiedCandidates.every(item => item.classification === 'technical_metadata' && item.classificationEvidence.rule === 'json-schema-document'));
  assert.equal(report.resources.find(item => item.file === file).classificationEvidence.dialect, 'http://json-schema.org/draft-07/schema#');
});

test('schema-linked game data, locale tables and credits retain display text regardless of directory names', async t => {
  const { root, known } = await fixture(t);
  for (const [file, value] of Object.entries({
    'schemas/runtime.json': { $schema: '../schemas/scene.schema.json', title: 'A neutral scene', type: 'object', properties: { description: 'Runtime description.' } },
    'languages/EN/items.json': { item: { description: 'A neutral item.' } },
    'CREDITS.json': [{ title: 'Contributors', content: 'A neutral contribution.' }],
    'schema-label-only.json': { $schema: 'https://json-schema.org/draft/2020-12/schema', description: 'A scene carrying a label.' },
  })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), JSON.stringify(value));
  }
  const report = await scanCoverage({ rootDir: root, units: [known] });
  assert.equal(report.summary['technical-metadata'], 0);
  assert.ok(['schemas/runtime.json', 'languages/EN/items.json', 'CREDITS.json', 'schema-label-only.json'].every(file => report.resources.find(item => item.file === file).kind === 'display-text-candidate'));
  assert.ok(report.dynamicCandidates.some(item => item.file === 'languages/EN/items.json' && item.locator.pointer === '/item/description'));
});

test('Unity runtime bootstrap JSON is technical metadata while ordinary game JSON stays reviewable', async t => {
  const { root, known } = await fixture(t);
  const runtime = {
    'Neutral_Data/RuntimeInitializeOnLoads.json': { root: [{ assemblyName: 'Assembly-CSharp', nameSpace: 'Game',
      className: '启动入口', methodName: 'Awake', loadTypes: 0, isUnityClass: false }] },
    'Neutral_Data/ScriptingAssemblies.json': { names: ['Assembly-CSharp.dll', 'UnityEngine.CoreModule.dll'], types: [0, 0] },
    'Neutral_Data/StreamingAssets/UnityServicesProjectConfiguration.json': { Keys: ['projectId'],
      Values: [{ m_Value: 'neutral-service-id' }] },
  };
  for (const [file, value] of Object.entries(runtime)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), JSON.stringify(value));
  }
  const story = 'story.json';
  await writeFile(path.join(root, story), JSON.stringify({ chapter: { mystery: 'A complete neutral story sentence.' } }));
  const report = await scanCoverage({ rootDir: root, units: [known], scanCache: false });
  for (const file of Object.keys(runtime)) {
    const resource = report.resources.find(item => item.file === file);
    assert.equal(resource.kind, 'technical-metadata', file);
    assert.equal(resource.classificationEvidence.rule, 'unity-runtime-config', file);
    assert.equal(report.unknownClusters.some(cluster => cluster.file === file), false, file);
    assert.equal(report.dynamicCandidates.some(candidate => candidate.file === file), false, file);
  }
  assert.ok(report.unknownClusters.some(cluster => cluster.file === story && cluster.proseLike));
  const jobs = planAdaptationJobs(report, { partition: true });
  assert.deepEqual(jobs.flatMap(job => job.files ?? []), [story]);
  assert.equal(report.needsAdaptation, true);
  const runtimeOnly = {
    resources: report.resources.filter(item => Object.hasOwn(runtime, item.file)),
    unknownClusters: Object.keys(runtime).map(file => ({ file, status: 'unknown', proseLike: true })),
    summary: {}, needsAdaptation: true,
  };
  assert.deepEqual(planAdaptationJobs(runtimeOnly, { partition: true }), []);
  assert.deepEqual(planAdaptationJobs({ resources: runtimeOnly.resources, summary: {}, needsAdaptation: true }, { partition: true }), []);
});

test('a recovered Godot candidate follows its file when the read root order changes', async t => {
  const { root } = await fixture(t);
  const original = path.join(root, 'distribution'), unpacked = path.join(root, 'unpacked');
  const file = 'scripts/scene.gd', line = 'var caption = "The ferry is here."';
  await mkdir(original);
  await writeFile(path.join(original, 'game.pck'), 'fixture pack');
  await mkdir(path.join(unpacked, 'scripts'), { recursive: true });
  await writeFile(path.join(unpacked, file), line);
  const raw = quoted(file, line, '"The ferry is here."', 'The ferry is here.');
  const inventory = { dynamicCandidates: [raw], unitCount: 1 };
  const first = await scanCoverage({ rootDir: original, sourceRoots: [unpacked], inventory });
  assert.equal(first.dynamicCandidates[0].sourceIndex, 1);
  // Replay a saved inventory from the old scanner, including the former root index and digest.
  const old = structuredClone(first.dynamicCandidates[0]);
  const verifyRead = async () => {
    const second = await scanCoverage({ rootDir: unpacked, sourceRoots: [original],
      inventory: { ...inventory, dynamicCandidates: [structuredClone(old)] } });
    const candidate = second.dynamicCandidates.find(item => item.source === raw.source);
    const read = await readSourceSlice(unpacked, file, { sourceRoots: [original], sourceIndex: candidate.sourceIndex });
    assert.equal(read.sourceIndex, 0);
    assert.equal(read.content, line);
  };
  await verifyRead();
  await mkdir(path.join(original, 'scripts'));
  await writeFile(path.join(original, file), 'var another = "Unrelated"');
  await verifyRead();
});

test('build debug files and Godot plugin resources are recorded without crowding out game content', async t => {
  const { root, known } = await fixture(t);
  const plugin = 'addons/dialogue_manager/editor.gd', debug = 'Game_BurstDebugInformation_DoNotShip/Data/Plugins/build.txt';
  const files = [plugin, debug, 'balloon/balloon.gd', 'scripts/main.gd', 'dialogue/chapter.dialogue', 'Game_Data/Managed/Assembly-CSharp.dll'];
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'label.text = "A neutral line."');
  }
  const scan = engine => scanCoverage({ engine, rootDir: root, units: [known], inventory: {
    dynamicCandidates: files.map(file => ({ file, source: 'A neutral line.', classification: 'display_unresolved' })),
    reviewItems: [plugin, debug].map(file => ({ file, kind: 'unsupported_source_statement' })),
  } });
  const godot = await scan('Godot');
  assert.deepEqual(godot.informationalItems.filter(row => row.prefiltered).map(row => row.file).sort(), [plugin, debug].sort());
  for (const file of [plugin, debug]) {
    assert.equal(godot.resources.find(row => row.file === file).kind, 'technical-metadata');
    assert.ok(!godot.dynamicCandidates.some(row => row.file === file));
    assert.ok(!godot.extractionIssues.some(row => row.file === file));
  }
  assert.deepEqual(planAdaptationJobs(godot, { partition: true }).flatMap(job => job.files).sort(), files.slice(2).sort());
  const unity = await scan('Unity');
  assert.ok(!planAdaptationJobs(unity, { partition: true }).some(job => job.files.includes(debug)));
  assert.ok(unity.dynamicCandidates.some(row => row.file === plugin), 'other engines can use their own addons folder');
});

test('negative ZIP signatures reuse stable file identities, without digesting files or caching failed reads', async t => {
  const { root, known } = await fixture(t), indexFile = path.join(root, '.index', 'index.json');
  const canonical = await fs.promises.realpath(root);
  const targets = Array.from({ length: 180 }, (_, i) => path.join(canonical, `asset-${i}.dat`));
  const negative = Buffer.alloc(22), zip = Buffer.from(negative);
  zip.writeUInt32BE(0x504b0506); // Empty ZIP end-of-central-directory record, same size as the other resources.
  await Promise.all(targets.map(file => writeFile(file, negative)));
  const timestamp = new Date('2023-01-01T00:00:00Z');
  await fs.promises.utimes(targets[0], timestamp, timestamp);
  let opens = 0, indexed = 0, unavailable, cancel;
  const original = fs.promises.open;
  fs.promises.open = async (file, ...args) => {
    if (path.extname(file) === '.dat') {
      opens++;
      if (file === unavailable) throw Object.assign(new Error('temporarily unavailable'), { code: 'EACCES' });
      cancel?.abort();
    }
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.promises.open = original; syncBuiltinESMExports(); });
  const scan = signal => scanCoverage({ rootDir: root, units: [known], scanCacheFile: indexFile, sampleFiles: 0, signal,
    readZipJsonMembers: async ({ container }) => {
      indexed++; assert.equal(container.file, path.basename(targets[0]));
      return { archiveHash: hash(zip), members: [], truncated: false };
    } });
  await scan(); assert.equal(opens, 180);
  const entries = JSON.parse(await fs.promises.readFile(indexFile, 'utf8')).files;
  assert.equal(entries[targets[0]].zip, false); assert.equal(Object.hasOwn(entries[targets[0]], 'h'), false);
  await scan(); assert.equal(opens, 180); assert.equal(indexed, 0);
  const replacement = path.join(root, 'replacement');
  await writeFile(replacement, zip);
  await fs.promises.utimes(replacement, timestamp, timestamp);
  await fs.promises.rename(replacement, targets[0]);
  const changed = await scan();
  assert.equal(opens, 181); assert.equal(indexed, 1);
  assert.equal(changed.resources.find(row => row.file === path.basename(targets[0])).archiveHint.format, 'zip');

  const retry = path.join(canonical, 'retry.dat');
  await writeFile(retry, negative); unavailable = retry;
  const unreadable = await scan(); assert.equal(opens, 182);
  assert.equal(unreadable.summary.archiveInspectionIncomplete, 1);
  assert.equal(unreadable.completeness, 'review-required');
  unavailable = undefined; cancel = new AbortController();
  await assert.rejects(scan(cancel.signal), { name: 'AbortError' }); assert.equal(opens, 183);
  cancel = undefined;
  await scan(); assert.equal(opens, 184);
  await scan(); assert.equal(opens, 184);
});
