import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { isPrivateGamePath } from '../../core/private-paths.mjs';
import { relativeFile as checkedResourceFile, describeReadSources, readSlice, checkedPath } from './paths.mjs';
import { createResourceDiscovery } from './resource-discovery.mjs';
import { candidateFile, relativeFile, hash } from './task-state.mjs';
import { schema, string, rootSchema } from './tool-schemas.mjs';
import { coverageListingReceipt, coverageReadReceipt } from '../coverage-decisions.mjs';
import { RESOURCE_ROUTES } from '../resource-routing.mjs';
import { reviewResourcePath } from '../review-diagnostics.mjs';

const archiveIndexCall = (file, sourceIndex, format = 'zip', member) => ({ tool: 'run_tool', input: {
  tool: 'native_archive_index', args: member ? [file, format, '--contains', member] : [file, format], sourceIndex } });
export const diagnosticMembers = issue => (Array.isArray(issue.members) ? issue.members.slice(0, 8) : []).filter(member => {
  try { return !isPrivateGamePath(checkedResourceFile(member)); } catch { return false; }
});
export const godotPackIssue = issue => typeof issue.file === 'string' && issue.file && !isPrivateGamePath(issue.file)
  && (issue.kind === 'godot_additional_packs' || (issue.kind === 'godot_direct_scene_unresolved'
    && issue.archiveFormat === 'pck' && /\.(?:pck|exe)$/i.test(issue.file) && diagnosticMembers(issue).length > 0));

export function createResourceAccess({
  host: { project, signal, lab, readDir, readRoots, workspaceDir },
  candidates: { inScope },
  native: { getCatalog },
  outcome, rememberRead,
}) {
  const resourceRoot = root => {
    if (root !== undefined && !['source', 'work'].includes(root)) throw new Error('资源根目录请选择 source 或 work');
    return root === 'work' ? workspaceDir : readDir;
  };
  const extractionIssuePage = async (offset, limit) => {
    const issues = (outcome.coverage?.extractionIssues ?? []).filter(item => inScope(reviewResourcePath(item)));
    const page = issues.slice(offset, offset + limit);
    let extractionIssues = page;
    if (project.gameDir && page.some(godotPackIssue)
        && (await getCatalog()).some(tool => tool.name === 'native_archive_index')) {
      // Native diagnostics refer to the original game. The Agent may start in a recovered member view.
      const original = path.resolve(project.gameDir, project.resourceRoot ?? '.');
      const sources = await describeReadSources(readDir, readRoots).catch(() => []);
      const source = sources.find(item => !path.relative(original, item.directory));
      if (source) extractionIssues = await Promise.all(page.map(async item => {
        if (!godotPackIssue(item)) return item;
        if (item.kind === 'godot_direct_scene_unresolved') {
          // The import identified the PCK, including embedded executables. Check that the original still opens.
          const prefix = await readSlice(source.directory, item.file, { length: 4, encoding: 'base64' }).catch(() => null);
          if (!prefix) return item;
          const signature = Buffer.from(prefix.content, 'base64').toString('latin1');
          if (/\.pck$/i.test(item.file) ? signature !== 'GDPC' : !signature.startsWith('MZ')) return item;
        }
        const calls = diagnosticMembers(item).map(member => archiveIndexCall(item.file, source.sourceIndex, 'pck', member));
        return { ...item, indexCall: calls[0] ?? archiveIndexCall(item.file, source.sourceIndex, 'pck'),
          ...(calls.length > 1 ? { memberIndexCalls: calls } : {}) };
      }));
    }
    return { extractionIssueTotal: issues.length, extractionIssues };
  };
  const archiveContext = async () => {
    if (!(await getCatalog()).some(tool => tool.name === 'native_archive_index')) return {};
    const archives = (outcome.coverage?.resources ?? []).filter(row => row.archiveHint?.format === 'zip' && inScope(candidateFile(row)))
      .sort((a, b) => Number(Boolean(b.archiveMembers?.length)) - Number(Boolean(a.archiveMembers?.length)));
    if (!archives.length) return {};
    return { archiveCandidates: archives.slice(0, 4).map(row => {
      const file = candidateFile(row), sourceIndex = row.sourceIndex ?? row.root;
      return { file, sourceIndex, archiveHint: row.archiveHint, ...(row.archiveMembers?.length ? { members: row.archiveMembers.slice(0, 3) } : {}),
        indexCall: archiveIndexCall(file, sourceIndex) };
    }), archiveListCall: { tool: 'list_files', input: { root: 'source', recursive: true, route: 'container' } } };
  };
  const discovery = async root => createResourceDiscovery({ root: root ?? 'source', signal,
    ...(root !== 'work' && (await getCatalog()).some(tool => tool.name === 'native_archive_index') ? { archiveIndexCall } : {}),
    list: async input => {
      const value = await lab.inspectFiles({ gameDir: resourceRoot(root), ...input,
        ...(root === 'work' ? { excludePrefixes: ['evidence', 'evidence-receipts'], excludePrivate: false } : { readRoots }) });
      if (root !== 'work') rememberRead(coverageListingReceipt(input, value));
      return value;
    },
    read: async input => {
      const value = await lab.readResource({ gameDir: resourceRoot(root), ...input, ...(root === 'work' ? {} : { readRoots }), excludePrivate: root !== 'work' });
      if (root !== 'work') rememberRead(coverageReadReceipt(input, value));
      return value;
    },
  });
  const sourceView = async () => {
    try {
      const sources = await describeReadSources(readDir, readRoots), page = await (await discovery('source')).list({ limit: 60 });
      return { root: 'source', access: 'read-only', sources, entries: page.files, nextOffset: page.nextOffset,
        nextCall: page.nextOffset === null ? null : { tool: 'list_files', input: { root: 'source', recursive: false, offset: page.nextOffset, limit: 60 } } };
    } catch (error) { return { root: 'source', access: 'read-only', error: { code: error.code, message: String(error.message) } }; }
  };
  return { archiveContext, extractionIssuePage, discovery, sourceView, resourceRoot };
}

export function resourceTools({
  define,
  host: { project, signal, lab, gameDir, readDir, readRoots, workspaceDir },
  resources: { discovery, resourceRoot },
  copySourceFiles, rememberRead,
}) {
  // The root selector remains authoritative. Strip only its matching display label,
  // then pass the relative name through the usual scope and traversal checks.
  const relativeInput = (root, input, field) => {
    const match = typeof input[field] === 'string' && /^<(source|work)>(?:[\\/](.*))?$/s.exec(input[field]);
    if (!match) return input;
    if (match[1] !== root) throw new Error('逻辑路径前缀与 root 不一致');
    return { ...input, [field]: (match[2] ?? '').replaceAll('\\', '/') };
  };
  return {
    copy_source_files: define('copy_source_files', '将明确来源的资源复制到施工输入。targets每项含file/sourceIndex，可带originId/expectedHash核对来源。purpose默认source，同名来源冲突不覆盖；确需同时读取两份同名材料时指定purpose:dependency，宿主分配当前任务work/dependencies位置并返回workRef/scriptRelative。依赖副本不改变PINHAO_SOURCE_DIR、最终写入分工或覆盖证明。', schema({ targets: { type: 'array', minItems: 1, maxItems: 2000, items: {
      type: 'object', additionalProperties: false, required: ['file', 'sourceIndex'], properties: { file: string, sourceIndex: { type: 'integer', minimum: 0 }, originId: string, expectedHash: string, purpose: { type: 'string', enum: ['source', 'dependency'] } } } } }, ['targets']), async ({ targets, files: legacyFiles }) => {
      const sources = await describeReadSources(readDir, readRoots), normalized = [], bindings = [];
      const fileHash = async target => { const digest = createHash('sha256'); for await (const chunk of createReadStream(target)) digest.update(chunk); return digest.digest('hex'); };
      if (!targets && Array.isArray(legacyFiles)) {
        targets = [];
        for (const file of legacyFiles) {
          const selected = [];
          for (const source of sources) { try { await checkedPath(source.directory, file); selected.push(source); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
          if (selected.length !== 1) throw Object.assign(new Error('同名材料来源不明确，请从source清单选择sourceIndex'), { code: 'MATERIALIZATION_SOURCE_AMBIGUOUS' });
          targets.push({ file, sourceIndex: selected[0].sourceIndex });
        }
      }
      if (!Array.isArray(targets) || !targets.length || targets.length > 2000) throw new Error('请选择明确来源的具体资源文件');
      for (const target of targets) {
        const purpose = target.purpose ?? 'source';
        if (!['source', 'dependency'].includes(purpose)) throw new Error('施工输入用途须为 source 或 dependency');
        const file = checkedResourceFile(relativeFile(target.file)), source = sources.find(row => row.sourceIndex === target.sourceIndex);
        if (!source) throw Object.assign(new Error('sourceIndex已失效，请重新查看source来源清单'), { code: 'MATERIALIZATION_SOURCE_STALE' });
        const originId = hash([project.id, process.platform === 'win32' ? path.resolve(source.directory).toLowerCase() : path.resolve(source.directory)]);
        if (target.originId !== undefined && target.originId !== originId) throw Object.assign(new Error('来源身份已变化，不能把旧索引当成新来源'), { code: 'MATERIALIZATION_SOURCE_STALE' });
        const baselineHash = await fileHash(await checkedPath(source.directory, file));
        if (target.expectedHash !== undefined && target.expectedHash !== baselineHash) throw Object.assign(new Error('来源内容已变化，保留当前施工副本并重新核对'), { code: 'MATERIALIZATION_SOURCE_STALE' });
        normalized.push({ file, sourceIndex: source.sourceIndex, expectedHash: baselineHash, originId, purpose }); bindings.push({ file, sourceIndex: source.sourceIndex, originId, baselineHash, purpose });
      }
      let dependencies = [];
      if (typeof copySourceFiles === 'function') {
        const copied = await copySourceFiles(normalized, { workDir: workspaceDir }), root = copied?.sourceDir ?? copied;
        if (path.resolve(root) !== path.resolve(gameDir)) throw new Error('额外资源必须加入当前技术副本');
        dependencies = copied?.materializations ?? [];
      } else if (bindings.some(row => row.purpose === 'dependency') || path.resolve(readDir) !== path.resolve(gameDir)) throw new Error('主机尚未登记按需复制，请保留调查结果');
      const materializations = [];
      for (const binding of bindings) {
        if (binding.purpose === 'source') {
          if (await fileHash(await checkedPath(gameDir, binding.file)) !== binding.baselineHash) throw Object.assign(new Error('施工输入与选定来源不一致，不能继续使用错误副本'), { code: 'MATERIALIZATION_ORIGIN_CONFLICT' });
          materializations.push(binding); continue;
        }
        const dependency = dependencies.find(row => row.purpose === 'dependency' && row.derivedFrom?.file === binding.file && row.derivedFrom?.sourceIndex === binding.sourceIndex);
        if (!dependency?.materializationReceiptId || dependency.workRef?.root !== 'work' || !dependency.scriptRelative?.startsWith('dependencies/')
          || dependency.scriptRelative !== dependency.workRef.file || dependency.derivedFrom.originId !== binding.originId || dependency.derivedFrom.baselineHash !== binding.baselineHash
          || await fileHash(await checkedPath(workspaceDir, dependency.workRef.file)) !== binding.baselineHash) throw Object.assign(new Error('依赖副本与选定来源不一致，不能使用未核验材料'), { code: 'MATERIALIZATION_ORIGIN_CONFLICT' });
        materializations.push(dependency);
      }
      return { files: bindings.filter(row => row.purpose === 'source').map(row => row.file), materializations, sourceDir: path.resolve(gameDir),
        nextAction: 'source材料通过PINHAO_SOURCE_DIR读取；dependency材料按scriptRelative从PINHAO_WORK_DIR读取，仅供调查，不扩大写入范围或覆盖证明。原版保持原样' };
    }),
    list_files: define('list_files', '只读列出一层目录，显式root:source或work；每项readCall/browseCall可直接继续，不需重猜地址。sourceIndex/origins标明同名来源，按nextOffset分页。route仅分流，不代表文字用途。recursive:true递归列文件。', schema({ root: rootSchema, sourceIndex: { type: 'integer', minimum: 0 }, relativePath: string, route: { type: 'string', enum: RESOURCE_ROUTES }, recursive: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 2000 } }, ['root']), async ({ root, ...input }) => (await discovery(root)).list(relativeInput(root, input, 'relativePath'))),
    search_files: define('search_files', '显式root:source或work；content:false查路径，content:true查正文。route仅分流，relativePath限定目录或精确文件，不扩大父范围。matchMode默认literal，regex须显式指定。正文每文件最多8MB、每次最多80文件/32MB；partial/nextCall列未查完范围，命中须read_resource核上下文；编译容器需先解码。', schema({ root: rootSchema, sourceIndex: { type: 'integer', minimum: 0 }, relativePath: string, route: { type: 'string', enum: RESOURCE_ROUTES }, query: { type: 'string', minLength: 1, maxLength: 400 }, matchMode: { type: 'string', enum: ['literal', 'regex'] }, content: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['root', 'query', 'content']), async ({ root, ...input }) => (await discovery(root)).search(relativeInput(root, input, 'relativePath'))),
    read_resource: define('read_resource', '显式root:source或work，按字节偏移只读材料；优先沿readCall/nextCall。sourceIndex读取明确同名来源。JSON 默认按 BOM 识别 UTF-16，否则读取 UTF-8，二进制用base64；可选view:raw读取原字节，view:parsed与capabilityId调用宿主已有解码视图，不能把解码成功当显示或回写证明。', schema({ root: rootSchema, sourceIndex: { type: 'integer', minimum: 0 }, file: string, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 262144 }, encoding: { type: 'string', enum: ['utf8', 'base64', 'game-json'] }, view: { type: 'string', enum: ['raw', 'parsed'] }, capabilityId: string }, ['root', 'file']), async ({ root, view, capabilityId, ...addressInput }) => {
      const input = relativeInput(root, addressInput, 'file');
      if (view) {
        if (!lab.readFormatView) throw Object.assign(new Error('当前宿主没有可用的格式读取视图'), { code: 'FORMAT_READER_MISSING' });
        const roots = await describeReadSources(resourceRoot(root), root === 'work' ? [] : readRoots);
        const output = await lab.readFormatView({ ...input, view, capabilityId, gameDir: roots[0].directory, readRoots: roots.slice(1).map(row => row.directory), signal });
        const address = { root: root ?? 'source', sourceIndex: input.sourceIndex ?? 0, file: input.file };
        return { ...output, root: address.root, resolvedLocation: address,
          readCall: { tool: 'read_resource', input: { ...address, view, ...(capabilityId ? { capabilityId } : {}) } },
          nextCall: output.nextCall ? { tool: 'read_resource', input: { ...address, ...output.nextCall } } : null };
      }
      const encoding = input.encoding ?? (/\.json$/i.test(input.file) ? 'game-json' : 'utf8');
      const readInput = { ...input, encoding };
      const output = await lab.readResource({ gameDir: resourceRoot(root), ...(root === 'work' ? {} : { readRoots }), ...readInput, excludePrivate: root !== 'work' });
      if (root !== 'work') rememberRead(coverageReadReceipt(readInput, output));
      const effectiveRoot = root ?? 'source', address = { root: effectiveRoot, ...(effectiveRoot === 'source' ? { sourceIndex: output.sourceIndex ?? input.sourceIndex ?? 0 } : {}), file: input.file };
      return { ...output, root: effectiveRoot, ...(root === undefined ? { legacyDefault: true } : {}),
        resolvedLocation: { ...address, relativeFile: input.file },
        readCall: { tool: 'read_resource', input: { ...address, offset: output.offset, length: input.length ?? 65536, encoding } },
        nextCall: output.nextOffset === null ? null : { tool: 'read_resource', input: { ...address, offset: output.nextOffset, length: input.length ?? 65536, encoding } } };
    }),
  };
}
