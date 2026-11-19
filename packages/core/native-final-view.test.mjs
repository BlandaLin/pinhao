import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createNativeTools} from './native-tools.mjs';
import {createAdapterLab} from '../technical/adaptation/adapter-lab.mjs';
import {productWorker} from '../../apps/desktop/electron/host.mjs';
import { scanCoverage } from '../technical/coverage.mjs';
import { planAdaptationJobs, scopeAdaptationCoverage } from '../technical/adaptation-pool.mjs';
import { adaptationTools } from '../technical/adaptation.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function pck(entries){
  const header=Buffer.alloc(100);header.write('GDPC');header.writeUInt32LE(2,4);header.writeUInt32LE(4,8);header.writeUInt32LE(4,12);header.writeUInt32LE(1,16);header.writeUInt32LE(entries.length,96);
  const directory=[],payload=[];let offset=100+entries.reduce((sum,[name])=>sum+4+Buffer.byteLength(name)+36,0);
  for(const [name,value]of entries){const encoded=Buffer.from(name),row=Buffer.alloc(4+encoded.length+36);row.writeUInt32LE(encoded.length);encoded.copy(row,4);row.writeBigUInt64LE(BigInt(offset),4+encoded.length);row.writeBigUInt64LE(BigInt(value.length),12+encoded.length);createHash('md5').update(value).digest().copy(row,20+encoded.length);directory.push(row);payload.push(value);offset+=value.length;}
  return Buffer.concat([header,...directory,...payload]);
}
function asarWithSidecar(){
  const tree={files:{data:{files:{'story.json':{size:Buffer.byteLength('A complete external caption.'),unpacked:true}}},'media.bin':{size:1024*1024,offset:'0'}}},raw=Buffer.from(JSON.stringify(tree)),padded=Buffer.alloc(Math.ceil(raw.length/4)*4);raw.copy(padded);
  const header=Buffer.alloc(16);header.writeUInt32LE(4);header.writeUInt32LE(padded.length+8,4);header.writeUInt32LE(padded.length+4,8);header.writeUInt32LE(raw.length,12);
  return Buffer.concat([header,padded,Buffer.alloc(1024*1024,19)]);
}

for (const archive of ['game.pck', 'episode.pck']) test(`real Godot final member resolver validates ${archive} without expanding packed media`,{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'pinhao-native-final-'));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const original=path.join(root,'original'),outputDir=path.join(root,'product'),nativeSource=path.join(root,'native-source'),nativeWorkspaceDir=path.join(root,'native-work');
  for(const dir of [original,outputDir,path.join(nativeSource,'data'),path.join(nativeWorkspaceDir,'technical')])await mkdir(dir,{recursive:true});
  const before=JSON.stringify({text:'An actual complete scene.',flag:7}),after=JSON.stringify({text:'一段完整的真实场景。',flag:7}),media=Buffer.alloc(1024*1024,17);
  const originalPack=pck([['data/story.json',Buffer.from(before)],['media/large.bin',media]]),finalPack=pck([['data/story.json',Buffer.from(after)],['media/large.bin',media]]);
  await writeFile(path.join(original,archive),originalPack);await writeFile(path.join(outputDir,archive),finalPack);await writeFile(path.join(nativeSource,'data/story.json'),before);
  const metadata={schema:'pinhao-native-source-v1',engine:'Godot',root:'.',packed:true,nativeSource,archives:['game.pck'],sourceFiles:{[archive]:digest(originalPack)},godot:{version:[4,4,1]}};
  if (archive !== 'game.pck') {
    const main = pck([['project.godot', Buffer.from('config_version=5')]]);
    for (const dir of [original, outputDir]) await writeFile(path.join(dir, 'game.pck'), main);
    metadata.sourceFiles['game.pck'] = digest(main);
    metadata.godot.additionalArchives = [archive];
    metadata.godot.chapterPacks = { [archive]: ['data/story.json'] };
  }
  await writeFile(path.join(nativeWorkspaceDir,'technical/product-source.json'),JSON.stringify(metadata));
  const bundledPython=path.resolve('local/runtime/python/python.exe'),pythonPath=process.env.PINHAO_PYTHON??await access(bundledPython).then(()=>bundledPython,()=>process.platform==='win32'?'python':'python3');
  const realWorker=productWorker({pythonPath,workerPath:path.resolve('adapters/python/worker.py'),toolkitPath:path.resolve('kits/workbench-tutorial/toolkit'),dependencyDir:path.resolve('local/dependencies'),timeoutMs:60000}),calls=[];
  const native=createNativeTools({worker:async(command,args,options)=>{calls.push({command,args});return realWorker(command,args,options);}});
  const lab=await createAdapterLab({dataDir:path.join(root,'lab'),archiveResolver:native}),manifest={schemaVersion:1,id:'final-native-json',version:'1.0.0',engine:'Godot',license:'MIT',scope:{files:['data/story.json']}};
  const code=`({detect(){return true},extract(h){return {units:[{id:'caption',source:JSON.parse(h.readText('data/story.json')).text,locator:{file:'data/story.json',pointer:'/text'}}]}},validate(){return true},roundtrip(h){h.writeBytes('data/story.json',h.readBytes('data/story.json'));return {}},build(h,i){const d=JSON.parse(h.readText('data/story.json'));d.text=i.translations.caption??d.text;h.writeText('data/story.json',JSON.stringify(d));return {}},assemble(){return {}}})`;
  const candidate=await lab.writeAdapter({manifest,code}),validated=await lab.validateAdapter({...candidate,gameDir:nativeSource});assert.equal(validated.passed,true,JSON.stringify(validated.error));
  const recipe=await lab.submitRecipe({...candidate,validationId:validated.validationId}),extracted=await lab.extractRecipe({...recipe,gameDir:nativeSource,workspaceDir:path.join(root,'writer')});
  const built=await lab.dispatch('build',{workspaceDir:extracted.workspaceDir,outputDir:path.join(root,'build'),translations:[{id:'caption',translation:'一段完整的真实场景。'}]});
  const item={workspaceDir:extracted.workspaceDir,buildDir:built.buildDir,buildReceiptId:built.buildReceiptId,outputDir,finalGameDir:outputDir,gameDir:original,sourceRoot:nativeSource,resourceRoot:'.',nativeWorkspaceDir};
  let committed=0;const sealed=await lab.withBuildPublication({builds:[item],commit:()=>committed++});assert.equal(committed,1);
  assert.ok(calls.length);assert.ok(calls.every(call=>call.command==='native_unpack'&&call.args.files.length===1&&call.args.files[0]==='data/story.json'));
  for(const call of calls)await assert.rejects(access(call.args.outputDir),{code:'ENOENT'},'successful selected-member verification is released after sealing');
  await rm(built.buildDir,{recursive:true});await lab.withBuildPublication({builds:sealed.proofs,commit:()=>committed++});assert.equal(committed,2);
  assert.deepEqual(await readFile(path.join(original,archive)),originalPack);
  assert.ok(calls.every(call => path.basename(call.args.archive) === archive));
  await writeFile(path.join(outputDir,archive),originalPack);
  await assert.rejects(lab.withBuildPublication({builds:sealed.proofs,commit:()=>committed++}),{code:'FORMAT_SOURCE_STALE'});assert.equal(committed,2);
  await assert.rejects(lab.withBuildPublication({builds:[item],commit:()=>committed++}),{code:'FORMAT_BUILD_PROOF_REQUIRED'});
});

test('direct Godot scenes with the same member path are verified in their respective final packs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pinhao-day-night-'));
  t.after(() => rm(dir, { recursive:true, force:true, maxRetries:3 }));
  const gameDir = path.join(dir, 'game'), outputDir = path.join(dir, 'localized'), nativeWorkspaceDir = path.join(dir, 'workbench');
  await mkdir(path.join(nativeWorkspaceDir, 'technical'), {recursive:true});
  const archives = ['Cabin.pck','chapters/night.pck'], sourceFiles = {};
  const bindings = archives.map((archive, i) => ({
    archive, editable: `maps/scene_${i}.tscn`, original: 'maps/main.scn', binaryOverride:true,
  }));
  for (const archive of archives) {
    for (const folder of [gameDir, outputDir]) await mkdir(path.dirname(path.join(folder,archive)), {recursive:true});
    await writeFile(path.join(gameDir,archive), 'source ' + archive);
    sourceFiles[archive] = digest('source ' + archive);
    await writeFile(path.join(outputDir,archive), 'final ' + archive);
  }
  const metadata = {schema:'pinhao-native-source-v1',engine:'Godot',packed:true,root:'.',sourceFiles,
    archives:[archives[0]],nativeSource:nativeWorkspaceDir+'-native-source',
    godot:{directScenes:bindings,additionalArchives:[archives[1]]}};
  await writeFile(path.join(nativeWorkspaceDir,'technical/product-source.json'),JSON.stringify(metadata));
  const native = createNativeTools({worker:async (command, args) => {
    assert.equal(command,'native_godot_direct_scene');
    const {archive,editable} = args.binding;
    assert.equal(args.originalArchive,path.join(gameDir,archive));
    assert.equal(args.archive,path.join(outputDir,archive));
    const bytes = await readFile(args.archive);
    const target = path.join(args.outputDir,editable);
    await mkdir(path.dirname(target),{recursive:true});
    await writeFile(target,bytes);
    return {files:1, archiveHash:digest(bytes)};
  }});
  const options = {gameDir, outputDir, nativeWorkspaceDir, workDir:path.join(dir,'verify'), files:bindings.map(s=>s.editable)};
  const result = await native.resolveFinalView(options);
  try {
    for (const {archive,editable} of bindings) assert.equal(await readFile(path.join(result.sourceDir,editable),'utf8'),'final '+archive);
    assert.deepEqual(result.artifactFiles,archives);
  } finally {await result.release();}
  await writeFile(path.join(gameDir,archives[1]),'another edition');
  await assert.rejects(native.resolveFinalView(options),{code:'SOURCE_CHANGED'});
});

test('Yukar final readback requires the registered engine, original archive and published chapter', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-final-yukar-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const gameDir = path.join(root, 'game'), outputDir = path.join(root, 'product'), nativeWorkspaceDir = path.join(root, 'work');
  const source = path.join(root, 'chapter'), file = 'map/Island.sgr', archive = 'data.sgbpack';
  for (const dir of [gameDir, outputDir, path.join(source, 'map'), path.join(nativeWorkspaceDir, 'technical')]) {
    await mkdir(dir, { recursive: true });
  }
  const pythonPath = process.env.PINHAO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const worker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py') });
  const change = async (name, text) => {
    await writeFile(path.join(source, file), JSON.stringify({ text, next: 3 }));
    const zip = path.join(root, name + '.zip');
    await worker('native_repack', { inputDir: source, outputFile: zip, format: 'zip' });
    const bytes = await readFile(zip);
    bytes.write('YUKARPKG');
    return bytes;
  };
  const before = await change('original', 'North pier'), after = await change('final', '北码头');
  await writeFile(path.join(gameDir, archive), before);
  await writeFile(path.join(outputDir, archive), after);
  const metadata = { schema: 'pinhao-native-yukar-v1', root: '.', packed: true, engine: 'SMILE GAME BUILDER',
    nativeSource: source, archiveMembers: [file], archives: [archive], sourceFiles: { [archive]: digest(before) } };
  const setMetadata = info => writeFile(path.join(nativeWorkspaceDir, 'technical/product-source.json'), JSON.stringify(info));
  await setMetadata(metadata);
  let tamper = false;
  const native = createNativeTools({ worker: async (cmd, args, options) => {
    assert.equal(cmd, 'native_yukar_members');
    const result = await worker(cmd, args, options);
    if (tamper) await writeFile(path.join(outputDir, archive), before);
    return result;
  } });
  const resolve = (target = file) => native.resolveFinalView({ gameDir, outputDir, nativeWorkspaceDir, files: [target], workDir: path.join(root, 'readback') });
  const view = await resolve();
  assert.deepEqual(JSON.parse(await readFile(path.join(view.sourceDir, file))), { text: '北码头', next: 3 });
  assert.deepEqual(view.artifactHashes, { [archive]: digest(after) });
  await view.release();
  await assert.rejects(resolve('map/Unused.sgr'), { code: 'FORMAT_FINAL_VIEW_REQUIRED' });
  await setMetadata({ ...metadata, engine: 'RPG Developer Bakin' });
  await assert.rejects(resolve(), { code: 'FORMAT_FINAL_VIEW_REQUIRED' });
  await setMetadata(metadata);
  tamper = true;
  await assert.rejects(resolve(), { code: 'FORMAT_SOURCE_STALE' });
  await writeFile(path.join(gameDir, archive), after);
  await assert.rejects(resolve(), { code: 'SOURCE_CHANGED' });
});

test('Godot final readback distinguishes retained compiled chapters from edited scenes and rejects stale evidence', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-final-compiled-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const gameDir = path.join(root, 'game'), outputDir = path.join(root, 'product');
  const nativeWorkspaceDir = path.join(root, 'work'), nativeSource = path.join(root, 'work-native-source');
  for (const dir of [gameDir, outputDir, path.join(nativeSource, 'chapter'), path.join(nativeWorkspaceDir, 'technical')]) await mkdir(dir, { recursive: true });
  const scenes = ['tower', 'ferry'].map(name => {
    const member = 'chapter/' + name + '.tscn', target = '.godot/exported/' + name + '.scn';
    const raw = Buffer.from('[remap]\npath="res://' + target + '"\n'), binary = Buffer.from('RSRC-' + name);
    const recovered = Buffer.from('[gd_scene format=3]\n[node name="' + name + '" type="Label"]\ntext = "Original"\n');
    return { member, target, raw, binary, recovered, remap: member + '.remap' };
  });
  const [tower, ferry] = scenes, chinese = Buffer.from(ferry.recovered.toString().replace('Original', '渡口'));
  const main = pck([['project.godot', Buffer.from('config_version=5')]]), archive = 'episode.pck';
  const media = ['music.bin', Buffer.alloc(1024 * 1024, 11)];
  const original = pck([...scenes.flatMap(s => [[s.remap, s.raw], [s.target, s.binary]]), media]);
  const final = [[tower.remap, tower.raw], [tower.target, tower.binary], [ferry.member, chinese], [ferry.target, ferry.binary], media];
  for (const dir of [gameDir, outputDir]) await writeFile(path.join(dir, 'game.pck'), main);
  await writeFile(path.join(gameDir, archive), original);
  const product = path.join(outputDir, archive);
  await writeFile(product, pck(final));
  for (const s of scenes) await writeFile(path.join(nativeSource, s.member), s.recovered);
  const files = scenes.map(s => s.member);
  const chapterRemaps = { [archive]: Object.fromEntries(scenes.map(s => [s.member, { target: s.target, remapSha256: digest(s.raw),
    targetSha256: digest(s.binary), sourceSha256: digest(s.recovered) }])) };
  const metadata = { schema: 'pinhao-native-source-v1', engine: 'Godot', root: '.', packed: true, nativeSource,
    archives: ['game.pck'], sourceFiles: { 'game.pck': digest(main), [archive]: digest(original) },
    godot: { additionalArchives: [archive], chapterPacks: { [archive]: files }, chapterRemaps } };
  await writeFile(path.join(nativeWorkspaceDir, 'technical/product-source.json'), JSON.stringify(metadata));
  const bundled = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundled).then(() => bundled, () => process.platform === 'win32' ? 'python' : 'python3');
  const worker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'), timeoutMs: 30000 }), calls = [];
  const native = createNativeTools({ worker: (cmd, args, options) => { calls.push(args); return worker(cmd, args, options); } });
  const resolve = () => native.resolveFinalView({ gameDir, outputDir, nativeWorkspaceDir, files, workDir: path.join(root, 'readback') });
  const view = await resolve();
  assert.deepEqual(await readFile(path.join(view.sourceDir, tower.member)), tower.recovered);
  assert.deepEqual(await readFile(path.join(view.sourceDir, ferry.member)), chinese);
  assert.deepEqual(view.artifactHashes, { [archive]: digest(pck(final)), 'game.pck': digest(main) });
  assert.equal(view.nativeMetadataRef.sha256, digest(JSON.stringify(metadata)));
  assert.deepEqual(calls.map(call => call.indexOnly || call.files.sort()), [true, [tower.remap, tower.target, ferry.member].sort()]);
  await view.release();
  await writeFile(path.join(nativeSource, tower.member), 'Stale recovery');
  await assert.rejects(resolve(), { code: 'FORMAT_SOURCE_STALE' });
  await writeFile(path.join(nativeSource, tower.member), tower.recovered);
  for (const modified of [tower.remap, tower.target]) {
    await writeFile(product, pck(final.map(([name, bytes]) => [name, name === modified ? Buffer.from('Changed') : bytes])));
    await assert.rejects(resolve(), { code: 'FORMAT_SOURCE_STALE' });
  }
  await writeFile(product, pck([...final, [tower.member, tower.recovered]]));
  await assert.rejects(resolve(), { code: 'FORMAT_FINAL_VIEW_REQUIRED' });
  await writeFile(product, pck(final.filter(([name]) => name !== tower.target)));
  await assert.rejects(resolve(), { code: 'FORMAT_FINAL_VIEW_REQUIRED' });
  await writeFile(product, pck(final));
  const foreign = path.join(root, 'other-native-source');
  await mkdir(path.join(foreign, 'chapter'), { recursive: true });
  await writeFile(path.join(foreign, tower.member), tower.recovered);
  await writeFile(path.join(nativeWorkspaceDir, 'technical/product-source.json'), JSON.stringify({ ...metadata, nativeSource: foreign }));
  await assert.rejects(resolve(), { code: 'FORMAT_FINAL_VIEW_REQUIRED' });
});

for (const kind of ['godot_additional_packs', 'godot_direct_scene_unresolved']) test(
  `a Godot ${kind} diagnostic hands the exact original member to the assigned Agent`, { timeout: 30000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-pck-agent-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const original = path.join(root, 'original'), prepared = path.join(root, 'prepared'), work = path.join(root, 'work');
  for (const dir of [original, prepared, work]) await mkdir(dir);
  const direct = kind === 'godot_direct_scene_unresolved';
  const file = direct ? 'Cabin.pck' : 'chapters/story.pck';
  const member = direct ? 'maps/main.scn' : 'i18n/north/damaged.mo';
  const bytes = direct ? Buffer.from('RSRC\0scene in the original pack') : Buffer.from([0xde, 0x12, 0x04, 0x95, 0, 0xff]);
  await mkdir(path.join(original, 'chapters'));
  const similarlyNamed = Array.from({ length: 50 }, (_, i) => [`backup${i}/${member}`, Buffer.alloc(0)]);
  await writeFile(path.join(original, file), pck([['hall.gd', Buffer.from('extends Node')], ...similarlyNamed,
    [member + '.bak', Buffer.from('wrong member')], [member, bytes], ['i18n/missing.mo.bak', Buffer.from('another draft')]]));
  await writeFile(path.join(original, 'extra.pck'), pck([['episode.gd', Buffer.from('extends Node')]]));
  const issues = [
    { kind, file, category: 'extraction-failure', ...(direct ? { archiveFormat: 'pck' } : {}),
      message: direct ? 'Scene ownership requires review' : 'Damaged chapter catalogs', members: [member, 'i18n/missing.mo'], memberCount: 2 },
    { kind: 'godot_additional_packs', file: 'extra.pck', message: 'Chapter loading has not been verified' },
  ];
  const inventory = { unitCount: 1, reviewItems: issues };
  const coverage = await scanCoverage({ rootDir: original, sourceRoots: [prepared], inventory, scanCache: false });
  assert.equal(coverage.completeness, 'review-required');
  const jobs = planAdaptationJobs(coverage, { partition: true });
  assert.deepEqual(jobs.map(job => job.files), [[file], ['extra.pck']]);
  const [assignment] = jobs;
  const scoped = scopeAdaptationCoverage(coverage, assignment.files);
  assert.ok(scoped.needsAdaptation);
  const bundledPython = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundledPython).then(() => bundledPython, () => process.platform === 'win32' ? 'python' : 'python3');
  const worker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'), timeoutMs: 30000 });
  const native = createNativeTools({ worker });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), trustedTools: native.trustedTools });
  const session = adaptationTools({ project: { id: 'pck-chapters', engine: 'Godot', gameDir: original }, inventory,
    coverage: scoped, assignment, lab, gameDir: prepared, readDir: prepared, readRoots: [original], workspaceDir: work,
    state: { status: 'running', failures: {}, events: [] } });
  try {
    const run = call => session.tools[call.tool].execute(call.input);
    const page = await session.tools.inspect_coverage.execute({ limit: 1 });
    assert.equal(page.extractionIssueTotal, 1);
    const [issue] = page.extractionIssues;
    assert.equal(issue.file, file);
    assert.equal(issue.message, issues[0].message);
    assert.deepEqual(issue.members, [member, 'i18n/missing.mo']);
    assert.equal(issue.indexCall.input.args.at(-1), member);
    const context = await session.tools.inspect_context.execute({});
    assert.equal(context.coverage.extractionIssueTotal, 1);
    assert.equal(context.coverage.extractionIssues[0].message, issue.message);
    assert.deepEqual(context.coverage.extractionIssues[0].indexCall, issue.indexCall);
    const first = await run(issue.indexCall);
    assert.equal(first.members.length, 50);
    assert.equal(first.unpackCall, undefined);
    const index = await run(first.nextCall);
    assert.equal(index.error, undefined, JSON.stringify(index.error));
    assert.equal(index.format, 'pck');
    assert.ok(index.members.some(row => row.path === member));
    assert.deepEqual(index.unpackCall.input.args, [file, 'pck', '--files', JSON.stringify([member])]);
    const absent = await run(issue.memberIndexCalls[1]);
    assert.deepEqual(absent.members.map(row => row.path), ['i18n/missing.mo.bak']);
    assert.equal(absent.unpackCall, undefined);
    const selected = await run(index.unpackCall);
    assert.equal(selected.error, undefined, JSON.stringify(selected.error));
    assert.deepEqual(selected.members.map(row => row.path), [member]);
    assert.deepEqual(await readFile(path.join(work, selected.memberRoot, member)), bytes);
    const view = await run(selected.readCall);
    assert.equal(view.root, 'work');
    assert.deepEqual(Buffer.from(view.content, 'base64'), bytes);
    assert.equal(session.result(), undefined);
    assert.equal(session.coverage().needsAdaptation, true);
  } finally {
    await session.close();
    await session.flush();
  }
  const extra = jobs.find(job => job.files.includes('extra.pck'));
  const browsing = adaptationTools({ project: { id: 'pck-browse', engine: 'Godot', gameDir: original }, inventory,
    coverage: scopeAdaptationCoverage(coverage, extra.files), assignment: extra, lab, gameDir: prepared,
    readDir: prepared, readRoots: [original], workspaceDir: work, state: { status: 'running', failures: {}, events: [] } });
  try {
    const [issue] = (await browsing.tools.inspect_coverage.execute({})).extractionIssues;
    assert.deepEqual(issue.indexCall.input.args, ['extra.pck', 'pck']);
    const index = await browsing.tools.run_tool.execute(issue.indexCall.input);
    assert.deepEqual(index.unpackCall.input.args, ['extra.pck', 'pck', '--files', '["episode.gd"]']);
  } finally {
    await browsing.close();
    await browsing.flush();
  }
});

test('a direct scene offers archive inspection only for a diagnosed PCK in the readable original source', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-scene-carrier-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const prepared = path.join(root, 'prepared'), original = path.join(root, 'original'), work = path.join(root, 'work');
  for (const dir of [prepared, original, work]) await mkdir(dir);
  const member = 'maps/main.scn';
  const stored = pck([[member, Buffer.from('RSRC')]]);
  const embedded = Buffer.from(stored);
  embedded.writeUInt32LE(2, 20); // PCK payload offsets relative to the start of the embedded pack.
  const trailer = Buffer.alloc(12);
  trailer.writeBigUInt64LE(BigInt(embedded.length));
  trailer.write('GDPC', 8);
  await writeFile(path.join(original, 'Embedded.exe'), Buffer.concat([Buffer.from('MZ fixture'), embedded, trailer]));
  await writeFile(path.join(original, 'Launcher.exe'), 'MZ ordinary executable');
  await writeFile(path.join(original, 'Changed.pck'), 'renamed after import');
  await writeFile(path.join(prepared, 'OnlyInCopy.pck'), stored);
  const targets = [['Embedded.exe', 'pck'], ['Launcher.exe', undefined], ['Changed.pck', 'pck'],
    ['OnlyInCopy.pck', 'pck'], ['main.scn', undefined]];
  const coverage = { extractionIssues: targets.map(([file, archiveFormat]) => ({
    file, kind: 'godot_direct_scene_unresolved', archiveFormat, members: [member], category: 'extraction-failure' })) };
  const bundled = path.resolve('local/runtime/python/python.exe');
  const pythonPath = process.env.PINHAO_PYTHON ?? await access(bundled).then(() => bundled, () => process.platform === 'win32' ? 'python' : 'python3');
  const worker = productWorker({ pythonPath, workerPath: path.resolve('adapters/python/worker.py'), timeoutMs: 30000 });
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), trustedTools: createNativeTools({ worker }).trustedTools });
  const session = adaptationTools({ project: { id: 'direct-location', engine: 'Godot', gameDir: original },
    inventory: {}, coverage, gameDir: prepared, readDir: prepared, readRoots: [original], workspaceDir: work,
    state: { status: 'running', events: [], failures: {} }, lab });
  try {
    const page = await session.tools.inspect_coverage.execute({});
    assert.deepEqual(page.extractionIssues.filter(issue => issue.indexCall).map(issue => issue.file), ['Embedded.exe']);
    assert.deepEqual(page.extractionIssues[0].indexCall.input, { tool: 'native_archive_index', sourceIndex: 1,
      args: ['Embedded.exe', 'pck', '--contains', member] });
    const run = call => session.tools[call.tool].execute(call.input);
    const index = await run(page.extractionIssues[0].indexCall);
    const selected = await run(index.unpackCall);
    const readback = await run(selected.readCall);
    assert.deepEqual(Buffer.from(readback.content, 'base64'), Buffer.from('RSRC'));
  } finally {
    await session.close();
    await session.flush();
  }
});

test('real ASAR final view binds selected external member and releases only its own temporary directory',{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'pinhao-final-asar-'));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const original=path.join(root,'original'),outputDir=path.join(root,'product'),nativeWorkspaceDir=path.join(root,'native-work'),archive='resources/app.asar',sidecar=`${archive}.unpacked/data/story.json`,before='A complete external caption.',after='An updated external caption.';
  assert.equal(Buffer.byteLength(before),Buffer.byteLength(after));
  for(const dir of [path.dirname(path.join(original,sidecar)),path.dirname(path.join(outputDir,sidecar)),path.join(nativeWorkspaceDir,'technical')])await mkdir(dir,{recursive:true});
  const packed=asarWithSidecar();
  await writeFile(path.join(original,archive),packed);await writeFile(path.join(outputDir,archive),packed);await writeFile(path.join(original,sidecar),before);await writeFile(path.join(outputDir,sidecar),after);
  await writeFile(path.join(nativeWorkspaceDir,'technical/product-source.json'),JSON.stringify({schema:'pinhao-native-source-v1',engine:'TyranoScript',root:'resources/app',archiveFormat:'asar',packed:true,nativeSource:path.join(root,'native-source'),archives:[archive],sourceFiles:{[archive]:digest(packed),[sidecar]:digest(before)},archiveLayouts:{archive,members:[{file:'data/story.json',unpacked:true}]}}));
  const bundledPython=path.resolve('local/runtime/python/python.exe'),pythonPath=process.env.PINHAO_PYTHON??await access(bundledPython).then(()=>bundledPython,()=>process.platform==='win32'?'python':'python3');
  const worker=productWorker({pythonPath,workerPath:path.resolve('adapters/python/worker.py'),toolkitPath:path.resolve('kits/workbench-tutorial/toolkit'),dependencyDir:path.resolve('local/dependencies'),timeoutMs:60000});
  const native=createNativeTools({worker}),view=await native.resolveFinalView({gameDir:original,outputDir,nativeWorkspaceDir,files:['resources/app/data/story.json'],workDir:path.join(root,'readback')});
  assert.equal(await readFile(path.join(view.sourceDir,'resources/app/data/story.json'),'utf8'),after);
  assert.equal(view.artifactHashes[sidecar],digest(after));assert.ok(view.artifactFiles.includes(archive));
  await assert.rejects(access(path.join(view.sourceDir,'resources/app/media.bin')),{code:'ENOENT'});
  assert.equal((await view.release()).status,'released');await assert.rejects(access(view.temporaryReadbackDir),{code:'ENOENT'});
  assert.equal(await readFile(path.join(original,sidecar),'utf8'),before);
});
