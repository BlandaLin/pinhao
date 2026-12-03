import path from 'node:path';
import { sha256 } from '../../exchange/index.mjs';
import { createAdaptiveWorker } from '../adaptive-worker.mjs';
import { checkedPath as checkedAdapterPath } from '../../technical/adaptation/paths.mjs';
import { createDisplaySourceResolver } from '../../technical/adaptation/source-origins.mjs';
import { createNativeTools, passedNativeRoundtrip } from '../native-tools.mjs';
import { nativeWorkerError } from '../../technical/adaptation/native-failure.mjs';
import { modelConnectionIdentityFields } from '../model-reasoning.mjs';

const capabilityFallback = [
  ['mv', 'RPG Maker MV', true], ['mz', 'RPG Maker MZ', true], ['vxace', 'RPG Maker VX Ace', true],
  ['vx', 'RPG Maker VX', true], ['xp', 'RPG Maker XP', true], ['rpg2000', 'RPG Maker 2000/2003', false], ['wolf', 'WOLF RPG Editor', false],
].map(([id, name, supported]) => ({ id, name, extract: supported, build: supported, assist: false, detail: supported ? '原生文本提取与独立副本构建' : '待接入原生适配器' }));

export function createNativeRuntime({
  connections, projectState, dataDir, worker, adaptationProvider, adapterLab, displayVerifier,
  formatCapabilities, coverageScanner, scriptTools, imageTools, runtimeVerifier, logStorage,
}) {
  const { getSettings, connectionFor } = connections;
  const { requiredProject, availableProject, updateProject } = projectState;

  let engines = capabilityFallback;
  let nativeRevision = 'pinhao-native-pipeline-2';
  let nativeSourceRevision = nativeRevision, catalogAvailable = false;
  const applyNativeCatalog = catalog => {
    catalogAvailable = true;
    if (Array.isArray(catalog?.engines) && catalog.engines.length) engines = catalog.engines;
    if (typeof catalog?.nativeRevision === 'string' && catalog.nativeRevision) nativeSourceRevision = catalog.nativeRevision;
    nativeRevision = catalog?.dependencyHealth?.fingerprint ? sha256([nativeSourceRevision, catalog.dependencyHealth.fingerprint]) : nativeSourceRevision;
  };
  const updateCapability = (engine, capability, detail) => {
    if (!capability) return;
    engines = engines.map((item) => item.name === engine || item.name.endsWith(` ${engine}`) || (engine === 'WOLF' && item.id === 'wolf') ? { ...item, extract: Boolean(capability.extract), build: Boolean(capability.nativeBuild ?? capability.build), detail: detail ?? (capability.extract ? '原生提取、回写与独立成品输出' : '需要安装对应原生适配工具') } : item);
  };
  const nativeTools = createNativeTools({ worker, lcfProjectFor: id => id && requiredProject(id) });
  const reviewProject = ({ projectId, candidate }) => availableProject(projectId ?? candidate.executionContext?.projectId);
  const technicalReadRoots = project => [...new Set([project.imageReadRoot, path.resolve(project.gameDir, project.resourceRoot ?? '.'), ...(project.technicalSourceRoots ?? [])].filter(Boolean))];
  const sourceOriginsFor = async ({ input, roots, project = reviewProject(input) }) => {
    let sourceCopyPath;
    const technical = path.join(project.workspaceDir, 'technical');
    const relative = path.relative(technical, path.resolve(input.gameDir));
    const parts = relative.split(path.sep);
    if (parts.length === 2 && parts[0] !== '..' && parts[1] === 'source' && !path.isAbsolute(relative)) {
      sourceCopyPath = await checkedAdapterPath(technical, parts.join('/'));
    }
    return createDisplaySourceResolver({ projectId: project.id, roots, sourceCopyPath, allowedSourceRoots: technicalReadRoots(project) });
  };
  let lab;
  const getLab = async () => {
    lab ??= adapterLab ?? import('../../technical/adaptation/adapter-lab.mjs').then(async module => module.createAdapterLab({
      dataDir: path.join(dataDir, 'technical-recipes'),
      workspaceFor: ({ projectId }) => availableProject(projectId).workspaceDir,
      trustedTools: nativeTools.trustedTools,
      nativeResultResolver: nativeTools.resolveNativeResult,
      nativeReviewResolver: nativeTools.resolveNativeReview,
      archiveResolver: nativeTools,
      formatCapabilities,
      runtimeVerifier,
      representationSourceFor: async input => {
        const project = reviewProject(input), roots = [...new Set([input.gameDir, ...technicalReadRoots(project)])];
        return { root: await (await sourceOriginsFor({ input, roots, project })).resolveRoot({ files: input.files ?? input.candidate.manifest.scope.files }),
          nativeManifestPath: project.inventory?.nativeManifestPath };
      },
      displayVerifier: displayVerifier ?? (await import('../../technical/adaptation/display-review.mjs')).createDisplayVerifier({
        projectFor: reviewProject,
        connectionFor: input => connectionFor('technical', reviewProject(input).runConfig?.connections?.technical),
        readRootsFor: input => technicalReadRoots(reviewProject(input)),
        sourceResolverFor: sourceOriginsFor,
      }),
      execution: { ...worker.executionRuntime,
        reserveLogBytes: input => logStorage.reserve(input), settleLogBytes: input => logStorage.settle(input),
        authorize: async ({ projectId }) => Boolean(projectId && requiredProject(projectId).workspaceExecution?.granted) },
    }));
    const pending = lab;
    try { return await pending; }
    catch (error) { if (lab === pending) lab = undefined; throw error; }
  };
  const adaptiveWorker = createAdaptiveWorker({ nativeWorker: worker, getLab });
  const scanResources = coverageScanner ?? (async args => {
    const adapter = await getLab();
    const saved = await adapter.listCoverageDecisions?.({ projectId: args.projectId }) ?? [];
    args.signal?.throwIfAborted();
    const { workspaceDir: workspace, engine } = availableProject(args.projectId);
    // Scans enrich candidates with coordinates in their own read view. Keep the extractor's inventory reusable.
    const inventory = { ...args.inventory, dynamicCandidates: args.inventory?.dynamicCandidates?.map(item => ({ ...item })) };
    return (await import('../../technical/coverage.mjs')).scanCoverage({ ...args, engine, inventory,
      readZipJsonMembers: input => nativeTools.readZipJsonMembers({ ...input, workDir: path.join(workspace, 'archive-discovery') }),
      scanCacheFile: args.scanCache === false ? undefined : path.join(workspace, 'coverage-index.json'),
      decisions: [...saved, ...(args.decisions ?? [])] });
  });
  const adaptResources = adaptationProvider ?? (async () => {
    throw Object.assign(new Error('技术运行环境未接入，请检查当前程序的 DSH 运行文件'), { code: 'DSH_RUNTIME_NOT_CONFIGURED' });
  });
  let scripts;
  const loadScripts = async () => {
    if (scriptTools === null) return null;
    scripts ??= scriptTools ?? await import('../../technical/scripts.mjs');
    return scripts;
  };
  let images;
  const loadImages = async () => {
    if (imageTools === null) return null;
    images ??= imageTools ?? await import('../../images/index.mjs');
    return images;
  };

  const adaptationRetryContext = project => {
    const selected = getSettings().roles.technical.useShared ? getSettings().connection : getSettings().roles.technical.connection;
    return sha256(['adaptation-flow-4', nativeRevision, project.sourceFingerprint, project.verificationCapabilityFingerprint,
      selected.baseUrl, selected.model, selected.keyCipher, selected.contextWindow, selected.maxOutputTokens,
      ...modelConnectionIdentityFields(selected)]);
  };
  const refreshVerificationCapabilities = async (project, signal) => {
    if (!project.adaptationRequest) return project;
    const descriptor = await (await getLab()).describeVerificationCapabilities?.();
    signal?.throwIfAborted();
    return descriptor?.fingerprint && descriptor.fingerprint !== project.verificationCapabilityFingerprint
      ? updateProject(project.id, { verificationCapabilityFingerprint: descriptor.fingerprint }) : project;
  };

  const workerCall = async (command, args, signal) => {
    signal?.throwIfAborted();
    if (args.projectId && args.workspaceDir && args.compositeManifestRef === undefined && ['roundtrip', 'build', 'assemble'].includes(command)) {
      const current = requiredProject(args.projectId);
      if (current.workbenchDir === args.workspaceDir && current.publication?.compositeManifestRef) args = { ...args, compositeManifestRef: current.publication.compositeManifestRef };
    }
    const result = await adaptiveWorker(command, args, { signal });
    signal?.throwIfAborted();
    if (result?.ok === false) throw nativeWorkerError(result.error);
    const value = result?.ok === true && Object.hasOwn(result, 'result') ? result.result : result;
    if (command === 'roundtrip' && !passedNativeRoundtrip(value)
        || command === 'validate' && (value?.valid === false || value?.passed === false || value?.byteIdentical === false)) throw new Error(value.error?.message ?? '文字结构与原样回写检查待通过');
    return value;
  };

  return {
    get engines() { return engines; },
    setEngines(value) { engines = value; },
    get revision() { return nativeRevision; },
    get catalogAvailable() { return catalogAvailable; },
    get loadedLab() { return lab; },
    applyNativeCatalog, updateCapability, nativeTools, technicalReadRoots, getLab, scanResources,
    adaptResources, loadScripts, loadImages, adaptationRetryContext, refreshVerificationCapabilities, workerCall,
  };
}
