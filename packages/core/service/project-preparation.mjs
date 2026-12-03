import { randomUUID } from 'node:crypto';
import { mkdir, stat, readFile, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_LAYOUT, createProjectWorkspace } from '../project-layout.mjs';
import { sha256, validateTranslation } from '../../exchange/index.mjs';
import {
  lcfFamily, checkLcfEngine, lcfFields, explicitLcfEngine, matchesLcfMode, frozenLcfMode, hasLcfSupplements,
} from '../lcf-version.mjs';
import { isNativeDependencyFailure, registerNativeFailure } from '../../technical/adaptation/native-failure.mjs';
import { provenButtonEquivalence } from '../semantic-state.mjs';
import { buildStoryContext } from '../../exchange/story.mjs';
import { REVIEW_DIAGNOSTICS_VERSION, groupReviewDiagnostics } from '../../technical/review-diagnostics.mjs';
import { sameButtonProof } from '../button-equivalence.mjs';
import { now } from './project-state.mjs';
import { storageFailure, hostFailure, storageFailureMessage } from './failures.mjs';
import { sampledCoverage } from './text-material.mjs';
import { extractedUnit, withControlEvidence } from './source-evidence.mjs';

export function compactReviewItems(items) {
  const groups = groupReviewDiagnostics(items);
  return [...groups.nativeReviewIssues, ...groups.extractionIssues, ...groups.presentationItems,
    ...groups.nonTextReviewItems, ...groups.informationalItems];
}

export const languageReviewStage = '已找到多语言文字表';

export function extractionCoverageFailure(coverage, repairBundle) {
  if (!coverage.needsAdaptation && !(coverage.summary?.adapterCandidates > 0)) return;
  return { code: 'EXTRACTION_COVERAGE', message: coverage.needsAdaptation ? '资源覆盖记录发现显示文字缺口' : '资源覆盖记录发现需要外部适配器的显示文字',
    triggers: coverage.triggers, ...(repairBundle ? { repairBundle } : {}) };
}

export async function saveStoryMaterial(directory, story) {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'story.json');
  await writeFile(file, JSON.stringify(story), 'utf8');
  return { schema: story.schema, version: story.version, sourceRevision: story.sourceRevision,
    scenes: story.scenes.length, characters: story.characters.length, path: file };
}

export function createProjectPreparation({
  projectState, connections, nativeRuntime, issues, views, buttons, lifecycle, building, preparing, emit,
  errorMessage,
}) {
  const { store, requiredProject, availableProject, updateProject, projectStory } = projectState;
  const { getSettings } = connections;
  const { updateCapability, technicalReadRoots, scanResources, loadScripts, workerCall } = nativeRuntime;
  const { addIssue, resolveIssues, reportExtractionIssues } = issues;
  const { detail } = views;
  const { buttonOptions } = buttons;

  async function stageWorkbench({ project, probe, extraction, extractedWorkbench, scripts, allowAdditional, admitSourceContext, recordContexts, signal, onProgress }) {
    const { id, workspaceDir } = project;
    const resourceRoot = typeof probe.root === 'string' ? probe.root : '.';
    if (path.isAbsolute(resourceRoot) || resourceRoot.split(/[\\/]/).includes('..')) throw new Error('适配器资源目录定位无效');
    let imageReadRoot = path.resolve(project.gameDir, resourceRoot);
    let technicalSourceRoots = [];
    try {
      const sourceInfo = JSON.parse(await readFile(path.join(extractedWorkbench, 'technical', 'product-source.json'), 'utf8'));
      if (sourceInfo.nativeSource) {
        const relative = path.relative(workspaceDir, sourceInfo.nativeSource);
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) imageReadRoot = sourceInfo.nativeSource;
      }
      if (sourceInfo.additionalSourceRoots !== undefined) {
        if (!Array.isArray(sourceInfo.additionalSourceRoots)) throw new Error('技术源目录清单无效');
        const owner = await realpath(workspaceDir);
        technicalSourceRoots = await Promise.all(sourceInfo.additionalSourceRoots.map(async value => {
          if (typeof value !== 'string') throw new Error('技术源目录定位无效');
          let root;
          try { root = await realpath(value); }
          catch (error) { throw new Error('技术源目录不可读取，请重新提取当前工程的资源', { cause: error }); }
          const relative = path.relative(owner, root);
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('技术源目录须位于当前工程内');
          return root;
        }));
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    onProgress?.({ technicalSourceRoots });
    const scriptAdapter = await loadScripts();
    const extractedScripts = scripts ?? (scriptAdapter ? await scriptAdapter.extractDisplayText(project.gameDir) : { units: [], binding: null });
    const seen = new Set();
    const rawUnits = [...extraction.units, ...(extractedScripts.units ?? [])].map((raw) => {
      const legacyId = raw.legacyId ?? raw.id;
      if (typeof legacyId !== 'string' || seen.has(legacyId) || typeof raw.source !== 'string') throw new Error('适配器返回重复 ID 或无效源文');
      seen.add(legacyId);
      return extractedUnit(id, raw, recordContexts);
    });
    const units = await withControlEvidence(rawUnits, extractedWorkbench, extractedScripts.binding, extraction.engine ?? probe.engine, { admitSourceContext });
    signal.throwIfAborted();
    const previousUnits = store.units(id);
    const incomingIndex = new Map(units.map(unit => [unit.id, unit]));
    if (previousUnits.length && ((!allowAdditional && previousUnits.length !== units.length) || previousUnits.some(unit => incomingIndex.get(unit.id)?.sourceHash !== unit.sourceHash))) throw new Error('原版源文已改变，请建立新项目以保留现有文字成果');
    const inventory = { textSyntaxProjection: 1, nativeManifestPath: path.join(extractedWorkbench, 'manifest.json'),
      reviewItems: compactReviewItems(extraction.reviewItems ?? []).map(item => ({ ...item, id: item.id ?? `candidate-${sha256(item).slice(0, 24)}` })),
      images: extraction.images ?? [], dynamicCandidates: extraction.dynamicCandidates ?? [], nativeCoverage: extraction.coverage,
      processedResources: extraction.processedResources ?? [], unitCount: units.length, kinds: [...new Set(units.map(unit => unit.kind))],
      capabilities: probe.capabilities, scriptUnits: extractedScripts.units?.length ?? 0 };
    const layout = { technicalSourceRoots, workbenchDir: extractedWorkbench, resourceRoot, imageReadRoot, scriptBinding: extractedScripts.binding,
      ...(extraction.engine === 'WOLF' ? { wolfNative: true } : {}),
      ...(extraction.rgssArchiveVersion === 3 ? { rgssArchiveVersion: 3 } : {}),
      inventory, sourceFingerprint: sha256({ native: extraction.sourceFingerprint ?? sha256(units.map(unit => [unit.legacyId, unit.sourceHash])),
        ...(extraction.lcfEngine ? { lcfEngine: extraction.lcfEngine } : {}),
        scripts: (extractedScripts.units ?? []).map(unit => [unit.id, sha256(unit.source)]) }) };
    onProgress?.({ ...layout, stage: '无改动回写验证' });
    const current = requiredProject(id);
    await workerCall('roundtrip', { projectId: id, workspaceDir: extractedWorkbench }, signal);
    const [rootDir, ...sourceRoots] = technicalReadRoots({ ...project, ...layout });
    const coverage = await scanResources({ projectId: id, rootDir, sourceRoots, decisions: current.coverageDecisions ?? [], inventory: { ...extraction, nativeManifestPath: path.join(extractedWorkbench, 'manifest.json'), reviewItems: layout.inventory.reviewItems, images: extraction.images ?? [] }, units, signal });
    await writeFile(path.join(extractedWorkbench, 'extraction-coverage.json'), JSON.stringify(coverage, null, 2));
    return { layout, coverage, units, extractedScripts };
  }

  async function readProjectLcfMode(project, signal) {
    if (project.engine !== lcfFamily || !project.workbenchDir) return project;
    try {
      const frozen = await frozenLcfMode(project.workbenchDir);
      signal?.throwIfAborted();
      if (project.lcfEngine !== undefined && project.lcfEngine !== frozen.lcfEngine) throw new Error('工程记录与工作台冻结的 LCF 版本冲突');
      if (frozen.lcfEngineSource === 'legacy-unconfirmed') {
        await workerCall('roundtrip', { projectId: project.id, workspaceDir: project.workbenchDir }, signal);
        signal?.throwIfAborted();
      }
      if (!project.lcfWorkbenchError && Object.entries(frozen).every(([key, value]) => project[key] === value)) return project;
      return updateProject(project.id, { ...frozen, lcfWorkbenchError: undefined,
        ...(project.lcfWorkbenchError ? { lastError: undefined, stage: project.prepared ? '文字工作台就绪' : project.stage } : {}) });
    } catch (error) {
      signal?.throwIfAborted();
      const message = `${errorMessage(error)}。请另建工程提取核对，现有工作台与人工定稿已保留。`;
      return updateProject(project.id, { lcfWorkbenchError: message, status: 'paused', stage: 'LCF 版本需要核对', lastError: message });
    }
  }

  async function reopenWolfResources(project) {
    if (project.engine !== 'WOLF' || !project.workbenchDir || !project.prepared) return;
    try {
      if (!project.wolfNative) {
        const manifest = await readFile(path.join(project.workbenchDir, 'manifest.json'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!manifest || JSON.parse(manifest).engine !== 'WOLF') return;
      }
      await workerCall('wolfEncodingEvidence', { projectId: project.id, workspaceDir: project.workbenchDir, gameDir: project.gameDir });
      if (!project.wolfNative) updateProject(project.id, { wolfNative: true });
      resolveIssues(project.id, ['wolf-resource']);
    } catch (error) {
      const message = errorMessage(error);
      updateProject(project.id, { wolfNative: true, status: 'paused', stage: 'WOLF 原生资源需要核对', lastError: message });
      addIssue(project.id, 'wolf-resource', message, undefined, 'error', { code: error.code });
    }
  }

  async function prepareProject({ gameDir, name, outputDir, workspaceParent, lcfEngine, sourceLanguage }, retryId, onStarted, supplied, startSignal) {
      if (lcfEngine !== undefined) checkLcfEngine(lcfEngine);
      if (!(await stat(gameDir)).isDirectory()) throw new Error('请选择游戏文件夹');
      startSignal?.throwIfAborted();
      if (lifecycle.closing || lifecycle.closed) throw new Error('工作台正在关闭');
      const id = retryId ?? randomUUID();
      if (retryId && preparing.has(id)) return detail(id);
      const previous = retryId ? availableProject(retryId) : undefined;
      const selected = lcfEngine ?? explicitLcfEngine(previous);
      const keepWorkbench = previous?.engine === lcfFamily && previous.workbenchDir && (previous.prepared || store.hasUnits(id));
      if (previous?.lcfWorkbenchError) throw new Error(previous.lcfWorkbenchError);
      if (keepWorkbench && hasLcfSupplements(previous)) throw new Error('本工作台已有补充资源，请另建工程按所选 LCF 版本核对；现有定稿已保留');
      const workspaceDir = previous?.workspaceDir ?? await createProjectWorkspace({ id, gameDir, workspaceParent });
      const attemptDir = previous ? path.join(workspaceDir, 'preparation', randomUUID()) : workspaceDir;
      await mkdir(attemptDir, { recursive: true });
      startSignal?.throwIfAborted();
      if (lifecycle.closing || lifecycle.closed) throw new Error('工作台正在关闭');
      if (preparing.has(id)) throw new Error('工程正在提取，请稍后核对版本');
      if (keepWorkbench && building.has(id)) throw new Error('请等待成品生成后核对 LCF 版本');
      const project = { ...previous, ...(typeof sourceLanguage === 'string' && sourceLanguage.trim() ? { sourceLanguage: sourceLanguage.trim() } : {}),
        ...(selected && !keepWorkbench ? { requestedLcfEngine: selected } : {}),
        id, name: name?.trim() || previous?.name || path.basename(gameDir), gameDir: path.resolve(gameDir), workspaceDir, storageLayout: PROJECT_LAYOUT,
        outputDir: outputDir ?? previous?.outputDir ?? path.dirname(workspaceDir), engine: previous?.engine ?? '识别中', prepared: keepWorkbench ? previous.prepared : false, nativeAttemptRevision: nativeRuntime.revision, status: 'preparing', stage: '识别引擎', createdAt: previous?.createdAt ?? now(), updatedAt: now(), targetLanguage: getSettings().targetLanguage };
      const controller = new AbortController();
      const { signal } = controller;
      let settled;
      preparing.set(id, { controller, done: new Promise((resolve) => { settled = resolve; }) });
      try {
      if (keepWorkbench) updateProject(id, { status: project.status, stage: project.stage });
      else { store.put('projects', project); emit(); }
      onStarted?.(detail(id));
      let nativePartial;
      try {
        const probe = supplied?.probe && supplied.probe.engine !== lcfFamily ? supplied.probe
          : await workerCall('probe', { gameDir: project.gameDir, projectId: id }, signal);
        const engine = typeof probe.engine === 'string' ? probe.engine : probe.engine?.id ?? probe.id ?? 'unknown';
        if (Array.isArray(probe.engines)) nativeRuntime.setEngines(probe.engines);
        updateCapability(engine, probe.capabilities);
        const isLcf = engine === lcfFamily;
        if (keepWorkbench && !isLcf) throw new Error('当前目录的引擎与原 LCF 工作台不同，请另建工程核对');
        updateProject(id, { engine, stage: '提取文字',
          ...(isLcf && !keepWorkbench ? { ...lcfFields(probe), requestedLcfEngine: selected, lcfSelectionRequired: false } : {}) });
        const requestedMode = { engine, lcfEngine: probe.lcfEngine, requestedLcfEngine: selected };
        const reuse = supplied?.extraction && matchesLcfMode(requestedMode, supplied.extraction)
          && (!isLcf || probe.lcfEngine && (!selected || selected === probe.lcfEngine));
        const extraction = reuse ? supplied.extraction : await workerCall('extract', { gameDir: project.gameDir, projectId: id,
          ...(isLcf && selected ? { lcfEngine: selected } : {}),
          workspaceDir: path.join(attemptDir, 'workbench'), nativeRecoveryCacheDir: path.join(workspaceDir, 'technical', 'native-recovery-cache'), allowEmpty: true }, signal);
        if (!Array.isArray(extraction.units)) throw new Error('适配器未提供可回写的文字单元');
        const stagedWorkbench = extraction.workspaceDir ?? extraction.workDir;
        let nativeStage, frozen;
        if (isLcf) {
          frozen = await frozenLcfMode(stagedWorkbench);
          if (!matchesLcfMode(requestedMode, frozen)
              || frozen.lcfEngine !== extraction.lcfEngine || frozen.lcfEngineSource !== extraction.lcfEngineSource) {
            throw Object.assign(new Error('LCF 提取结果与所选版本或工作台冻结记录冲突，请另建工程核对'), { code: 'LCF_ENGINE_CONFLICT' });
          }
        }
        nativePartial = extraction.nativeAttempt ? await registerNativeFailure({
          error: { code: 'NATIVE_PARTIAL_EVIDENCE', message: '原生提取保留了部分诊断材料，仍须正式回写验证', ...extraction.nativeAttempt },
          workspaceDir: stagedWorkbench ?? path.join(attemptDir, 'workbench'), projectDir: workspaceDir }) : undefined;
        if (stagedWorkbench) {
          const stagedFile = path.join(stagedWorkbench, 'technical', 'pinhao-native-extraction.json');
          await mkdir(path.dirname(stagedFile), { recursive: true });
          await writeFile(stagedFile, JSON.stringify({ probe, extraction }));
          nativeStage = { path: stagedFile, unitCount: extraction.units.length, revision: nativeRuntime.revision, status: 'extracted',
            ...(frozen ? { lcfEngine: frozen.lcfEngine } : {}), ...(nativePartial ? { nativePartial } : {}) };
          if (!keepWorkbench) updateProject(id, { nativeStage, ...frozen });
        }
        const { layout, units, coverage, extractedScripts } = await stageWorkbench({ project, probe, extraction,
          extractedWorkbench: stagedWorkbench ?? path.join(attemptDir, 'workbench'), scripts: supplied?.scripts,
          allowAdditional: supplied?.allowAdditional, signal, onProgress: keepWorkbench ? undefined : patch => updateProject(id, patch) });
        if (keepWorkbench) {
          // Only switch the writer after the independent workbench has verified every existing location and control.
          const existing = store.units(id), incoming = new Map(units.map(unit => [unit.id, unit]));
          if (existing.length !== units.length || existing.some(old => {
            const next = incoming.get(old.id);
            return !next || next.kind !== old.kind || sha256([old.context, old.tokens]) !== sha256([next.context, next.tokens]);
          })) throw new Error('两次提取的文字定位或控制符不同，请另建工程核对');
          const failure = extractionCoverageFailure(coverage, nativePartial?.repairBundle);
          const storyMaterial = await saveStoryMaterial(path.join(attemptDir, 'context'), buildStoryContext(existing, { sourceRevision: layout.sourceFingerprint }));
          signal.throwIfAborted();
          updateProject(id, { ...layout, ...frozen, storyMaterial, requestedLcfEngine: selected, nativeStage: { ...nativeStage, status: 'verified' },
            prepared: true, nativePrepared: true, coverage, stage: '文字工作台就绪', status: 'ready', lastError: undefined,
            adaptationRequest: failure ? { id: randomUUID(), nativeRevision: nativeRuntime.revision, failure } : undefined,
            adaptationProgress: undefined, adaptationDeferred: false, buildRepair: undefined, nativeDependencyFailure: undefined,
            ...(previous.publication ? { publication: { generation: previous.publication.generation + 1, workbenchDir: layout.workbenchDir } } : {}),
            lcfSelectionRequired: false, roundtripError: undefined });
          return detail(id);
        }
        // Adapter-required candidates never set needsAdaptation, so they request their own bounded window
        // instead of leaving the derived adapter job plan unreachable.
        const failure = extractionCoverageFailure(coverage, nativePartial?.repairBundle);
        updateProject(id, { coverage, reviewDiagnosticsVersion: REVIEW_DIAGNOSTICS_VERSION, adaptationRequest: failure
          ? { id: previous?.adaptationRequest?.id ?? randomUUID(), nativeRevision: nativeRuntime.revision, failure } : undefined });
        if (!units.length) {
          updateProject(id, { nativePrepared: true });
          const groups = coverage.nativeReviewIssues ?? [];
          const extractionComplete = !extraction.nativeAttempt || extraction.nativeAttempt.status === 'complete';
          if (engine === 'Unity' && failure && extractionComplete && !coverage.extractionIssues?.length && groups.length &&
              groups.every(group => ['csv_language_selection_required', 'json_language_selection_required'].includes(group.kind))) {
            updateProject(id, { status: 'ready', stage: languageReviewStage, lastError: undefined,
              nativeDependencyFailure: undefined, roundtripError: undefined, adaptationDeferred: false });
            resolveIssues(id, ['adapter', 'native-dependency']);
            return detail(id);
          }
          throw Object.assign(new Error('原生资源往返已完成，技术助手继续定位显示文字'), { code: 'ZERO_TEXT_UNITS' });
        }
        store.transaction(id, () => {
          const options = buttonOptions(requiredProject(id));
          const proofs = new Map(units.filter(unit => unit.nativeButtonProof).map(unit => [unit.id, provenButtonEquivalence(unit, options)]));
          units.forEach((unit, index) => {
            const old = store.unit(id, unit.id);
            const membership = old?.buttonEquivalence, source = membership?.sourceResult;
            const invalidated = membership?.groupKey && (!sameButtonProof(proofs.get(unit.id), membership)
              || source && !sameButtonProof(proofs.get(source.unitId), source));
            const next = old ? { ...unit, translation: old.translation, notes: old.notes, revision: old.revision, status: old.status,
              ...(old.locked !== undefined ? { locked: old.locked } : {}),
              ...(old.manualLock !== undefined ? { manualLock: old.manualLock } : {}),
              ...(old.confirmation !== undefined ? { confirmation: old.confirmation } : {}),
              ...(old.translationLanguage ? { translationLanguage: old.translationLanguage } : {}),
              ...(old.notesOrigin !== undefined ? { notesOrigin: old.notesOrigin } : {}),
              ...(membership ? { buttonEquivalence: invalidated ? { ...membership, invalidated: true } : membership } : {}),
              ...(old.termChoices !== undefined ? { termChoices: old.termChoices } : {}),
              ...(old.terminologyReview !== undefined ? { terminologyReview: old.terminologyReview } : {}),
              ...(old.terminologyNormalization !== undefined ? { terminologyNormalization: old.terminologyNormalization } : {}),
              ...(old.lockedNameReviews !== undefined ? { lockedNameReviews: old.lockedNameReviews } : {}),
              ...((!invalidated || !sampledCoverage(old.reviewCoverage)) && old.reviewCoverage !== undefined ? { reviewCoverage: old.reviewCoverage } : {}),
              ...(old.buttonReuseFallback !== undefined ? { buttonReuseFallback: old.buttonReuseFallback } : {}),
              ...(old.review !== undefined ? { review: old.review } : {}) } : unit;
            validateTranslation(next, next.translation); store.putUnit(id, next, index);
            if (!old) store.addRevision(id, next);
          });
        });
        const storyMaterial = await saveStoryMaterial(path.join(workspaceDir, 'context'), projectStory(id));
        updateProject(id, { storyMaterial });
        for (const issue of extractedScripts.issues ?? []) addIssue(id, 'script-review', `${issue.file}${issue.line ? `:${issue.line}` : ''}：${issue.message}`);
        reportExtractionIssues(id, extraction);
        resolveIssues(id, ['adapter']);
        updateProject(id, { prepared: true, nativePrepared: true, ...(isLcf ? { lcfSelectionRequired: false } : {}), nativeStage: { ...requiredProject(id).nativeStage, status: 'verified' },
          adaptationDeferred: false, nativeDependencyFailure: undefined, roundtripError: undefined, status: 'ready', stage: '文字工作台就绪', lastError: undefined });
      } catch (error) {
        if (keepWorkbench) {
          updateProject(id, { status: previous.status, stage: previous.stage, lastError: `${errorMessage(error)}。现有工作台与人工定稿已保留。` });
          return detail(id);
        }
        if (['LCF_ENGINE_UNCONFIRMED', 'LCF_ENGINE_CONFLICT', 'LCF_ENGINE_INVALID'].includes(error.code)) {
          updateProject(id, { status: 'paused', stage: '请核对 LCF 版本', lcfSelectionRequired: true, nativeStage: undefined,
            adaptationRequest: undefined, lastError: errorMessage(error) });
          return detail(id);
        }
        let nativeFailure;
        try { nativeFailure = await registerNativeFailure({ error, workspaceDir: path.join(attemptDir, 'workbench'), projectDir: workspaceDir }); }
        catch (invalidArtifact) { error = invalidArtifact; nativeFailure = { code: error.code, message: errorMessage(error) }; }
        if (nativePartial?.repairBundle && !nativeFailure.repairBundle) nativeFailure = { ...nativeFailure, repairBundle: nativePartial.repairBundle };
        if (!signal.aborted && !isNativeDependencyFailure(error)) {
          updateProject(id, { nativeDependencyFailure: undefined });
          resolveIssues(id, ['native-dependency']);
        }
        if (signal.aborted) updateProject(id, { status: 'paused', stage: '准备已取消', lastError: undefined });
        else if (isNativeDependencyFailure(error)) {
          updateProject(id, { status: 'paused', stage: '原生工具需要处理', lastError: errorMessage(error),
            nativeDependencyFailure: { ...nativeFailure, environmentFingerprint: nativeRuntime.revision }, adaptationRequest: previous?.adaptationRequest });
          addIssue(id, 'native-dependency', errorMessage(error), undefined, 'error');
        }
        else if (storageFailure(error)) {
          updateProject(id, { status: 'paused', stage: '工作磁盘需要处理', lastError: storageFailureMessage });
        } else if (hostFailure(error)) {
          updateProject(id, { status: 'paused', stage: '已保存材料需要核对', lastError: errorMessage(error) });
        } else {
          updateProject(id, { status: 'failed', stage: '技术适配就绪', lastError: errorMessage(error), adaptationRequest: { id: previous?.adaptationRequest?.id ?? randomUUID(), nativeRevision: nativeRuntime.revision, failure: nativeFailure } });
          addIssue(id, 'adapter', errorMessage(error), undefined, 'error');
        }
      }
      return detail(id);
      } finally { preparing.delete(id); settled(); }
  }

  return { stageWorkbench, readProjectLcfMode, reopenWolfResources, prepareProject };
}
