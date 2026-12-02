import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, lstat, copyFile, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { DEFAULT_LIMITS } from './sandbox.mjs';
import {
  checkedPath, ensureRoot, independentRoot, inspectReadSources, listFiles, readJson, readSourceSlice,
} from './paths.mjs';
import { parse } from 'acorn';
import { isPrivateGamePath } from '../../core/private-paths.mjs';
import { createWorkspaceExecution } from './workspace-execution.mjs';
import { JSON_FIELD_POLICY_VERSION } from '../json-field-policy.mjs';
import { assertEmbeddedContractsFresh, encodeEmbeddedTarget } from '../embedded-command-contract.mjs';
import { createFormatCapabilities, formatFailure, needsGodotLineSource } from './format-capabilities.mjs';
import { godotLineSources } from './godot-line-source.mjs';
import { normalizedEngine } from '../engine-operations.mjs';
import { decodeGameJson } from '../game-json.mjs';
import { SCRIPT_FIELD_POLICY_VERSION } from '../script-field-policy.mjs';
import { PYTHON_ADAPTER_DRIVER, PYTHON_ADAPTER_PROTOCOL } from './python-adapter-driver.mjs';
import {
  hash, candidateIdFor, timestamp, RESOURCE_SIZE_LIMIT, appendRecord, manifestRecord, resourceHashes,
  actions,
} from './adapter-records.mjs';
import { guestContracts, rawTranslations } from './adapter-units.mjs';
import { VALIDATION_PROTOCOL, validationRejection, createAdapterValidation } from './adapter-validation.mjs';
import { createAdapterExecution } from './adapter-execution.mjs';
import { createAdapterProofs } from './adapter-proofs.mjs';
import { createContainerBuilds } from './adapter-container-build.mjs';
import { createAdapterPublication } from './adapter-publication.mjs';
import { createAdapterRecipes } from './adapter-recipes.mjs';

async function copyTree(source, output, signal) {
  output = await independentRoot(source, output);
  const inventory = await listFiles(source, '', 200000, { excludePath: isPrivateGamePath });
  if (inventory.truncated) throw new Error('成品资源清单达到上限');
  for (const file of inventory.files) {
    signal?.throwIfAborted();
    const from = await checkedPath(source, file.path);
    const to = await checkedPath(output, file.path, { write: true });
    await mkdir(path.dirname(to), { recursive: true });
    await copyFile(from, to);
  }
}

/** Candidate code is data. Only the QuickJS worker receives it; host Node never imports it. */
export async function createAdapterLab({ dataDir, workspaceFor, trustedTools = {}, nativeResultResolver, nativeReviewResolver, archiveResolver, runtimeVerifier, structuralVerifier, displayVerifier, representationSourceFor, formatCapabilities, verificationVersions = {}, workerPath, limits = {}, execution }) {
  if (!dataDir) throw new Error('适配实验室需要工作目录');
  if (displayVerifier && typeof displayVerifier.isFresh !== 'function') throw new Error('显示用途复核器需要提供依赖新鲜度检查');
  const root = await ensureRoot(path.resolve(dataDir));
  const catalogBase = formatCapabilities ?? await createFormatCapabilities();
  const qualificationFile = ref => path.join(root,'format-qualifications',`qualification-${hash(ref).slice(0,40)}.json`);
  const qualificationState = async ref => {
    try {const state=await readJson(qualificationFile(ref));if(state.qualificationRef!==ref||state.status!=='revoked')throw new Error('格式资格状态记录损坏');return state;}
    catch(error){if(error.code==='ENOENT')return{qualificationRef:ref,status:'active',revision:0};throw Object.assign(error,{storageFailure:true});}
  };
  const capabilityFresh = async ref => await catalogBase.fresh(ref) && (await qualificationState(ref.qualificationRef)).status!=='revoked';
  const formatCatalog=Object.freeze({...catalogBase,fresh:capabilityFresh,plan:async input=>{
    const plan=await catalogBase.plan(input);
    for(const ref of plan.capabilityRefs)if(!await capabilityFresh(ref))throw formatFailure('FORMAT_QUALIFICATION_REVOKED','对应格式资格已撤销，保留候选并等待新资格后重验',{qualificationRef:ref.qualificationRef});
    return plan;
  }});
  // Legacy host callbacks have no package/configuration closure. Do not reuse their
  // proof across newly configured labs merely because Function.toString is equal.
  const callbackEpoch = randomUUID();
  const toolCatalog = Object.freeze(Object.fromEntries(Object.entries(trustedTools).map(([name, descriptor]) => [name, Object.freeze({ ...descriptor, prefixArgs: Object.freeze([...(descriptor.prefixArgs ?? [])]) })])));
  for (const folder of ['recipes', 'recipe-candidates']) await ensureRoot(path.join(root, folder));
  const trace = new AsyncLocalStorage();
  const executionContext = new AsyncLocalStorage();
  const storageRoot = () => {
    const context = executionContext.getStore();
    if (context?.recordRoot) return path.resolve(context.recordRoot);
    if (!context?.projectId) return root;
    if (!context.workDir) throw new Error('项目技术执行需要明确的工作目录');
    return path.join(path.resolve(context.workDir), 'technical-lab');
  };
  const fileFor = (folder, id, shared = false) => {
    if (!/^[a-z0-9-]{8,160}$/.test(id ?? '')) throw new Error('适配记录 ID 无效');
    return path.join(shared ? root : storageRoot(), folder, `${id}.json`);
  };
  const jointTableReceipt = (buildReceiptId, archiveHash) =>
    fileFor('joint-table-builds', `table-${hash([buildReceiptId, archiveHash])}`);
  const readCandidate = async candidateId => {
    let candidate;
    try { candidate = await readJson(fileFor('candidates', candidateId)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      candidate = await readJson(fileFor('recipe-candidates', candidateId, true));
    }
    candidate.manifest = manifestRecord(candidate.manifest);
    if (hash(candidate.code) !== candidate.codeHash || candidateIdFor(candidate) !== candidate.candidateId) throw new Error('适配候选校验失败');
    return candidate;
  };
  const workspaceExecution = createWorkspaceExecution(execution);
  const authorizeCandidate = async candidate => {
    if (candidate.manifest.execution && !await execution?.authorize?.({ projectId: executionContext.getStore()?.projectId })) throw Object.assign(new Error('请先允许此项目运行本地技术脚本'), { code: 'WORKSPACE_EXECUTION_AUTH_REQUIRED' });
  };
  const sourceView = async (candidate, gameDir, signal, files) => {
    if (!candidate.manifest.container) return { gameDir };
    if (!archiveResolver?.resolveArchive || !archiveResolver?.repackArchive) throw Object.assign(new Error('归档配方需要登记解封包与成员回读能力'), { code: 'CAPABILITY_MISSING' });
    const artifact = await archiveResolver.resolveArchive({ gameDir, container: candidate.manifest.container, workDir: path.join(storageRoot(), 'archives', hash(path.resolve(gameDir)).slice(0, 24)), files, signal });
    return { gameDir: artifact.sourceDir, sourceView: { originalGameDir: path.resolve(gameDir), container: artifact.container, archiveHash: artifact.archiveHash, artifactId: artifact.artifactId } };
  };
  const fingerprintsMatch = async (gameDir, expected, signal, digests) => {
    const actual = await resourceHashes(gameDir, Object.keys(expected), { signal, maxFileBytes: limits.maxFileBytes, digests });
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('适配原版资源已经变化，请重新提取以匹配新版');
  };
  const displayInput = (candidate, gameDir, signal, workspaceDir) => ({ candidate, gameDir, signal,
    producerHints:candidate.producerHints ?? [],
    projectId: executionContext.getStore()?.projectId, requestContext: executionContext.getStore()?.requestContext,
    workspaceDir: executionContext.getStore()?.workDir ?? workspaceDir ?? root });
  const lineSourcesFor = async (candidate, units, gameDir, signal) => {
    if (!representationSourceFor) return {};
    const files = [...new Set(units.filter(unit => needsGodotLineSource(unit) && !unit.locator.member && !unit.locator.table).map(unit => unit.locator.file))];
    if (!files.length) return {};
    const source = await representationSourceFor({ ...displayInput(candidate, gameDir, signal), files });
    const sources = source?.nativeManifestPath ? await godotLineSources({ manifestPath: source.nativeManifestPath, sourceRoot: source.root, files, signal }) : {};
    if (Object.keys(sources).length && normalizedEngine(candidate.manifest.engine) !== 'Godot') {
      throw formatFailure('FORMAT_ENGINE_MISMATCH', `manifest.engine 为 ${candidate.manifest.engine}，宿主已确认这些资源由 Godot 显示行读取器使用`, {
        field: 'manifest.engine', expected: 'Godot', actual: candidate.manifest.engine, files: Object.keys(sources),
      });
    }
    return sources;
  };
  const planFor = async (candidate, units, gameDir, signal) => formatCatalog.plan({ units, manifest: candidate.manifest,
    godotLineSources: await lineSourcesFor(candidate, units, gameDir, signal), allowLegacyLocators: Boolean(structuralVerifier) });
  const dependencyIdentity = { protocol: VALIDATION_PROTOCOL, python: { protocol: PYTHON_ADAPTER_PROTOCOL, driver: hash(PYTHON_ADAPTER_DRIVER) }, display: displayVerifier ? hash([String(displayVerifier), String(displayVerifier.isFresh)]) : 'not-configured', jsonFieldPolicy: JSON_FIELD_POLICY_VERSION, scriptFieldPolicy: SCRIPT_FIELD_POLICY_VERSION, sandbox: 'quickjs-emscripten@0.31.0', limits: { ...DEFAULT_LIMITS, ...limits }, checker: structuralVerifier ? verificationVersions.structuralVerifierDigest ?? `legacy-instance:${callbackEpoch}` : 'builtin-json-utf8-v3', runtime: runtimeVerifier ? verificationVersions.runtimeVerifierDigest ?? `legacy-instance:${callbackEpoch}` : 'pending', samplePlan: 'first-second-middle-last-combined-v2', versions: verificationVersions,
    tools: Object.fromEntries(Object.entries(toolCatalog).map(([name, item]) => [name, { version: item.version ?? '1', capabilities: item.capabilities ?? null }])) };

  const lab = {};
  const { run, extract, runTool } = createAdapterExecution({
    workerPath, limits, root, toolCatalog, trace, executionContext, storageRoot, workspaceExecution,
    fingerprintsMatch,
  });
  const {
    completeNegativeReview, proofMatches, proofFor, readBinding, readBuildBinding,
    buildFingerprintsMatch, assertAcceptedFresh, assertBuildOutputFresh,
  } = createAdapterProofs({
    displayVerifier, representationSourceFor, limits, formatCatalog, executionContext, fileFor,
    jointTableReceipt, readCandidate, authorizeCandidate, fingerprintsMatch, displayInput,
    lineSourcesFor, dependencyIdentity,
  });
  const { validateBuild, validateAdapter } = createAdapterValidation({
    runtimeVerifier, structuralVerifier, displayVerifier, representationSourceFor, limits,
    formatCatalog, trace, executionContext, storageRoot, fileFor, readCandidate, authorizeCandidate,
    sourceView, run, fingerprintsMatch, displayInput, planFor, dependencyIdentity,
    completeNegativeReview, proofMatches, proofFor, extract,
  });
  const { applyContainerBuild, applyContainerBuilds } = createContainerBuilds({
    archiveResolver, executionContext, storageRoot, fileFor, jointTableReceipt, readBuildBinding,
    buildFingerprintsMatch, lab,
  });
  const {
    revokeFormatQualification, withQualificationFence, withAcceptedPublication, withBuildPublication,
  } = createAdapterPublication({
    archiveResolver, displayVerifier, root, qualificationFile, qualificationState, formatCatalog,
    executionContext, storageRoot, fileFor, readCandidate, sourceView, displayInput, readBuildBinding,
    lab,
  });
  const {
    submitRecipe, listRecipes, reviewDisplayCandidates, listCoverageDecisions, saveCoverageDecisions,
    extractRecipe, tryRecipes,
  } = createAdapterRecipes({
    displayVerifier, root, executionContext, storageRoot, fileFor, readCandidate, fingerprintsMatch,
    displayInput, proofMatches, lab,
  });

  Object.assign(lab, {
    revokeFormatQualification, withQualificationFence,
    applyContainerBuild, applyContainerBuilds,
    withAcceptedPublication, withBuildPublication,
    describeVerificationCapabilities() { return { protocol: 'pinhao-format-capability-1', fingerprint: formatCatalog.fingerprint, capabilities: formatCatalog.describe(), legacyStructuralCallback: !!structuralVerifier }; },
    async readFormatView({ gameDir, readRoots = [], sourceIndex = 0, file, capabilityId = 'builtin-json-pointer', view = 'parsed', offset = 0, length = 65536, signal }) {
      const roots = [gameDir,...readRoots];
      if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= roots.length || isPrivateGamePath(file)) throw new Error('格式读取需要明确且非私有的来源');
      const resource = await checkedPath(roots[sourceIndex],file), info = await lstat(resource);
      if (!info.isFile() || info.size > (limits.maxFileBytes ?? RESOURCE_SIZE_LIMIT)) throw new Error('格式视图资源达到读取上限');
      const bytes = await readFile(resource,{signal}), sourceHash=hash(bytes);
      const sourceRef={relativeFile:file,sourceIndex,baselineHash:sourceHash};
      if (view === 'raw') {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 65536) throw new Error('原始字节视图需要有效范围');
        const end=Math.min(bytes.length,offset+length);
        return {format:'pinhao-source-view-1',view:'raw-byte-1',sourceRef,sourcePage:{offset,end,snapshotBytes:bytes.length},encoding:'base64',content:bytes.subarray(offset,end).toString('base64'),nextCall:end<bytes.length?{file,sourceIndex,view:'raw',offset:end,length}:null};
      }
      const descriptor=formatCatalog.describe().find(item=>item.capabilityId===capabilityId);
      if (!descriptor || !await formatCatalog.fresh(descriptor)) throw formatFailure('FORMAT_READER_MISSING','没有当前可用且有资格的来源解码器');
      let parsed, sourceEncoding;
      if (capabilityId === 'builtin-json-pointer') {
        try {
          const document = decodeGameJson(bytes);
          parsed = document.value;
          sourceEncoding = { name: document.encoding, bom: document.bom };
        }
        catch (cause) { throw Object.assign(new Error('JSON 来源损坏，或不属于 UTF-8、带字节顺序标记的 UTF-16'), { code: 'FORMAT_STRUCTURE_INVALID', cause }); }
      } else {
        const profile=formatCatalog.get(capabilityId);
        if (typeof profile?.read !== 'function') throw formatFailure('FORMAT_READER_MISSING','该检查能力没有声明可信来源读取视图');
        parsed=await profile.read({bytes:Buffer.from(bytes),file,signal});
      }
      return {format:'pinhao-source-view-1',view:'parsed-value-1',sourceRef,capabilityRef:descriptor.capabilityRef,viewHash:hash([sourceHash,descriptor.capabilityRef,parsed]),...(sourceEncoding && {sourceEncoding}),content:parsed,proofScope:['host-decoded-source-only']};
    },
    assertAcceptedFresh, assertBuildOutputFresh,
    writeWorkspaceFile(input) { return workspaceExecution.writeFile(input); },
    runWorkspace(input) { return workspaceExecution.run(input); },
    readRun(input) { return workspaceExecution.read(input); },
    waitRun(input) { return workspaceExecution.wait(input); },
    stopRun(input) { return workspaceExecution.stop(input); },
    prepareDependencies(input) { return workspaceExecution.prepareDependencies(input); },
    settleWorkspaceRuns(input) { return workspaceExecution.settle(input); },
    closeExecution() { return workspaceExecution.close(); },
    async resolveTextArchive({ gameDir, container, files, expectedHash, signal }) {
      const view = await sourceView({ manifest: { container } }, gameDir, signal, files);
      if (view.sourceView.archiveHash !== expectedHash) throw Object.assign(new Error('资源包与扫描时的内容不同，请重新检查覆盖范围。'), { code: 'ARCHIVE_SOURCE_CHANGED' });
      return view.gameDir;
    },
    async resolveNativeResult(input) {
      if (typeof nativeResultResolver !== 'function') throw new Error('主机尚未登记原生提取结果接入');
      input.signal?.throwIfAborted();
      return nativeResultResolver(input);
    },
    async resolveNativeReview(input) {
      if (typeof nativeReviewResolver !== 'function') throw new Error('主机正在等待原生字段验证接入');
      return nativeReviewResolver(input);
    },
    listTools() { return Object.entries(toolCatalog).map(([name, descriptor]) => ({ name, description: descriptor.description ?? name, argsHint: descriptor.argsHint ?? '', capabilities: descriptor.capabilities ?? { protocol: 1, operation: name }, limits: { timeoutMs: descriptor.timeoutMs ?? 30000, maxOutputBytes: descriptor.maxOutputBytes ?? 1024 * 1024 } })); },
    async previewAdapter({ candidateId, gameDir, action = 'extract', input = {}, signal }) {
      if (!['detect', 'extract', 'validate'].includes(action)) throw new Error('预览步骤请选择 detect、extract 或 validate');
      const candidate = await readCandidate(candidateId);
      ({ gameDir } = await sourceView(candidate, gameDir, signal));
      return run(candidate, action, { gameDir, input, signal });
    },
    async runProbe({ candidateId, gameDir, translations = {}, signal }) {
      const candidate = await readCandidate(candidateId), prepared = await sourceView(candidate, gameDir, signal);
      gameDir = prepared.gameDir;
      const probeId = `probe-${randomUUID()}`, directory = await ensureRoot(path.join(storageRoot(), 'runs', probeId));
      const record = { probeId, candidateId, gameDir: path.resolve(gameDir), passed: false, evidence: [], dependencies: { files: {}, listings: {} } };
      return trace.run(record, async () => {
        try {
          const extracted = await extract(candidate, gameDir, signal);
          record.result = await validateBuild(candidate, gameDir, extracted.units, translations, directory, signal);
          record.passed = true;
        } catch (error) {
          if (signal?.aborted) throw error;
          record.error = { code: error.code ?? 'ADAPTER_PROBE_FAILED', message: error.message, ...(error.evidence ? { evidence: error.evidence } : {}) };
        }
        await appendRecord(fileFor('validations', probeId), record);
        return record;
      });
    },
    async inspectAdapter({ candidateId, validationId }) {
      const { code, codeHash, manifest } = await readCandidate(candidateId);
      let capabilityHandoff;
      if (validationId) {
        const record=await readJson(fileFor('validations',validationId));
        if (record.candidateId !== candidateId) throw new Error('验证记录不属于当前候选');
        capabilityHandoff={format:'pinhao-format-handoff-1',candidateId,codeHash,manifest,validationId,sourceRefs:record.resourceHashes,blockedNeeds:record.blockedNeeds??[],checks:record.checks,verificationPlan:record.verificationPlan,extraction:record.extraction,probeEvidence:record.evidence,nextCall:{tool:'validate_adapter',input:{candidateId}},runtime:record.runtime};
      }
      return { candidateId, code, codeHash, manifest, ...(capabilityHandoff?{capabilityHandoff}:{}) };
    },
    async inspectFiles({ gameDir, readRoots = [], sourceIndex, relativePath = '', offset = 0, limit = 20000, recursive = true, allowFile = false, route, excludePrefixes = [], excludePrivate = true }) {
      if (excludePrivate && (isPrivateGamePath(relativePath) || isPrivateGamePath(relativePath, { directory: true }))) throw new Error('存档与私人配置不属于游戏文字资源');
      const options = { excludePrefixes, ...(excludePrivate ? { excludePath: isPrivateGamePath } : {}) };
      return inspectReadSources(gameDir, { sourceRoots: readRoots, sourceIndex, relativePath, offset, limit, recursive, allowFile, route, ...options });
    },
    async readResource({ gameDir, readRoots = [], sourceIndex, file, offset, length, encoding, excludePrivate = true }) {
      if (excludePrivate && isPrivateGamePath(file)) throw new Error('存档与私人配置不属于游戏文字资源');
      return readSourceSlice(gameDir, file, { sourceRoots: readRoots, sourceIndex, offset, length, encoding });
    },
    async writeAdapter({ manifest, code, workDir, producerHints = [], expectedArchiveHash }) {
      const normalized = manifestRecord(manifest);
      normalized.engine = normalizedEngine(normalized.engine);
      if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > 512 * 1024) throw new Error('请提交适配代码正文');
      if (!normalized.execution) {
      try { parse(`(${code})`, { ecmaVersion: 'latest' }); }
      catch {
        try { parse(`(()=>{${code}\n;return typeof adapter==='object'?adapter:undefined;})()`, { ecmaVersion: 'latest' }); }
        catch (error) { throw Object.assign(new Error(`适配代码语法需要修正：${error.message}`), { code: 'ADAPTER_SYNTAX_ERROR' }); }
      }
      } else {
        const context = executionContext.getStore();
        if (!await execution?.authorize?.({ ...context })) throw Object.assign(new Error('请先允许此项目运行本地技术脚本'), { code: 'WORKSPACE_EXECUTION_AUTH_REQUIRED' });
        for (const wheel of normalized.execution.wheels.filter(item => !item.url)) {
          if (!workDir || !/^[a-f0-9]{64}$/.test(wheel.sha256 ?? '')) throw new Error('脚本配方的本地依赖需要工作目录与锁定摘要');
          const bytes = await readFile(await checkedPath(workDir, wheel.file));
          if (hash(bytes) !== wheel.sha256) throw new Error('脚本配方依赖摘要不匹配');
          await ensureRoot(path.join(root, 'wheel-artifacts'));
          const target = await checkedPath(root, `wheel-artifacts/${wheel.sha256}-${path.basename(wheel.file)}`, { write: true });
          const handle = await open(target, 'w'); try { await handle.writeFile(bytes); } finally { await handle.close(); }
        }
      }
      const codeHash = hash(code);
      const candidateId = candidateIdFor({ manifest: normalized, codeHash, expectedArchiveHash });
      if (!Array.isArray(producerHints) || producerHints.length>2000 || JSON.stringify(producerHints).length>256000) throw new Error('消费者导航侧车需要有限结构化列表');
      let previousHints=[];
      try {previousHints=(await readCandidate(candidateId)).producerHints??[];} catch(error){if(error.code!=='ENOENT')throw error;}
      const mergedHints=[...new Map([...previousHints,...producerHints].map(item=>[hash(item),item])).values()];
      const record = { candidateId, codeHash, manifest: normalized, code, expectedArchiveHash, ...(mergedHints.length?{producerHints:mergedHints}:{}), createdAt: timestamp() };
      await appendRecord(fileFor('candidates', candidateId), record);
      return { candidateId, codeHash, manifest: normalized };
    },
    validateAdapter,
    submitRecipe, listRecipes, reviewDisplayCandidates, listCoverageDecisions, saveCoverageDecisions,
    extractRecipe, tryRecipes,
    dispatch: async function dispatchAction(command, payload, signal) {
      if (!payload.workspaceDir || !['validate', 'roundtrip', 'build', 'assemble'].includes(command)) return null;
      const verified=executionContext.getStore()?.verifiedDispatch;
      const state = verified?.workspaceDir === path.resolve(payload.workspaceDir) ? verified.state : await readBinding(payload.workspaceDir, signal);
      if (!state) return null;
      const { binding, candidate } = state;
      if (binding.recordNamespace?.root && executionContext.getStore()?.recordRoot !== binding.recordNamespace.root) return executionContext.run({ ...executionContext.getStore(), recordRoot:binding.recordNamespace.root,verifiedDispatch:{workspaceDir:path.resolve(payload.workspaceDir),state} }, () => dispatchAction(command,payload,signal));
      if (command === 'validate') {
        const raw = rawTranslations(binding.units, payload.translations);
        await assertEmbeddedContractsFresh(binding.representationContracts, binding.gameDir);
        for (const unit of binding.units.filter(item => item.locator.segment)) if (Object.hasOwn(raw, unit.id)) encodeEmbeddedTarget({ before: unit.locator.segment.prefix + unit.rawSource + unit.locator.segment.suffix, source: unit.rawSource, target: raw[unit.id], contract: binding.representationContracts?.[unit.id] });
        const result = (await run(candidate, 'validate', { gameDir: binding.gameDir, input: { units: binding.units.map(unit => ({ ...unit, source: unit.rawSource })), translations: raw, representationContracts: guestContracts(binding.representationContracts) }, signal })).result;
        if (result === false || result?.valid === false) throw formatFailure('ADAPTER_WRITER_REJECTED', result?.message || '适配器结构校验未通过', { field: 'validate.valid' });
        return { valid: true, unitCount: binding.units.length };
      }
      if (command === 'roundtrip') {
        const validation = await lab.validateAdapter({ candidateId: binding.candidateId, gameDir: binding.sourceView?.originalGameDir ?? binding.gameDir, signal });
        if (!validation.passed) throw validationRejection(validation, '原样往返验证未通过');
        return { passed: true, ...validation.checks, runtime: validation.runtime };
      }
      if (command === 'build') {
        const output = await independentRoot(binding.gameDir, payload.outputDir);
        const build = await validateBuild(candidate, binding.gameDir, binding.units, payload.translations, output, signal, binding.representationContracts ?? {}, binding.verificationPlan);
        return binding.sourceView ? { ...build, sourceView: binding.sourceView, unitIds: binding.units.map(unit => unit.id) } : build;
      }
      const buildPointer = await readJson(fileFor('build-pointers',`build-${hash([candidate.candidateId,path.resolve(payload.buildDir)]).slice(0,40)}`));
      await lab.assertBuildOutputFresh({ workspaceDir:payload.workspaceDir,buildDir:payload.buildDir,buildReceiptId:buildPointer.buildReceiptId,signal });
      await copyTree(binding.sourceView?.originalGameDir ?? binding.gameDir, payload.outputDir, signal);
      const files = await listFiles(payload.buildDir);
      if (files.truncated) throw new Error('成品覆盖文件数量达到上限');
      for (const file of files.files) {
        if (!candidate.manifest.scope.files.includes(file.path)) throw new Error('成品包含未声明的适配资源');
        if (binding.sourceView) continue;
        const target = await checkedPath(payload.outputDir, file.path, { write: true });
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(await checkedPath(payload.buildDir, file.path), target);
      }
      let assembled;
      const primary = payload.adapterBuilds?.find(item => item.primaryContainer && item.workspaceDir === payload.workspaceDir
        && item.buildReceiptId === buildPointer.buildReceiptId && isDeepStrictEqual(item.sourceView, binding.sourceView));
      const deferContainer = primary?.sourceView?.container.format === 'zip' && payload.adapterBuilds.some(item => !item.primaryContainer
        && item.sourceView && path.resolve(item.resourceRoot ?? '.', item.sourceView.container.file) === path.resolve(primary.sourceView.container.file));
      if (binding.sourceView && !deferContainer) {
        if (!archiveResolver?.repackArchive) throw new Error('归档组装需要已登记的封包能力');
        const staging = await ensureRoot(path.join(storageRoot(), 'runs', `repack-${randomUUID()}`));
        const outputFile = path.join(staging, path.basename(binding.sourceView.container.file));
        // The codec overlays only changed members on the complete original archive.
        assembled = await archiveResolver.repackArchive({ gameDir: binding.sourceView.originalGameDir, container: binding.sourceView.container, inputDir: payload.buildDir, outputFile, originalSha256: binding.sourceView.archiveHash, signal });
        const target = await checkedPath(payload.outputDir, binding.sourceView.container.file, { write: true });
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(outputFile, target);
      } else if (!binding.sourceView) assembled = (await run(candidate, 'assemble', { gameDir: payload.outputDir, input: { files: files.files }, signal })).result;
      if (!deferContainer) {
        const finalView = await sourceView(candidate,payload.outputDir,signal);
        await lab.assertBuildOutputFresh({ workspaceDir:payload.workspaceDir,buildDir:payload.buildDir,buildReceiptId:buildPointer.buildReceiptId,outputDir:finalView.gameDir,strictResourceHashes:true,signal });
      }
      const inventory = await listFiles(payload.outputDir);
      const entries = inventory.files.filter(file => /\.exe$/i.test(file.path));
      const preferred = candidate.manifest.launchFile ?? (entries.some(file => file.path === 'Game.exe') ? 'Game.exe' : entries.length === 1 ? entries[0].path : undefined);
      const launchPath = preferred ? await checkedPath(payload.outputDir, preferred) : undefined;
      if (launchPath && !(await lstat(launchPath)).isFile()) throw new Error('配方启动入口须为普通文件');
      return { outputDir: payload.outputDir, files: files.files.length, ...(launchPath ? { launchPath } : { sourceOnly: true }),
        structuralStatus: deferContainer ? 'pending-container' : 'passed', runtime: binding.runtime, adapterResult: assembled };
    },
    runTool,
  });
  for (const [name, method] of Object.entries(lab)) {
    lab[name] = (...args) => {
      const input = name === 'dispatch' ? args[1] : args[0];
      const previous = executionContext.getStore();
      const projectId = input?.projectId ?? previous?.projectId;
      // workspaceDir can be a newly created extraction binding, not a record namespace.
      const workDir = (projectId && workspaceFor?.({ projectId })) || input?.workDir || (projectId === previous?.projectId ? previous?.workDir : undefined) || input?.workspaceDir;
      const requestContext = input?.requestContext ?? previous?.requestContext;
      return executionContext.run({ ...previous, ...(projectId ? { projectId, workDir } : {}), ...(requestContext ? { requestContext } : {}) }, () => method(...args));
    };
  }
  return lab;
}

export { actions as ADAPTER_ACTIONS };
