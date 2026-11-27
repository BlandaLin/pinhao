import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { explicitLcfEngine, frozenLcfMode, lcfFamily, lcfFields, matchesLcfMode } from './lcf-version.mjs';
import { checkedPath, independentRoot } from '../technical/adaptation/paths.mjs';
import { detectZipFile } from '../technical/archive-discovery.mjs';
import { isPrivateGamePath } from './private-paths.mjs';
import { createEvidenceStore } from '../technical/adaptation/evidence.mjs';
import { unitFileMatches } from '../technical/adaptation/unit-location.mjs';
import { nativeWorkerError, registerNativeFailure } from '../technical/adaptation/native-failure.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
export const passedNativeRoundtrip = value => value?.valid !== false && value?.passed !== false
  && (value?.byteIdentical !== false || value?.nativeSemanticRoundtrip === true && value?.status === 'native_roundtrip_structurally_equal');
const fileHash = async (file, signal) => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
  return digest.digest('hex');
};
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const archiveReadFormats = ['zip', 'xp3', 'rgss', 'rgssad', 'rgss2a', 'rgss3a', 'pck', 'asar'];
const archiveWriteFormats = ['zip', 'xp3', 'rgss', 'rgssad', 'rgss3a', 'pck'];
const archiveToolVersion = 'pinhao-archive-tools-v4';
const zipMemberLimit = 16, zipFileBytes = 256 * 1024, zipTotalBytes = 1024 * 1024;
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fileVersion = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
const sameIdentity = (receipt, info) => receipt?.device === String(info.dev) && receipt?.inode === String(info.ino);
const sameArchivePath = (left, right) => path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right)) === '';
const zipSourceChanged = () => Object.assign(new Error('归档或成员回执与本次检查的原档不一致'), { code: 'ARCHIVE_SOURCE_CHANGED' });
const archiveMember = value => {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || value.includes(':')
      || value.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new Error('归档成员需要相对路径');
  return value.replaceAll('\\', '/');
};

function checkedZipMembers(rows) {
  const seen = new Set();
  let total = 0;
  return rows.map(row => {
    const file = archiveMember(row?.file), key = file.toLowerCase();
    if (file !== row.file || seen.has(key) || !Number.isSafeInteger(row.size) || row.size <= 0 || row.size > zipFileBytes
        || (total += row.size) > zipTotalBytes || typeof row.base64 !== 'string'
        || row.base64.length !== 4 * Math.ceil(row.size / 3) || !validSha(row.sha256)) throw zipSourceChanged();
    const bytes = Buffer.from(row.base64, 'base64');
    if (bytes.length !== row.size || hash(bytes) !== row.sha256) throw zipSourceChanged();
    seen.add(key);
    return { file, bytes };
  });
}
function archiveOptions(args, indexOnly = false) {
  if (!Array.isArray(args) || !args.length) throw new Error('需要归档相对路径');
  const result = { file: archiveMember(args[0]), offset: 0, limit: 50 };
  let start = 1;
  if (args[1] && !args[1].startsWith('--')) {
    if (!archiveReadFormats.includes(args[1])) throw new Error('归档格式无效');
    result.format = args[1]; start++;
  }
  const seen = new Set();
  for (let i = start; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!(indexOnly ? ['--offset', '--limit', '--contains'] : ['--files']).includes(key) || value === undefined || seen.has(key)) throw new Error('归档参数无效');
    seen.add(key);
    if (key === '--files') {
      const files = JSON.parse(value);
      if (!Array.isArray(files) || !files.length) throw new Error('归档成员选择不能为空');
      result.files = [...new Set(files.map(archiveMember))].sort();
      if (new Set(result.files.map(file => file.toLowerCase())).size !== result.files.length) throw new Error('归档成员在 Windows 上重名');
    } else if (key === '--contains') result.contains = value;
    else result[key.slice(2)] = Number(value);
  }
  if (!Number.isSafeInteger(result.offset) || result.offset < 0 || !Number.isSafeInteger(result.limit) || result.limit < 1 || result.limit > 100) throw new Error('归档分页范围无效');
  return result;
}
const validArchiveOptions = (args, indexOnly = false) => { try { archiveOptions(args, indexOnly); return true; } catch { return false; } };

async function releaseSuccessfulSample({ sampleDir, reviewDir, reviewRoot, signal }) {
  if (signal?.aborted) return { status: 'retained', reason: 'cancelled' };
  try {
    const entry = await lstat(sampleDir), currentRoot = await realpath(reviewDir), actual = await realpath(sampleDir);
    if (!entry.isDirectory() || entry.isSymbolicLink() || currentRoot !== reviewRoot || actual !== sampleDir
        || path.dirname(actual) !== reviewRoot || !/^s-[a-f0-9]{32}$/.test(path.basename(actual))) {
      return { status: 'retained', reason: 'ownership-unconfirmed' };
    }
    if (signal?.aborted) return { status: 'retained', reason: 'cancelled' };
    await rm(actual, { recursive: true, force: false, maxRetries: 3, retryDelay: 30 });
    return { status: 'released' };
  } catch (error) {
    return { status: 'retained', reason: 'cleanup-error', error: { code: error.code, message: String(error.message ?? error) } };
  }
}

export async function nativeWorkbenchIdentity(workspaceDir) {
  const root = await realpath(workspaceDir);
  let metadataHash;
  try { metadataHash = await fileHash(path.join(root, 'technical', 'product-source.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { workspaceDir: root, manifestHash: await fileHash(path.join(root, 'manifest.json')),
    ...(metadataHash ? { metadataHash } : {}) };
}

function pageOptions(args) {
  const result = { offset: 0, limit: 20 };
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index], value = args[index + 1];
    if (!['--offset', '--limit', '--file'].includes(name) || value === undefined || Object.hasOwn(result, name)) throw new Error('原生文字分页参数无效');
    result[name] = true;
    if (name === '--file') {
      if (path.isAbsolute(value) || value.includes(':') || value.split(/[\\/]/).includes('..')) throw new Error('原生资源使用相对文件名');
      result.file = value.replaceAll('\\', '/');
    } else result[name.slice(2)] = Number(value);
  }
  if (!Number.isSafeInteger(result.offset) || result.offset < 0 || !Number.isSafeInteger(result.limit) || result.limit < 1 || result.limit > 50) throw new Error('原生文字分页范围无效');
  return result;
}

function reviewOptions(args) {
  const options = {}, seen = new Set();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index], value = args[index + 1];
    if (!['--file', '--group', '--offset', '--limit'].includes(name) || value === undefined || seen.has(name)) throw new Error('原生对象检查参数无效');
    seen.add(name);
    if (name === '--file') {
      if (path.isAbsolute(value) || value.includes(':') || value.split(/[\\/]/).some(part => part === '..' || part === '.')) throw new Error('原生对象检查使用相对资源路径');
      options.file = value.replaceAll('\\', '/');
    } else if (name === '--group') options.groupId = value;
    else options[name.slice(2)] = Number(value);
  }
  if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)
      || options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 12)) throw new Error('原生对象检查分页范围无效');
  return options;
}

function reviewDecisions(args) {
  if (args.length !== 1) throw new Error('原生字段决定需要一份 JSON 记录');
  const parsed = JSON.parse(args[0]), decisions = Array.isArray(parsed) ? parsed : [parsed];
  const fieldKinds = new Set(['display_text', 'ui_text', 'localized_string', 'dialogue', 'speaker_name', 'description', 'message', 'paragraph', 'menu']);
  const validFields = fields => Array.isArray(fields) && fields.length <= 256 && fields.every(field => field && typeof field === 'object'
    && Object.keys(field).every(key => ['path', 'kind', 'displaySites'].includes(key)) && (field.kind === undefined || fieldKinds.has(field.kind))
    && (field.displaySites === undefined || Array.isArray(field.displaySites) && field.displaySites.every(site => typeof site === 'string' && site.trim().length > 0))
    && Array.isArray(field.path) && field.path.length >= 1 && field.path.length <= 64
    && field.path.every(step => typeof step === 'string' && step.length > 0 || Number.isSafeInteger(step) && step >= 0));
  if (!decisions.length || decisions.length > 50 || new Set(decisions.map(item => item?.groupId)).size !== decisions.length
    || decisions.some(item => !item || typeof item.groupId !== 'string' || !item.groupId
    || Object.keys(item).some(key => !['groupId', 'evidenceHash', 'disposition', 'fields', 'reason', 'file'].includes(key))
    || !/^[a-f0-9]{64}$/.test(item.evidenceHash) || !['display', 'non-display'].includes(item.disposition)
    || typeof item.reason !== 'string' || !item.reason.trim() || item.reason.length > 4000
    || item.file !== undefined && typeof item.file !== 'string'
    || item.fields !== undefined && !validFields(item.fields)
    || item.disposition === 'display' && (!Array.isArray(item.fields) || !item.fields.length)
    || item.disposition === 'non-display' && item.fields?.length)) throw new Error('原生字段决定需要当前组编号、证据摘要、显示字段和判定依据；每批至多50组、每组至多256个字段、字段路径至多64段、依据至多4000字');
  return decisions;
}

function sampleTranslation(unit) {
  const source = typeof unit?.source === 'string' ? unit.source : '';
  const leading = /^\s*/.exec(source)[0], trailing = /\s*$/.exec(source)[0];
  const body = source.slice(leading.length, source.length - trailing.length);
  return `${leading}译${body}${trailing}`;
}

/** Native codecs retain their full result on the host; the model receives a small handle. */
export function createNativeTools({ worker, lcfProjectFor = () => undefined }) {
  const cache = new Map();
  const sourceMetadata = new Map(), sourceBaselines = new Map(), materializedSources = new Map();
  const reviews = new Map();
  const archiveCatalogs = new Map();
  const zipDiscoveries = new Map();
  const reviewAnswers = new Map(), reviewWorkbenches = new Map();
  const seeded = new WeakSet();
  const call = async (command, input, signal) => {
    const result = await worker(command, input, { signal });
    if (result?.ok === false) throw nativeWorkerError(result.error);
    return result?.ok === true && Object.hasOwn(result, 'result') ? result.result : result;
  };
  const stamp = async file => {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('归档与已展开资源需要普通文件');
    return fileVersion(info);
  };
  const verifySource = async (file, expected) => {
    const version = await stamp(file), key = JSON.stringify([file, version, expected]);
    let baseline = sourceBaselines.get(key);
    if (!baseline) {
      baseline = (async () => {
        if (await fileHash(file) !== expected || await stamp(file) !== version) {
          throw Object.assign(new Error('原归档与提取基线不同，请重新提取'), { code: 'SOURCE_CHANGED' });
        }
      })();
      sourceBaselines.set(key, baseline);
      baseline.catch(() => sourceBaselines.delete(key));
    }
    await baseline;
    return version;
  };
  const materializeSource = async ({ gameDir, workspaceDir, files, signal }) => {
    const metadataFile = path.join(workspaceDir, 'technical', 'product-source.json');
    let version;
    try { version = await stamp(metadataFile); }
    catch (error) { if (error.code === 'ENOENT') return { archived: false, materialized: 0, sourceRoot: gameDir }; throw error; }
    let record = sourceMetadata.get(metadataFile);
    if (record?.version !== version) {
      record = { version, metadata: JSON.parse(await readFile(metadataFile, 'utf8')) };
      sourceMetadata.set(metadataFile, record);
    }
    const metadata = record.metadata;
    if (metadata.archiveFormat !== 'asar') return { archived: false, materialized: 0, sourceRoot: metadata.nativeSource ?? gameDir };
    if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== 'string' || !file
        || path.isAbsolute(file) || file.includes(':') || file.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))) throw new Error('归档成员需要相对文件路径');
    const archive = await checkedPath(gameDir, metadata.archiveLayouts.archive);
    const archiveVersion = await verifySource(archive, metadata.sourceFiles?.[metadata.archiveLayouts.archive]);
    let count = 0;
    for (const file of [...new Set(files)]) {
      signal?.throwIfAborted();
      const relative = file.replaceAll('\\', '/');
      const root = metadata.root.replaceAll('\\', '/').replace(/\/$/, '');
      if (!relative.startsWith(`${root}/`)) throw new Error('归档成员不在当前资源根目录中');
      const member = relative.slice(root.length + 1);
      const descriptor = metadata.archiveLayouts.members.find(row => row.file === member);
      if (!descriptor) throw new Error('归档成员未登记');
      const sourceVersion = descriptor.unpacked ? await verifySource(await checkedPath(`${archive}.unpacked`, member),
        metadata.sourceFiles?.[`${metadata.archiveLayouts.archive}.unpacked/${member}`]) : archiveVersion;
      const key = JSON.stringify([path.resolve(gameDir), path.resolve(workspaceDir), version, archiveVersion, sourceVersion, relative]);
      let current;
      try { current = await stamp(await checkedPath(metadata.nativeSource, relative)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const known = materializedSources.get(key);
      if (known?.promise) { await known.promise; count++; continue; }
      if (known?.version === current && current !== undefined) { count++; continue; }
      const pending = { promise: call('materialize_source', { gameDir, workspaceDir, files: [relative] }, signal) };
      materializedSources.set(key, pending);
      try {
        const result = await pending.promise;
        if (path.resolve(result.sourceRoot) !== path.resolve(metadata.nativeSource)) throw new Error('归档展开资源根目录不一致');
        pending.version = await stamp(await checkedPath(metadata.nativeSource, relative));
        delete pending.promise;
      } catch (error) { materializedSources.delete(key); throw error; }
      count++;
    }
    return { archived: true, materialized: count, sourceRoot: metadata.nativeSource };
  };
  const fileFor = workDir => path.join(workDir, 'host-native-result.json');
  const load = async ({ gameDir, workDir, projectId }) => {
    const key = path.resolve(workDir);
    let record = cache.get(key);
    if (!record) record = [...cache.entries()].filter(([root, candidate]) => seeded.has(candidate) && within(root, key))
      .sort(([left], [right]) => right.length - left.length)[0]?.[1];
    if (!record) {
      const saved = JSON.parse(await readFile(fileFor(key), 'utf8'));
      if (saved.format !== 'pinhao-native-result-1') throw new Error('原生提取记录格式无效');
      record = saved;
      cache.set(key, record);
    }
    if (record.gameDir !== await realpath(gameDir)) throw new Error('原生提取记录与当前资源不一致');
    if (!matchesLcfMode(lcfProjectFor(projectId), record.extraction)) throw Object.assign(new Error('LCF 暂存结果与当前版本选择不同，请重新提取'), { code: 'LCF_CACHE_MODE_CHANGED' });
    const workspace = await realpath(record.extraction.workspaceDir ?? record.extraction.workDir);
    if (!seeded.has(record) && !within(await realpath(workDir), workspace)) throw new Error('原生提取结果需要当前任务的独立工作台');
    const manifest = await readFile(path.join(workspace, 'manifest.json'));
    if (hash(manifest) !== record.manifestHash) throw new Error('原生提取清单已改变，请重新提取');
    for (const [file, expected] of Object.entries(record.sourceFiles ?? {})) {
      if (await fileHash(await checkedPath(gameDir, file)) !== expected) throw new Error('原生输入资源已改变，请重新建立技术任务');
    }
    return record;
  };
  const summary = record => ({ nativeResultId: record.id, engine: record.probe.engine,
    ...(record.probe.engine === lcfFamily ? lcfFields(record.extraction) : {}),
    unitCount: record.extraction.units.length, files: record.extraction.files,
    workspace: path.basename(record.extraction.workspaceDir ?? record.extraction.workDir),
    ...(record.nativeFailure ? { nativeFailure: record.nativeFailure } : {}),
    nextAction: 'native_inspect 分页检查文字；native_accept 执行原样回写并接入制作' });
  const accept = async input => {
    const record = await load(input);
    record.validation = undefined;
    const validation = await call('roundtrip', { workspaceDir: record.extraction.workspaceDir ?? record.extraction.workDir }, input.signal);
    if (!passedNativeRoundtrip(validation)) throw new Error('原生回写检查仍有待处理项');
    record.validation = validation;
    return record;
  };
  const indexArchive = async ({ gameDir, workDir, container, signal }) => {
    signal?.throwIfAborted();
    const archive = await checkedPath(gameDir, container.file);
    const version = await stamp(archive), key = JSON.stringify([archive, container.format ?? '']);
    const known = archiveCatalogs.get(key);
    const owner = path.resolve(workDir ?? gameDir);
    if (known?.version === version) { known.owners.add(owner); return known.catalog; }
    const catalog = await call('native_unpack', { archive, indexOnly: true, ...(container.format ? { format: container.format } : {}) }, signal);
    if (await stamp(archive) !== version) throw Object.assign(new Error('归档在读取目录时发生变化，请重新查看目录'), { code: 'SOURCE_CHANGED' });
    if (!Array.isArray(catalog.members) || !/^[a-f0-9]{64}$/.test(catalog.archiveHash)) throw new Error('归档目录缺少可信成员身份');
    archiveCatalogs.set(key, { version, catalog, owners: new Set([owner]) });
    return catalog;
  };
  const resolveArchive = async ({ gameDir, workDir, container, files, expectedArchiveHash, signal }) => {
    signal?.throwIfAborted();
    const archive = await checkedPath(gameDir, container.file), version = await stamp(archive);
    const selected = files === undefined ? undefined : archiveOptions([container.file, '--files', JSON.stringify(files)]).files;
    const archiveHash = await fileHash(archive, signal);
    if (expectedArchiveHash !== undefined && archiveHash !== expectedArchiveHash) throw zipSourceChanged();
    const sidecars = [];
    if ((container.format ?? path.extname(container.file).slice(1)) === 'asar') {
      const catalog = await indexArchive({ gameDir, workDir, container, signal });
      for (const entry of catalog.members.filter(row => row.unpacked && (!selected || selected.includes(row.path)))) {
        sidecars.push([entry.path, await stamp(await checkedPath(`${archive}.unpacked`, entry.path))]);
      }
    }
    const artifactId = `archive-${hash(JSON.stringify([archiveToolVersion, container.file, container.format ?? '', archiveHash, selected ?? null, sidecars])).slice(0, 40)}`;
    const outputDir = path.join(workDir, 'native-archives', artifactId);
    await mkdir(path.dirname(outputDir), { recursive: true });
    const unpacked = await call('native_unpack', { archive, outputDir, originalSha256: archiveHash,
      ...(container.format ? { format: container.format } : {}), ...(selected ? { files: selected } : {}) }, signal);
    if (unpacked.archiveHash !== archiveHash || await stamp(await checkedPath(gameDir, container.file)) !== version) throw zipSourceChanged();
    const format = unpacked.format === 'rgss' && unpacked.archiveVersion === 3 ? 'rgss3a' : unpacked.format ?? container.format;
    const sourceDir = await realpath(unpacked.outputDir ?? outputDir);
    signal?.throwIfAborted();
    return { ...unpacked, artifactId, archiveHash, sourceDir, container: { file: container.file, format } };
  };
  const repackArchive = async ({ gameDir, container, inputDir, outputFile, originalSha256, signal }) => {
    signal?.throwIfAborted();
    const originalArchive = await checkedPath(gameDir, container.file);
    if (container.format === 'zip' && originalSha256 !== undefined && !validSha(originalSha256)) throw zipSourceChanged();
    const result = await call('native_repack', { inputDir, outputFile, format: container.format, originalArchive, originalSha256 }, signal);
    signal?.throwIfAborted();
    if (container.format === 'zip' && originalSha256 !== undefined && result.originalSha256 !== originalSha256) throw zipSourceChanged();
    return result;
  };
  const readArchiveMembers = async (options, expectedHash, selected) => {
    const { gameDir, workDir, signal } = options;
    const scratch = await mkdtemp(path.join(await independentRoot(gameDir, workDir), 'members-'));
    try {
      const view = await resolveArchive({ ...options, workDir: scratch, files: selected.map(row => row.path), expectedArchiveHash: expectedHash });
      if (view.archiveHash !== expectedHash || !within(scratch, view.sourceDir)) throw new Error('归档成员视图与原版归档不一致');
      const extracted = new Map(view.members.map(row => [row.path, row]));
      const members = new Map();
      for (const row of selected) {
        signal?.throwIfAborted();
        const receipt = extracted.get(row.path);
        if (!receipt || row.size !== undefined && row.size !== receipt.size) throw new Error('归档成员大小与目录不一致');
        const file = await checkedPath(view.sourceDir, row.path);
        if ((await lstat(file)).size !== receipt.size) throw new Error('归档成员大小与提取回执不一致');
        const bytes = await readFile(file, { signal });
        if (bytes.length !== receipt.size || hash(bytes) !== receipt.sha256) throw new Error('归档成员内容与提取回执不一致');
        members.set(row.path, bytes);
      }
      return members;
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  const readVerifiedArchiveMembers = async ({ sourceView, files, ...options }) => {
    if (sourceView?.container?.format !== 'zip' || !/^[a-f0-9]{64}$/.test(sourceView.archiveHash)) throw new Error('记录复读需要已验证的 ZIP 载体');
    if (!files.length) return new Map();
    return readArchiveMembers({ ...options, container: sourceView.container }, sourceView.archiveHash, files.map(file => ({ path: file })));
  };
  const inspectZipMembers = async ({ gameDir, container, signal }, archive, info, parent) => {
    const requestId = randomUUID();
    const result = await call('native_zip_inspect', { archive, requestId }, signal);
    signal.throwIfAborted();
    const { receipt, archiveHash, members, truncated } = result;
    if (result.requestId !== requestId || !receipt || typeof receipt.canonicalPath !== 'string' || !path.isAbsolute(receipt.canonicalPath)
        || !sameArchivePath(archive, receipt.canonicalPath) || !sameIdentity(receipt.fileIdentity, info)
        || !sameIdentity(receipt.parentIdentity, parent) || receipt.size !== Number(info.size) || receipt.mtimeNs !== String(info.mtimeNs)
        || receipt.format !== 'zip' || receipt.toolVersion !== archiveToolVersion || !validSha(archiveHash)
        || receipt.archiveHash !== archiveHash || !['protected', 'snapshot'].includes(receipt.mode)
        || !Array.isArray(members) || members.length > zipMemberLimit || typeof truncated !== 'boolean'
        || receipt.digestBytes !== receipt.size * (receipt.mode === 'snapshot' && members.length ? 2 : 1)) throw zipSourceChanged();
    const verified = checkedZipMembers(members);
    const current = await realpath(await checkedPath(gameDir, container.file));
    if (!sameArchivePath(archive, current) || await stamp(current) !== fileVersion(info)
        || !sameIdentity(receipt.parentIdentity, await lstat(path.dirname(current), { bigint: true }))) throw zipSourceChanged();
    signal.throwIfAborted();
    return { archiveHash, members: verified, truncated };
  };
  const readZipJsonMembers = async ({ gameDir, workDir, container, expectedInfo, signal }) => {
    signal?.throwIfAborted();
    if (container.format && container.format !== 'zip' || isPrivateGamePath(container.file)) return null;
    const archive = await checkedPath(gameDir, container.file);
    const info = await lstat(archive, { bigint: true });
    if (!info.isFile() || !sameArchivePath(archive, await realpath(archive))) throw zipSourceChanged();
    if (expectedInfo) {
      const current = await lstat(archive);
      if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(field => current[field] !== expectedInfo[field])) throw zipSourceChanged();
    } else if (!await detectZipFile(container.file, archive, Number(info.size))) return null;
    const parent = await lstat(path.dirname(archive), { bigint: true });
    signal?.throwIfAborted();
    const key = JSON.stringify([archive, fileVersion(info), String(parent.dev), String(parent.ino), path.resolve(workDir ?? gameDir)]);
    let shared = zipDiscoveries.get(key);
    if (!shared || shared.controller.signal.aborted) {
      shared = { controller: new AbortController(), readers: 0 };
      zipDiscoveries.set(key, shared);
      const options = { gameDir, container, signal: shared.controller.signal };
      shared.result = inspectZipMembers(options, archive, info, parent).finally(() => {
        if (zipDiscoveries.get(key) === shared) zipDiscoveries.delete(key);
      });
    }
    shared.readers++;
    let cancel;
    try {
      const cancelled = signal && new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
      const result = await (cancelled ? Promise.race([shared.result, cancelled]) : shared.result);
      signal?.throwIfAborted();
      return shared.readers === 1 ? result : { ...result, members: result.members.map(row => ({ ...row, bytes: Buffer.from(row.bytes) })) };
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
      if (--shared.readers === 0 && signal?.aborted) {
        shared.controller.abort(signal.reason);
        // The worker settles after the process closes, including its Windows source handle.
        await shared.result.catch(() => {});
      }
    }
  };
  const resolveFinalView = async ({gameDir,outputDir,nativeWorkspaceDir,files,workDir,signal,rgssDelivery}) => {
    const pending = message => Object.assign(new Error(message),{code:'FORMAT_FINAL_VIEW_REQUIRED'});
    const stale = message => Object.assign(new Error(message), { code: 'FORMAT_SOURCE_STALE' });
    if(!nativeWorkspaceDir||!Array.isArray(files)||!files.length)throw pending('缺少原生工作台的容器来源和最终成员范围');
    let metadataBytes;
    try{metadataBytes=await readFile(await checkedPath(nativeWorkspaceDir,'technical/product-source.json'));}
    catch(error){if(error.code==='ENOENT')throw pending('原生工作台没有可核对的容器来源记录');throw error;}
    const metadata=JSON.parse(metadataBytes),metadataHash=hash(metadataBytes);
    const yukar = metadata.schema === 'pinhao-native-yukar-v1';
    if (!metadata.nativeSource || !Array.isArray(metadata.archives) || !metadata.sourceFiles
        || !yukar && (metadata.schema !== 'pinhao-native-source-v1' || metadata.packed !== true || !metadata.archives.length)) {
      throw pending('原生容器来源记录不完整，不能猜测最终成员位置');
    }
    const relative = value => {if(typeof value!=='string'||!value||path.isAbsolute(value)||value.includes(':')||value.split(/[\\/]/).some(part=>!part||part==='.'||part==='..'))throw pending('原生成员或容器定位无效');return value.replaceAll('\\','/');};
    const archives=metadata.archives.map(relative),root=metadata.root==='.'||!metadata.root?'':relative(metadata.root),requested=[...new Set(files.map(relative))].sort();
    const kindOf=file=>({godot:'pck','nwjs-zip':'zip',rgssad:'rgss',rgss2a:'rgss',rgss3a:'rgss'}[metadata.archiveFormat]??metadata.archiveFormat??(metadata.engine==='Godot'&&metadata.godot?'pck':({rgssad:'rgss',rgss2a:'rgss',rgss3a:'rgss'}[path.extname(file).slice(1).toLowerCase()]??path.extname(file).slice(1).toLowerCase())));
    let yukarMembers, yukarPrefix;
    if (yukar) {
      const names = { 'SMILE GAME BUILDER': ['data.sgbpack'], 'RPG Developer Bakin': ['data.rbpack','data/data.rbpack'] }[metadata.engine];
      if (!names || root || !Array.isArray(metadata.archiveMembers) || typeof metadata.packed !== 'boolean'
          || (metadata.packed ? archives.length !== 1 || !names.includes(archives[0]) : archives.length !== 0 || metadata.archiveMembers.length)) {
        throw pending('该章节缺少与引擎匹配的资源包来源');
      }
      yukarMembers = new Set(metadata.archiveMembers);
      yukarPrefix = archives[0]?.slice(0, archives[0].lastIndexOf('/') + 1) ?? '';
    } else if(archives.some(file=>!['pck','zip','xp3','rgss','asar'].includes(kindOf(file))))throw pending('该原生容器还没有已登记的最终成员读取器');
    const chapterOwners = new Map();
    if (metadata.engine === 'Godot' && metadata.godot?.chapterPacks) {
      for (const [archive, members] of Object.entries(metadata.godot.chapterPacks)) {
        if (archive !== relative(archive) || !metadata.godot.additionalArchives?.includes(archive)
            || archives.includes(archive) || !Array.isArray(members)) throw pending('章节包的来源记录无效');
        for (const member of members) {
          if (member !== relative(member) || chapterOwners.has(member)) throw pending('章节成员的归属不唯一');
          chapterOwners.set(member, archive);
        }
      }
    }
    const directScenes = new Map();
    if (metadata.engine === 'Godot') {
      for (const scene of metadata.godot?.directScenes ?? []) {
        const file = relative(scene.editable), archive = relative(scene.archive);
        if (directScenes.has(file) || chapterOwners.has(file)
            || !archives.includes(archive) && !metadata.godot.additionalArchives?.includes(archive)) {
          throw pending('二进制场景未能唯一对应到原版资源包');
        }
        directScenes.set(file, scene);
      }
    }
    const verifyArchive = async archive => {
      if(!/^[a-f0-9]{64}$/.test(metadata.sourceFiles[archive]??''))throw pending('原生容器缺少已验证的原版摘要');
      await verifySource(await checkedPath(gameDir,archive),metadata.sourceFiles[archive]);
    };
    for(const archive of archives) await verifyArchive(archive);
    const rgss = metadata.rgssArchive, looseRgss = rgssDelivery === 'loose';
    if (rgss || looseRgss) {
      if (metadata.rgssArchiveVersion !== 3 || metadata.archiveFormat !== 'rgss3a' || archives.length !== 1 ||
          rgss?.file !== archives[0] || rgss.sha256 !== metadata.sourceFiles[rgss.file] || !Array.isArray(rgss.members)) {
        throw pending('RGSS3A 最终成员缺少已核对的原包和来源记录');
      }
      if (looseRgss) {
        try { await checkedPath(outputDir, rgss.file); throw stale('松散交付中仍有 RGSS3A 容器'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    const rgssMembers = new Map((rgss?.members ?? []).map(member => [member.file, member]));
    const grouped=new Map(),loose=[],artifactFiles=new Set(looseRgss ? [] : archives);
    for(const file of requested){
      if (yukarMembers?.has(file)) {
        if (!file.startsWith(yukarPrefix)) throw pending('章节成员不属于已登记的原生包');
        const archive = archives[0], group = grouped.get(archive) ?? [];
        group.push({ file, member: relative(file.slice(yukarPrefix.length)) });
        grouped.set(archive, group);
        continue;
      }
      const member=root?(file.startsWith(`${root}/`)?file.slice(root.length+1):null):file;
      if (rgssMembers.has(member)) {
        const owner = rgssMembers.get(member);
        if (looseRgss) { loose.push(file); artifactFiles.add(file); continue; }
        if (!['archive', 'shadowed-script'].includes(owner.origin)) throw pending('RGSS3A 成品成员与松散来源有冲突');
        const group = grouped.get(rgss.file) ?? [];
        group.push({ file, member }); grouped.set(rgss.file, group);
        continue;
      }
      const chapter = directScenes.get(member)?.archive ?? chapterOwners.get(member);
      if(!chapter&&Object.hasOwn(metadata.sourceFiles,file)&&!archives.includes(file)){
        await verifySource(await checkedPath(gameDir,file),metadata.sourceFiles[file]);loose.push(file);artifactFiles.add(file);continue;
      }
      if (rgss) throw pending('RGSS3A 资源未登记在原包或松散文件清单中');
      if (yukar) throw pending('该章节文件未登记在原版资源清单中');
      if(!member)throw pending('待验证成员不在已登记的资源根目录中');
      let archive;
      if (chapter) {
        archive = chapter;
        if (!artifactFiles.has(archive)) await verifyArchive(archive);
        artifactFiles.add(archive);
      } else if(metadata.archiveFormat==='xp3'&&Array.isArray(metadata.archiveLayouts)){
        for(const layout of metadata.archiveLayouts)if(layout.active!==false&&Array.isArray(layout.members)&&layout.members.includes(member)&&archives.includes(layout.file))archive=layout.file;
      }else if(archives.length===1)archive=archives[0];
      if(!archive)throw pending('多个原生容器之间缺少当前成员的已验证装载归属');
      const group=grouped.get(archive)??[];group.push({file,member});grouped.set(archive,group);
      if(kindOf(archive)==='asar'){
        const descriptor=metadata.archiveLayouts?.members?.find(row=>row.file===member);
        if(!descriptor)throw pending('ASAR成员不在宿主登记的索引中');
        if(descriptor.unpacked)artifactFiles.add(`${archive}.unpacked/${member}`);
      }
    }
    const artifactHashes=Object.fromEntries(await Promise.all([...artifactFiles].sort().map(async file=>[file,await fileHash(await checkedPath(outputDir,file))])));
    await mkdir(workDir,{recursive:true});const reviewRoot=await realpath(workDir),attemptRoot=path.join(reviewRoot,`s-${randomUUID().replaceAll('-','')}`),sourceDir=path.join(attemptRoot,'view'),groupsDir=path.join(attemptRoot,'members');
    await mkdir(sourceDir,{recursive:true});
    const publish=async(file,input,expected)=>{
      const target=await checkedPath(sourceDir,file,{write:true});await mkdir(path.dirname(target),{recursive:true});
      try{if(await fileHash(target)!==await fileHash(input))throw Object.assign(new Error('已验证的最终成员副本发生变化'),{code:'FORMAT_SOURCE_STALE'});}
      catch(error){if(error.code!=='ENOENT')throw error;await copyFile(input,target);}
      if (expected && await fileHash(target) !== expected) throw stale('章节场景的恢复文本与提取时不同');
    };
    for(const file of loose)await publish(file,await checkedPath(outputDir,file));
    for(const [archive,rows] of grouped){
      signal?.throwIfAborted();const target=path.join(groupsDir,hash(archive).slice(0,24));
      for (const { file, member } of rows.filter(row => directScenes.has(row.member))) {
        const directory = target + '-scene-' + hash(member).slice(0,24);
        const result = await call('native_godot_direct_scene', {
          archive: await checkedPath(outputDir, archive), originalArchive: await checkedPath(gameDir, archive),
          outputDir: directory, binding: directScenes.get(member),
        }, signal);
        if (result.archiveHash !== artifactHashes[archive] || result.files !== 1) throw stale('成品场景核对期间资源包发生变化');
        await publish(file, await checkedPath(directory, member));
      }
      const ordinaryRows = rows.filter(row => !directScenes.has(row.member));
      if (!ordinaryRows.length) continue;
      const members = new Set(ordinaryRows.map(row => row.member)), retained = new Map();
      const bindings = metadata.godot?.chapterRemaps?.[archive];
      const scenes = ordinaryRows.filter(({ member }) => chapterOwners.get(member) === archive && bindings && Object.hasOwn(bindings, member));
      if (scenes.length) {
        const catalog = await indexArchive({ gameDir: outputDir, workDir, container: { file: archive, format: 'pck' }, signal });
        if (catalog.archiveHash !== artifactHashes[archive]) throw stale('章节包在读取最终目录时已变化');
        const listed = new Set(catalog.members.map(row => row.path));
        for (const { member } of scenes) {
          const binding = bindings[member], remap = member + '.remap';
          if (!member.endsWith('.tscn') || !binding || binding.target !== relative(binding.target) || !binding.target.endsWith('.scn')
              || ![binding.remapSha256, binding.targetSha256, binding.sourceSha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
            throw pending('章节场景缺少已验证的编译和恢复记录');
          }
          if (listed.has(member) === listed.has(remap)) throw pending('无法唯一确定最终章节加载的场景');
          if (listed.has(remap)) {
            if (!listed.has(binding.target)) throw pending('最终章节缺少映射指向的编译场景');
            members.delete(member);
            members.add(remap);
            members.add(binding.target);
            retained.set(member, binding);
          }
        }
      }
      const result=await call(yukar ? 'native_yukar_members' : 'native_unpack',{archive:await checkedPath(outputDir,archive),outputDir:target,format:kindOf(archive),files:[...members]},signal);
      if(result.archiveHash!==artifactHashes[archive]||result.files!==members.size)throw stale('最终容器成员回读与宿主范围不一致');
      const view = result.outputDir ?? target;
      for (const { file, member } of ordinaryRows) {
        const binding = retained.get(member);
        if (binding) {
          if (await fileHash(await checkedPath(view, member + '.remap')) !== binding.remapSha256
              || await fileHash(await checkedPath(view, binding.target)) !== binding.targetSha256) {
            throw stale('最终章节的映射或编译场景与提取时不同');
          }
          const workspace = path.resolve(nativeWorkspaceDir), recovered = workspace + '-native-source';
          if (!path.isAbsolute(metadata.nativeSource) || path.relative(recovered, metadata.nativeSource) !== '') {
            throw pending('章节场景的恢复目录与本次提取不符');
          }
          await publish(file, await checkedPath(recovered, member), binding.sourceSha256);
        } else {
          await publish(file, await checkedPath(view, member));
        }
      }
    }
    for(const [file,expected] of Object.entries(artifactHashes))if(await fileHash(await checkedPath(outputDir,file))!==expected)throw Object.assign(new Error('最终容器在成员验证期间发生变化'),{code:'FORMAT_SOURCE_STALE'});
    return{sourceDir,artifactDir:path.resolve(outputDir),artifactFiles:[...artifactFiles].sort(),artifactHashes,nativeMetadataRef:{workspaceDir:path.resolve(nativeWorkspaceDir),sha256:metadataHash},
      release:()=>releaseSuccessfulSample({sampleDir:attemptRoot,reviewDir:reviewRoot,reviewRoot,signal}),temporaryReadbackDir:attemptRoot};
  };
  const allocateReviewWorkbench = async ({ workDir, reviewDir, sample = false }) => {
    await mkdir(reviewDir, { recursive: true });
    const root = await realpath(reviewDir), workspaceDir = path.join(root, `${sample ? 's-' : ''}${randomUUID().replaceAll('-', '')}`);
    reviewWorkbenches.set(workspaceDir, { workspaceDir, root, workDir: path.resolve(workDir), status: 'pending' });
    return workspaceDir;
  };
  const finishReviewWorkbench = async ({ workspaceDir, evidenceDir, status, ...details }) => {
    const entry = reviewWorkbenches.get(workspaceDir);
    if (!entry) throw new Error('原生工作副本未登记');
    entry.status = status;
    if (details.stageHash) { entry.stageHash = details.stageHash; entry.stageFile = details.stageFile; }
    // Persist validation and failure evidence before any private generation is reclaimed.
    try {
      const saved = await createEvidenceStore(evidenceDir ?? entry.workDir).save(details,
        { tool: 'native_review_decide', kind: 'native-workbench-lifecycle' });
      entry.evidenceId = saved.evidenceId;
      delete entry.evidenceError;
    } catch (error) { entry.evidenceError = { code: error.code, message: String(error.message ?? error) }; }
  };
  const validateReviewReceipt = async (receipt, gameDir, signal) => {
    const workspaceDir = receipt.extraction.workspaceDir ?? receipt.extraction.workDir;
    if (JSON.stringify(await nativeWorkbenchIdentity(workspaceDir)) !== JSON.stringify(receipt.resultIdentity)) throw new Error('已验证的原生工作台已改变，请重新提交字段决定');
    let metadata;
    try { metadata = JSON.parse(await readFile(path.join(workspaceDir, 'technical', 'product-source.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const [file, expected] of Object.entries(metadata?.sourceFiles ?? {})) {
      if (await fileHash(await checkedPath(gameDir, file)) !== expected) throw new Error('原生输入资源已改变，请重新建立技术任务');
    }
    const validation = await call('roundtrip', { workspaceDir }, signal);
    if (!passedNativeRoundtrip(validation)) throw new Error('原生字段的无改动回写检查失败');
  };
  return {
    materializeSource,
    indexArchive,
    resolveArchive,
    readVerifiedArchiveMembers,
    readZipJsonMembers,
    repackArchive,
    resolveFinalView,
    allocateReviewWorkbench,
    finishReviewWorkbench,
    async restoreNativeReviews({ gameDir, workDir, projectDir, retained = [], signal }) {
      const receipts = [], failures = [], projectRoot = await realpath(projectDir), sourceRoot = await realpath(gameDir);
      for (const entry of retained) {
        if (entry.status !== 'verified' || !/^[a-f0-9]{64}$/.test(entry.stageHash ?? '')) continue;
        const registered = { ...entry, scopeDir: path.resolve(workDir) };
        reviewWorkbenches.set(entry.workspaceDir, registered);
        try {
          signal?.throwIfAborted();
          const workspaceDir = await realpath(entry.workspaceDir), info = await lstat(entry.workspaceDir);
          const reviewRoot = await realpath(path.join(projectRoot, 'nr')), owner = await realpath(entry.workDir);
          if (!info.isDirectory() || info.isSymbolicLink() || workspaceDir !== entry.workspaceDir || entry.root !== reviewRoot
              || path.dirname(reviewRoot) !== projectRoot || path.dirname(workspaceDir) !== reviewRoot || !/^[a-f0-9]{32}$/.test(path.basename(workspaceDir))
              || owner !== entry.workDir || !within(path.join(projectRoot, 'technical'), owner)) throw new Error('待接入候选的主机目录归属不一致');
          const readEvidence = async id => {
            if (!/^evidence-[a-f0-9]{64}$/.test(id ?? '')) throw new Error('待接入候选缺少有效证据编号');
            const record = JSON.parse(await readFile(await checkedPath(owner, `evidence/${id}.json`), 'utf8'));
            if (record.evidenceId !== id || `evidence-${hash(JSON.stringify(record.value))}` !== id) throw new Error('待接入候选的验证证据已改变');
            return record;
          };
          const proof = await readEvidence(entry.evidenceId), saved = proof.value;
          const stageFile = await checkedPath(workspaceDir, 'technical/pinhao-native-extraction.json'), stage = await readFile(stageFile);
          if (proof.metadata?.kind !== 'native-workbench-lifecycle' || saved.gameDir !== sourceRoot || saved.workDir !== owner
              || saved.stageFile !== stageFile || entry.stageFile !== stageFile || saved.stageHash !== entry.stageHash || hash(stage) !== entry.stageHash
              || saved.validation?.roundtrip !== 'passed' || !['passed', 'not-required'].includes(saved.validation?.sample)) throw new Error('待接入候选的任务、阶段文件或验证身份不一致');
          const { extraction } = JSON.parse(stage);
          if (!Array.isArray(extraction?.units) || (extraction.workspaceDir ?? extraction.workDir) !== workspaceDir
              || saved.resultIdentity?.workspaceDir !== workspaceDir || !saved.decisions?.length || saved.decisions.some(decision => !decision.file
                || !extraction.nativeReviewDecisions?.some(actual => hash(JSON.stringify(actual)) === hash(JSON.stringify(decision))))) throw new Error('待接入候选缺少完整文字定位或已验证决定');
          const validation = structuredClone(saved.validation);
          if (validation.sample === 'passed') {
            const sample = await readEvidence(validation.sampleDetails?.evidenceId);
            if (sample.metadata?.kind !== 'native-sample-validation' || hash(JSON.stringify(sample.value.units)) !== hash(JSON.stringify(validation.sampleDetails.units))) throw new Error('待接入候选的小样验证证据不一致');
            validation.sampleDetails.report = sample.value.report;
          }
          const receipt = { id: saved.receiptId, gameDir: sourceRoot, workDir: owner, baseline: saved.baseline, extraction,
            resultIdentity: saved.resultIdentity, decisions: saved.decisions, files: [...new Set(saved.decisions.map(item => item.file))], validation,
            releaseScope: path.resolve(workDir) };
          if (!/^native-review-/.test(receipt.id ?? '') || !receipt.baseline) throw new Error('待接入候选缺少主机签发的原生记录');
          await validateReviewReceipt(receipt, gameDir, signal);
          reviews.set(receipt.id, receipt); receipts.push({ id: receipt.id, workDir: owner });
        } catch (error) {
          if (signal?.aborted) throw error;
          registered.status = 'invalid'; registered.restoreError = { code: error.code ?? 'NATIVE_REVIEW_RESTORE_INVALID', message: String(error.message ?? error) };
          failures.push({ workspaceDir: entry.workspaceDir, ...registered.restoreError });
        }
      }
      return { receipts, failures };
    },
    commitReviewWorkbenches({ workspaceDirs }) {
      for (const workspaceDir of workspaceDirs) {
        const entry = reviewWorkbenches.get(workspaceDir);
        if (entry?.status === 'verified') entry.status = 'committed';
      }
    },
    async settleReviewWorkbenches({ workDir, projectDir, keep = [], retained = [] }) {
      const scope = path.resolve(workDir), projectRoot = await realpath(projectDir);
      const allowedRoots = await Promise.all(['nr', 'nf'].map(async name => {
        try { const root = await realpath(path.join(projectRoot, name)); return path.dirname(root) === projectRoot ? root : undefined; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }));
      const entries = new Map(retained.map(entry => [entry.workspaceDir, entry]));
      for (const [file, entry] of reviewWorkbenches) if (within(scope, entry.scopeDir ?? entry.workDir) || entries.has(file)) entries.set(file, entry);
      const protectedPaths = keep.filter(Boolean).map(file => path.resolve(file));
      const failures = [...entries.values()].filter(entry => entry.status === 'failed').slice(-2);
      const preserved = new Set(failures.map(entry => entry.workspaceDir)), kept = [], results = [];
      for (const entry of entries.values()) {
        const file = entry.workspaceDir;
        if (['pending', 'verified', 'invalid'].includes(entry.status) || preserved.has(file)
            || protectedPaths.some(protectedPath => within(file, protectedPath) || within(protectedPath, file))) {
          kept.push(entry); continue;
        }
        let result;
        try {
          const info = await lstat(file), root = await realpath(entry.root), actual = await realpath(file);
          if (!info.isDirectory() || info.isSymbolicLink() || root !== entry.root || !allowedRoots.includes(root)
              || actual !== file || path.dirname(actual) !== root || !/^(s-)?[a-f0-9]{32}$/.test(path.basename(actual))
              || !entry.evidenceId || entry.evidenceError) result = { status: 'retained', reason: 'ownership-or-evidence-unconfirmed' };
          else {
            await rm(actual, { recursive: true, force: false, maxRetries: 3, retryDelay: 30 });
            result = { status: 'released' };
          }
        } catch (error) {
          result = error.code === 'ENOENT' ? { status: 'absent' }
            : { status: 'retained', reason: 'cleanup-error', error: { code: error.code, message: String(error.message ?? error) } };
        }
        results.push({ workspaceDir: file, ...result });
        if (result.status === 'retained') kept.push({ ...entry, cleanup: result });
        else reviewWorkbenches.delete(file);
      }
      return { retained: kept, results };
    },
    // Release only after the task and its concurrent tools have settled.
    release({ workDir } = {}) {
      const root = workDir === undefined ? undefined : path.resolve(workDir);
      for (const [key, entry] of archiveCatalogs) {
        for (const owner of entry.owners) if (root === undefined || within(root, owner)) entry.owners.delete(owner);
        if (!entry.owners.size) archiveCatalogs.delete(key);
      }
      for (const key of sourceMetadata.keys()) if (root === undefined || within(root, key)) sourceMetadata.delete(key);
      for (const key of materializedSources.keys()) if (root === undefined || within(root, JSON.parse(key)[1])) materializedSources.delete(key);
      if (root === undefined) sourceBaselines.clear();
      let released = 0;
      for (const [key, record] of cache) {
        if (root !== undefined && !within(root, key)) continue;
        seeded.delete(record);
        cache.delete(key);
        released++;
      }
      for (const [key, receipt] of reviews) if (root === undefined || within(root, receipt.releaseScope ?? receipt.workDir)) reviews.delete(key);
      for (const [key, answer] of reviewAnswers) if (root === undefined || within(root, answer.workDir)) reviewAnswers.delete(key);
      for (const [key, entry] of reviewWorkbenches) if (root === undefined || within(root, entry.scopeDir ?? entry.workDir)) reviewWorkbenches.delete(key);
      return released;
    },
    async seed({ gameDir, workDir, extraction, probe, reviewDir }) {
      const workspace = extraction.workspaceDir ?? extraction.workDir;
      if (probe?.engine === lcfFamily) {
        const frozen = await frozenLcfMode(workspace);
        if (extraction.lcfEngine !== undefined && extraction.lcfEngine !== frozen.lcfEngine) throw new Error('LCF 暂存结果与工作台冻结记录冲突，请另建工程提取核对');
        extraction = { ...extraction, ...frozen };
      }
      const manifestHash = hash(await readFile(path.join(workspace, 'manifest.json')));
      const record = { format: 'pinhao-native-result-1', id: `native-${randomUUID()}`,
        gameDir: await realpath(gameDir), extraction, probe, manifestHash,
        ...(reviewDir ? { reviewDir: path.resolve(reviewDir) } : {}) };
      seeded.add(record);
      cache.set(path.resolve(workDir), record);
    },
    trustedTools: {
      native_archive_index: { version: archiveToolVersion, description: '只读归档成员目录，不展开媒体；分页查看成员大小、可落盘状态及实际重包能力，随后用 native_unpack --files 选择成员', argsHint: '["data.xp3","xp3","--contains",".ks","--offset","0","--limit","50"]；格式可省略', validateArgs: args => validArchiveOptions(args, true),
        capabilities: { protocol: 1, operation: 'index', formats: archiveReadFormats, materializesFiles: false }, timeoutMs: 900000,
        execute: async ({ args, ...input }) => {
          const query = archiveOptions(args, true), catalog = await indexArchive({ ...input, container: query });
          const rows = query.contains ? catalog.members.filter(row => row.path.toLowerCase().includes(query.contains.toLowerCase())) : catalog.members;
          const members = rows.slice(query.offset, query.offset + query.limit);
          return { ...catalog, members, total: rows.length, offset: query.offset, limit: query.limit,
            nextOffset: query.offset + members.length < rows.length ? query.offset + members.length : null,
            filter: query.contains ?? null, nextAction: 'native_unpack --files 读取选中成员；重包必须引用同一原档' };
        } },
      native_unpack: { version: archiveToolVersion, description: '解包归档或指定成员，返回已落盘成员、opaqueMembers和完整性；未选择成员保留在原档，同输入及相同选择复用工件。ASAR只读展开，RGSS支持v1和带原包身份的RGSS3A v3', argsHint: '["data.xp3","xp3","--files","[\"scenario/a.ks\"]"]；格式和--files可省略，先用native_archive_index查看目录', validateArgs: args => validArchiveOptions(args),
        capabilities: { protocol: 1, operation: 'unpack', formats: archiveReadFormats, results: ['archive-members-v1', 'utf8-span', 'json-pointer'], preservesMembers: true, selection: true }, timeoutMs: 900000,
        execute: async ({ args, ...input }) => {
          const query = archiveOptions(args), artifact = await resolveArchive({ ...input, container: query, files: query.files });
          return { artifactId: artifact.artifactId, format: artifact.format, archiveHash: artifact.archiveHash, memberRoot: path.relative(input.workDir, artifact.sourceDir).replaceAll(path.sep, '/'),
            members: artifact.members, opaqueMembers: artifact.opaqueMembers ?? [], archiveMembers: artifact.archiveMembers,
            selectedFiles: artifact.selectedFiles ?? null, completeFilesystemView: artifact.completeFilesystemView,
            unselectedMembers: artifact.unselectedMembers, capabilities: artifact.capabilities, reused: artifact.reused };
        } },
      native_repack: { version: archiveToolVersion, description: '将修改覆盖层与同一原归档合并，保留所有未展开/未改成员并逐成员回读；ASAR不支持原格式重包，RGSS3A只替换已登记原包成员，PCK需要固定工具', argsHint: '["native-archives/archive-id","output/data.xp3","xp3","data.xp3"]', validateArgs: args => args.length === 4 && archiveWriteFormats.includes(args[2]),
        capabilities: { protocol: 1, operation: 'repack', formats: archiveWriteFormats, preservesMembers: true, memberReadback: true }, timeoutMs: 900000,
        execute: async ({ args, gameDir, workDir, signal }) => {
          const inputDir = await checkedPath(workDir, args[0], { directory: true });
          const outputFile = await checkedPath(workDir, args[1], { write: true });
          await mkdir(path.dirname(outputFile), { recursive: true });
          const result = await repackArchive({ gameDir, inputDir, outputFile, container: { format: args[2], file: args[3] }, signal });
          return { ...result, outputFile: args[1] };
        } },
      native_probe: { projectScoped: true, description: '查看已核对原生阶段的引擎与能力；没有原生阶段时才识别当前输入，probeSource说明来源', argsHint: '[]', validateArgs: args => args.length === 0,
        execute: async ({ gameDir, workDir, signal, projectId }) => {
          signal?.throwIfAborted();
          if (workDir) {
            try {
              const record = await load({ gameDir, workDir, projectId });
              signal?.throwIfAborted();
              if (record.probe) return { ...record.probe, probeSource: 'native-stage', nativeResultId: record.id };
            } catch (error) {
              const key = path.resolve(workDir);
              const known = [...cache].some(([root, record]) => root === key || seeded.has(record) && within(root, key));
              if (error.code !== 'LCF_CACHE_MODE_CHANGED' && (error.code !== 'ENOENT' || known)) throw error;
            }
          }
          return { ...await call('probe', { gameDir }, signal), probeSource: 'current-input' };
        } },
      native_extract: { projectScoped: true, description: '完整原生提取并保存主机结果，返回结果编号与数量', argsHint: '[]；按文件查看使用 native_inspect', validateArgs: args => args.length === 0,
        timeoutMs: 900000,
        execute: async ({ gameDir, workDir, signal, projectId }) => {
          try { return { ...summary(await load({ gameDir, workDir, projectId })), reused: true }; }
          catch (error) { if (!['ENOENT', 'LCF_CACHE_MODE_CHANGED'].includes(error.code)) throw error; }
          const probe = await call('probe', { gameDir }, signal);
          const project = lcfProjectFor(projectId);
          if (project?.engine === lcfFamily && probe.engine !== lcfFamily) throw new Error('当前技术资源与 LCF 工程不匹配，请核对原生数据库');
          const selected = probe.engine === lcfFamily ? explicitLcfEngine(project) : undefined;
          const workspaceDir = path.join(workDir, 'native-workbench', randomUUID());
          await mkdir(path.dirname(workspaceDir), { recursive: true });
          let extraction;
          try { extraction = await call('extract', { gameDir, workspaceDir, allowEmpty: true,
            ...(selected ? { lcfEngine: selected } : {}),
            nativeRecoveryCacheDir: path.join(workDir, 'native-recovery-cache') }, signal); }
          catch (error) {
            error.nativeFailure = await registerNativeFailure({ error, workspaceDir, projectDir: workDir });
            throw error;
          }
          if (!Array.isArray(extraction.units)) throw new Error('原生工具需要返回文字单元');
          if (!matchesLcfMode(project, extraction)) throw new Error('重新提取的 LCF 版本与工程记录冲突，请另建工程提取核对');
          const manifestHash = hash(await readFile(path.join(extraction.workspaceDir ?? extraction.workDir, 'manifest.json')));
          let sourceFiles = {};
          try { sourceFiles = JSON.parse(await readFile(path.join(extraction.workspaceDir ?? extraction.workDir, 'technical', 'product-source.json'), 'utf8')).sourceFiles ?? {}; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const nativeFailure = extraction.nativeAttempt ? await registerNativeFailure({
            error: { code: 'NATIVE_PARTIAL_EVIDENCE', message: 'Native recovery evidence retained', ...extraction.nativeAttempt }, workspaceDir, projectDir: workDir,
          }) : undefined;
          const record = { format: 'pinhao-native-result-1', id: `native-${randomUUID()}`, gameDir: await realpath(gameDir), probe, extraction, manifestHash, sourceFiles,
            ...(nativeFailure ? { nativeFailure } : {}) };
          const temporary = `${fileFor(workDir)}.${randomUUID()}.tmp`;
          await writeFile(temporary, JSON.stringify(record), { flag: 'wx' });
          await rename(temporary, fileFor(workDir));
          cache.set(path.resolve(workDir), record);
          return summary(record);
        } },
      native_inspect: { projectScoped: true, description: '分页查看已提取的原生文字及定位', argsHint: '["--file","data/Map001.json","--offset","0","--limit","20"]；参数均可省略',
        validateArgs: args => { try { pageOptions(args); return true; } catch { return false; } },
        execute: async input => {
          const options = pageOptions(input.args), record = await load(input);
          const units = record.extraction.units.filter(unit => !options.file || unitFileMatches(unit, options.file));
          return { nativeResultId: record.id, total: units.length, offset: options.offset,
            nextOffset: options.offset + options.limit < units.length ? options.offset + options.limit : null,
            units: units.slice(options.offset, options.offset + options.limit).map(unit => ({ id: unit.legacyId ?? unit.id, kind: unit.kind,
              source: unit.source, tokens: unit.tokens, context: unit.context, file: unit.file,
              ...(unit.context?.carrier ? { carrier: unit.context.carrier } : {}) })),
            ...(options.file ? { filter: { file: options.file, meaning: 'matching-records-only' } } : {}) };
        } },
      native_review: { projectScoped: true, description: '按原生资源和组件类型分页检查待确认对象、字段结构与字符串样例，返回资源证据摘要', argsHint: '["--file","Game_Data/level0","--offset","0","--limit","6"]；--group 可查看指定类型组',
        timeoutMs: 900000,
        validateArgs: args => { try { reviewOptions(args); return true; } catch { return false; } },
        execute: async input => {
          const record = await load(input);
          return call('native_review', { workspaceDir: record.extraction.workspaceDir ?? record.extraction.workDir, ...reviewOptions(input.args) }, input.signal);
        } },
      native_review_decide: { projectScoped: true, description: '确认原生类型组的显示字段或非显示用途；主机重新核对源资源并完成原样往返与改文小样',
        argsHint: '["{\"groupId\":\"当前组编号\",\"evidenceHash\":\"当前证据摘要\",\"disposition\":\"display\",\"fields\":[{\"path\":[\"rows\",\"*\",\"text\"],\"kind\":\"message\"}],\"reason\":\"字段用于场景对白的依据\"}"]',
        timeoutMs: 900000,
        validateArgs: args => { try { reviewDecisions(args); return true; } catch { return false; } },
        execute: async input => {
          const record = await load(input), decisions = reviewDecisions(input.args);
          const baseline = await nativeWorkbenchIdentity(record.extraction.workspaceDir ?? record.extraction.workDir);
          const answerKey = hash(JSON.stringify([path.resolve(input.workDir), record.gameDir, baseline, decisions]));
          const answer = reviewAnswers.get(answerKey), previousReceipt = answer && reviews.get(answer.result.nativeReviewReceiptId);
          if (previousReceipt) {
            await validateReviewReceipt(previousReceipt, input.gameDir, input.signal);
            return { ...structuredClone(answer.result), reused: true };
          }
          const reviewDir = record.reviewDir ?? path.join(input.workDir, 'native-review');
          const outputDir = await allocateReviewWorkbench({ workDir: input.workDir, reviewDir });
          let sampleDir;
          try {
          const extraction = await call('native_adapt', { workspaceDir: record.extraction.workspaceDir ?? record.extraction.workDir, outputDir, decisions }, input.signal);
          if (!Array.isArray(extraction.units)) throw new Error('原生字段适配需要返回完整可回写工作台');
          const verifiedDecisions = decisions.map(decision => extraction.nativeReviewDecisions?.find(item => item.groupId === decision.groupId && item.evidenceHash === decision.evidenceHash));
          if (verifiedDecisions.some(item => !item?.file)) throw new Error('原生字段适配需要记录已核对的资源与决定');
          const workspaceDir = extraction.workspaceDir ?? extraction.workDir;
          if (await realpath(workspaceDir) !== outputDir) throw new Error('原生字段适配需要返回本次登记的独立工作台');
          const roundtrip = await call('roundtrip', { workspaceDir }, input.signal);
          if (roundtrip?.passed === false || roundtrip?.valid === false || roundtrip?.byteIdentical === false) throw new Error('原生字段的无改动回写检查失败');
          const previous = new Set(record.extraction.units.map(unit => unit.legacyId ?? unit.id));
          const additions = extraction.units.filter(unit => !previous.has(unit.legacyId ?? unit.id));
          const validation = { roundtrip: 'passed', sample: additions.length ? 'passed' : 'not-required', additionalUnits: additions.length };
          if (additions.length) {
            const reviewRoot = await realpath(reviewDir);
            sampleDir = await allocateReviewWorkbench({ workDir: input.workDir, reviewDir, sample: true });
            const manifest = JSON.parse(await readFile(path.join(workspaceDir, 'manifest.json'), 'utf8'));
            const idOf = unit => unit.legacyId ?? unit.id, seeds = additions.slice(0, 3);
            const selected = new Set(seeds.map(idOf));
            const syncGroups = new Map();
            for (const unit of seeds) {
              const group = manifest.units?.[idOf(unit)]?.sync_group;
              if (typeof group === 'string' && group.length && !syncGroups.has(group)) syncGroups.set(group, sampleTranslation(unit));
            }
            // A sample must obey the same joint-write constraints as a full product, including older members.
            const translations = extraction.units.filter(unit => selected.has(idOf(unit)) || syncGroups.has(manifest.units?.[idOf(unit)]?.sync_group))
              .map(unit => ({ id: idOf(unit), translation: syncGroups.get(manifest.units?.[idOf(unit)]?.sync_group) ?? sampleTranslation(unit), notes: '' }));
            const report = await call('build', { workspaceDir, outputDir: sampleDir, translations }, input.signal);
            const sample = validation.sampleDetails = { units: translations.map(unit => ({ id: unit.id, translationHash: hash(unit.translation) })), report };
            try {
              const saved = await createEvidenceStore(input.workDir).save({ units: sample.units, report }, { tool: 'native_review_decide', kind: 'native-sample-validation' });
              sample.evidenceId = saved.evidenceId;
              sample.cleanup = await releaseSuccessfulSample({ sampleDir, reviewDir, reviewRoot, signal: input.signal });
              if (sample.cleanup.status === 'released') reviewWorkbenches.delete(sampleDir);
              else await finishReviewWorkbench({ workspaceDir: sampleDir, status: input.signal?.aborted ? 'failed' : 'committed',
                validation: { units: sample.units, report }, cleanup: sample.cleanup });
            } catch (error) {
              sample.cleanup = { status: 'retained', reason: 'evidence-save-failed', error: { code: error.code, message: String(error.message ?? error) } };
            }
          }
          const receiptId = `native-review-${randomUUID()}`;
          const receipt = { id: receiptId, gameDir: await realpath(input.gameDir), workDir: path.resolve(input.workDir), decisions: verifiedDecisions,
            baseline, extraction, resultIdentity: await nativeWorkbenchIdentity(workspaceDir),
            files: [...new Set(verifiedDecisions.map(item => item.file))],
            validation };
          // Receipts are issued only after native checks; model-provided records cannot authorize a commit.
          reviews.set(receiptId, receipt);
          const stageFile = path.join(workspaceDir, 'technical', 'pinhao-native-extraction.json');
          const stage = JSON.stringify({ probe: record.probe, extraction }), temporary = `${stageFile}.${randomUUID()}.tmp`;
          await mkdir(path.dirname(stageFile), { recursive: true });
          await writeFile(temporary, stage, { flag: 'wx' }); await rename(temporary, stageFile);
          const { sampleDetails, ...checks } = validation;
          await finishReviewWorkbench({ workspaceDir: outputDir, status: 'verified', receiptId, baseline, resultIdentity: receipt.resultIdentity,
            gameDir: receipt.gameDir, workDir: receipt.workDir, stageFile, stageHash: hash(stage),
            decisions: verifiedDecisions, validation: { ...checks, ...(sampleDetails ? { sampleDetails: {
              units: sampleDetails.units, evidenceId: sampleDetails.evidenceId, cleanup: sampleDetails.cleanup } } : {}) } });
          const result = { nativeReviewReceiptId: receiptId, decisions: decisions.length, addedUnits: additions.length,
            validation: { roundtrip: validation.roundtrip, sample: validation.sample, additionalUnits: validation.additionalUnits },
            ...(validation.sampleDetails ? { sampleArtifact: { evidenceId: validation.sampleDetails.evidenceId, cleanup: validation.sampleDetails.cleanup } } : {}) };
          reviewAnswers.set(answerKey, { workDir: path.resolve(input.workDir), result });
          return result;
          } catch (error) {
            if (sampleDir && reviewWorkbenches.has(sampleDir)) await finishReviewWorkbench({ workspaceDir: sampleDir, status: 'failed',
              error: { code: error.code, message: String(error.message ?? error) } });
            await finishReviewWorkbench({ workspaceDir: outputDir, status: 'failed', baseline, decisions,
              error: { code: error.code, message: String(error.message ?? error) } });
            throw error;
          }
        } },
      native_roundtrip: { projectScoped: true, description: '验证最近原生结果的全部原样回写', argsHint: '[]', validateArgs: args => args.length === 0,
        timeoutMs: 900000,
        execute: async input => { const record = await accept(input); return { ...summary(record), validation: record.validation }; } },
      native_accept: { projectScoped: true, description: '验证原生结果并交接至制作流程', argsHint: '[]', validateArgs: args => args.length === 0,
        timeoutMs: 900000,
        execute: async input => { const record = await accept(input); return { acceptedNativeResultId: record.id, unitCount: record.extraction.units.length, validation: record.validation }; } },
    },
    async resolveNativeResult({ resultId, gameDir, workDir, signal, projectId }) {
      const record = await load({ gameDir, workDir, projectId });
      if (record.id !== resultId || !record.validation) throw new Error('请选择本任务已通过原样回写的原生结果');
      signal?.throwIfAborted();
      return { extraction: record.extraction, probe: record.probe };
    },
    async resolveNativeReview({ receiptId, gameDir, workDir, signal }) {
      signal?.throwIfAborted();
      const receipt = reviews.get(receiptId);
      if (!receipt || receipt.gameDir !== await realpath(gameDir) || receipt.workDir !== path.resolve(workDir)) throw new Error('请选择本资源任务通过原生验证的字段决定');
      if (receipt.resultIdentity && JSON.stringify(await nativeWorkbenchIdentity(receipt.extraction.workspaceDir ?? receipt.extraction.workDir)) !== JSON.stringify(receipt.resultIdentity)) throw new Error('已验证的原生工作台已改变，请重新提交字段决定');
      return structuredClone(receipt);
    },
  };
}
