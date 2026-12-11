import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runTextRequestBudget } from '../provider.mjs';
import { sha256 } from '../../exchange/index.mjs';
import { scanTerminology, glossaryConflicts } from '../glossary.mjs';
import { lcfFamily, checkLcfEngine, explicitLcfEngine } from '../lcf-version.mjs';
import { nativeWorkerError } from '../../technical/adaptation/native-failure.mjs';
import { findMissingClueFiles } from '../missing-clues.mjs';
import { isAutomationProtected } from '../review-contract.mjs';
import { clearTextRecovery, assertReviewRoundIdentity } from '../review-round.mjs';
import { groupReviewDiagnostics } from '../../technical/review-diagnostics.mjs';
import { modelConnectionIdentityFields } from '../model-reasoning.mjs';
import { createRunScope } from '../unit-grouping.mjs';
import { roles, menuReviewPercent } from './settings.mjs';
import { skipRetryLimit, pendingTranslation, isReviewIssue } from './text-material.mjs';
import { clone } from './project-state.mjs';
import { compactReviewItems } from './project-preparation.mjs';

function normalizeMissingClues(input) {
  if (input === undefined) return;
  const values = Array.isArray(input) ? input : [input];
  if (!values.length || values.length > 16) throw new Error('漏句线索须提供 1 至 16 条');
  const clues = new Set();
  for (const value of values) {
    if (typeof value !== 'string') throw new Error('每条漏句线索须为文字');
    const clue = value.trim();
    if (!clue || clue.length > 512) throw new Error('每条漏句线索去除首尾空白后长度须为 1 至 512');
    clues.add(clue);
  }
  return [...clues];
}

export function createRunControls({
  projectState, connections, nativeRuntime, issues, views, reviewPlanning, taskPlanning, adaptation,
  preparation, planning, slots, building, preparing, buildControllers, operations, cleaning, refusals,
  textRecovery, assertAdaptationAllowance, recollection, wake, clearAdaptationWake, revokeStarts, emit,
}) {
  const { store, textSnapshot, requiredProject, availableProject, updateProject } = projectState;
  const { getSettings, configuredConnection, connectionFor } = connections;
  const {
    applyNativeCatalog, technicalReadRoots, scanResources, adaptationRetryContext,
    refreshVerificationCapabilities, workerCall,
  } = nativeRuntime;
  const { addIssue, skipKeyFor, updateReviewIssue } = issues;
  const { detail } = views;
  const { currentNameChecks } = reviewPlanning;
  const { plan } = taskPlanning;
  const { deferRemainingAdaptation } = adaptation;
  const { readProjectLcfMode, prepareProject } = preparation;

  const commands = {
    async continueAvailableText({ projectId, mode, allowTextBudgetIncrease = [], allowTextBudgetClear = [], acknowledgeAwaitingRequestIds = [] }, signal) {
      const project = availableProject(projectId);
      if (project.lcfSelectionRequired || project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError ?? project.lastError ?? '请先确认 LCF 版本');
      if (project.status === 'running' || preparing.has(projectId)) throw new Error('请先暂停当前制作，再切换处理阶段');
      while (slots.hasProject(projectId) || building.has(projectId)) {
        signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      signal.throwIfAborted();
      await deferRemainingAdaptation(projectId, signal);
      signal.throwIfAborted();
      return commands.startProject({ projectId, mode, allowTextBudgetIncrease, allowTextBudgetClear, acknowledgeAwaitingRequestIds }, signal);
    },
    async retryAdaptation({ projectId, missingClues, recheck = false, lcfEngine }, signal) {
      const clues = normalizeMissingClues(missingClues);
      if (typeof recheck !== 'boolean') throw new Error('重查选项 recheck 须为布尔值');
      let project = availableProject(projectId);
      if (project.status === 'running' || preparing.has(projectId)) throw new Error('请先暂停当前制作，再补充剩余资源');
      if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
      if (lcfEngine !== undefined) {
        checkLcfEngine(lcfEngine);
        if (project.engine !== lcfFamily) throw new Error('仅 RPG Maker 2000/2003 工程可以选择 LCF 版本');
        if (building.has(projectId) || slots.hasProject(projectId)) throw new Error('请等待当前操作结束后核对 LCF 版本');
        project = await readProjectLcfMode(project, signal);
        signal.throwIfAborted();
        if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
        return prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir, lcfEngine }, projectId, undefined, undefined, signal);
      }
      if (project.lcfSelectionRequired) throw new Error(project.lastError ?? '请先确认 LCF 版本');
      project = await refreshVerificationCapabilities(project, signal);
      signal.throwIfAborted();
      // continueAvailableText leaves the old technical request attached while the user
      // finishes and exports with the text already available. A real-machine missing
      // line must be able to reopen that request; it is a deliberate supplemental pass,
      // not an attempt to add clues to an ordinary in-progress project.
      const deferredAfterContinue = Boolean(clues && project.engine !== 'Unity' && project.adaptationDeferred === true
        && project.adaptationRequest && (project.status === 'completed' || store.all('builds', projectId).length > 0));
      if (clues && (project.engine === 'Unity'
          || project.adaptationRequest && !deferredAfterContinue && sha256(clues) !== sha256(project.adaptationRequest.missingClues ?? []))) {
        throw new Error('新漏句线索适用于已结案的非 Unity 工程');
      }
      const locateClueFiles = async target => {
        try { return await findMissingClueFiles({ roots: technicalReadRoots(target), clues, signal }); }
        catch (error) { if (error?.name === 'AbortError') throw error; return []; }
      };
      if (deferredAfterContinue) {
        const missingClueFiles = await locateClueFiles(project);
        signal.throwIfAborted();
        // The old request may have exhausted its own HTTP/window accounting. Start a
        // fresh supplemental request so the reported lines get a real recheck budget.
        store.transaction(projectId, () => {
          updateProject(projectId, {
            adaptationRequest: { id: randomUUID(), nativeRevision: nativeRuntime.revision, kind: 'incremental-recheck', missingClues: clues,
              ...(missingClueFiles.length ? { missingClueFiles } : {}),
              failure: { code: 'INCREMENTAL_RECHECK', message: '请按漏句线索补充尚未接入的显示文字', triggers: project.coverage?.triggers ?? [] } },
            adaptationProgress: { status: 'needs-review', retryable: true, blocked: false, reason: '准备重查遗漏文字' },
            adaptationDeferred: false, lastError: undefined,
          });
        });
        project = requiredProject(projectId);
      } else if (!project.adaptationRequest) {
        assertAdaptationAllowance(project);
        const workbenchDir = project.workbenchDir;
        const incrementalRecheck = project.engine !== 'Unity' && (recheck || Boolean(clues));
        let inventory = project.inventory, projected;
        if (incrementalRecheck) {
          if (!project.prepared || !workbenchDir) throw new Error('请先完成工作台准备，再重查遗漏文字');
        } else {
          if (project.engine !== 'Unity' || !(project.prepared || project.nativePrepared) || !project.nativeStage?.path || !workbenchDir) throw new Error('当前资源适配已完成');
          projected = await workerCall('native_review', { projectId, workspaceDir: workbenchDir, acceptedOnly: true, coverageOnly: true }, signal);
          signal.throwIfAborted();
          if (!Array.isArray(projected?.reviewItems)) throw new Error('原生显示覆盖检查需要返回完整待处理清单');
          inventory = { ...inventory, reviewItems: compactReviewItems(projected.reviewItems) };
        }
        const coverage = await scanResources({ projectId, rootDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'),
          sourceRoots: [...(project.imageReadRoot ? [path.resolve(project.gameDir, project.resourceRoot ?? '.')] : []), ...(project.technicalSourceRoots ?? [])],
          inventory: { ...inventory, coverage: inventory.nativeCoverage }, units: textSnapshot(projectId).units,
          decisions: project.coverageDecisions ?? [], scanCache: false, signal });
        signal.throwIfAborted();
        project = requiredProject(projectId);
        if (project.workbenchDir !== workbenchDir || project.adaptationRequest || project.status === 'running' || preparing.has(projectId)) throw new Error('项目已开始其他制作，请暂停后重新检查遗漏文字');
        const missingClueFiles = clues && incrementalRecheck ? await locateClueFiles(project) : [];
        signal.throwIfAborted();
        const needsAdaptation = incrementalRecheck || coverage.needsAdaptation || (coverage.summary?.adapterCandidates ?? 0) > 0;
        store.transaction(projectId, () => {
          const failure = { code: incrementalRecheck ? 'INCREMENTAL_RECHECK' : 'EXTRACTION_COVERAGE',
            message: incrementalRecheck ? '请重查玩家可见文字，仅补充尚未接入的显示位置' : '资源覆盖记录发现显示文字缺口', triggers: coverage.triggers };
          updateProject(projectId, { inventory, coverage, ...(needsAdaptation ? {
            adaptationRequest: { id: randomUUID(), nativeRevision: nativeRuntime.revision, failure, ...(incrementalRecheck ? { kind: 'incremental-recheck' } : {}), ...(clues ? { missingClues: clues } : {}),
              ...(missingClueFiles.length ? { missingClueFiles } : {}) },
            adaptationProgress: { status: 'needs-review', retryable: true, blocked: false, reason: incrementalRecheck ? '准备重查遗漏文字' : '发现尚未提取的文字，准备继续处理' }, adaptationDeferred: false,
          } : {}) });
          if (projected) updateReviewIssue(projectId, groupReviewDiagnostics(projected.reviewItems));
        });
        if (!needsAdaptation) return detail(projectId);
        project = requiredProject(projectId);
      } else {
        assertAdaptationAllowance(project);
        if (clues && !project.adaptationRequest.missingClueFiles?.length) {
          const missingClueFiles = await locateClueFiles(project);
          signal.throwIfAborted();
          if (missingClueFiles.length) {
            updateProject(projectId, { adaptationRequest: { ...project.adaptationRequest, missingClueFiles } });
            project = requiredProject(projectId);
          }
        }
      }
      if (project.adaptationProgress?.blocked && project.adaptationRequest.retryContext === adaptationRetryContext(project)) throw Object.assign(new Error(project.adaptationProgress.reason ?? '已保存具体阻碍，请先补充所需条件'), {
        code: project.adaptationProgress.stopReasonCode ?? 'ADAPTATION_PENDING', blockedNeeds: project.adaptationProgress.blockedNeeds,
        candidateId: project.adaptationProgress.candidateId, validationId: project.adaptationProgress.validationId });
      updateProject(projectId, { adaptationDeferred: false });
      return commands.startProject({ projectId, retryAdaptation: true }, signal);
    },
    async startProject({ projectId, mode, retryAdaptation = false, allowTextBudgetIncrease = [], allowTextBudgetClear = [], acknowledgeAwaitingRequestIds = [] }, signal) {
      signal.throwIfAborted();
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      let project = availableProject(projectId);
      const requestedWindow = project.runConfig?.windowId;
      const reprepare = staged => prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir },
        projectId, undefined, staged, signal);
      if (preparing.has(projectId)) return detail(projectId);
      if (project.lcfSelectionRequired || project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError ?? project.lastError ?? '请先确认 LCF 版本');
      if (project.nativeDependencyFailure || nativeRuntime.catalogAvailable && (project.prepared === false || retryAdaptation)) {
        const catalog = await workerCall('catalog', {}, signal);
        signal.throwIfAborted();
        applyNativeCatalog(catalog);
        emit('catalog');
        signal.throwIfAborted();
      }
      if (project.nativeDependencyFailure) {
        if (project.nativeDependencyFailure.environmentFingerprint === nativeRuntime.revision) throw nativeWorkerError(project.nativeDependencyFailure);
        updateProject(projectId, { nativeRetryRevision: nativeRuntime.revision });
        return reprepare();
      }
      const reusableStage = project.nativeStage?.revision === nativeRuntime.revision && (project.engine !== lcfFamily
        || project.nativeStage.lcfEngine && project.nativeStage.lcfEngine === (explicitLcfEngine(project) ?? project.lcfEngine));
      const nativeRetryConsumed = project.nativeRetryRevision === nativeRuntime.revision || reusableStage
        || (project.nativeRetried === true && project.nativeAttemptRevision === nativeRuntime.revision);
      if (project.prepared === false && !project.nativePrepared && reusableStage && project.nativeRetryRevision !== nativeRuntime.revision) {
        const relative = path.relative(project.workspaceDir, project.nativeStage.path);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('原生暂存结果需要位于当前项目内');
        const staged = JSON.parse(await readFile(project.nativeStage.path, { encoding: 'utf8', signal }));
        signal.throwIfAborted();
        updateProject(projectId, { nativeRetryRevision: nativeRuntime.revision });
        const retried = await reprepare(staged);
        signal.throwIfAborted();
        project = requiredProject(projectId);
        if (project.prepared) return retried;
      }
      if (project.prepared === false && project.adaptationRequest && (project.adaptationRequest.nativeRevision !== nativeRuntime.revision || (!project.nativePrepared && !nativeRetryConsumed))) {
        updateProject(projectId, { nativeRetryRevision: nativeRuntime.revision, adaptationRequest: { ...project.adaptationRequest, nativeRevision: nativeRuntime.revision } });
        const retried = await reprepare();
        signal.throwIfAborted();
        project = requiredProject(projectId);
        if (project.prepared) return retried;
      }
      if (!project.adaptationRequest && (project.prepared === false || !project.workbenchDir || !store.counts(projectId).total)) return reprepare();
      project = await refreshVerificationCapabilities(project, signal);
      signal.throwIfAborted();
      if (!project.adaptationDeferred && project.adaptationProgress?.blocked && project.adaptationRequest?.retryContext === adaptationRetryContext(project)) throw Object.assign(new Error(project.adaptationProgress.reason ?? '已保存具体阻碍，请先补充所需条件'), {
        code: project.adaptationProgress.stopReasonCode ?? 'ADAPTATION_PENDING', blockedNeeds: project.adaptationProgress.blockedNeeds,
        candidateId: project.adaptationProgress.candidateId, validationId: project.adaptationProgress.validationId });
      const continuing = project.status === 'paused' || Boolean(project.textRound && project.textRound.phase !== 'committed');
      mode ??= continuing ? project.runConfig?.mode ?? 'all' : 'all';
      if (!['all', 'translation', 'proofreading', 'review-issues', 'repair'].includes(mode)) throw new Error('制作阶段无效');
      if (project.status === 'running') {
        if (mode !== (project.runConfig?.mode ?? 'all')) throw new Error('请先暂停当前阶段');
        return detail(projectId);
      }
      await planning.get(projectId);
      signal.throwIfAborted();
      while (requiredProject(projectId).runConfig?.windowId === requestedWindow
          && (slots.hasProject(projectId) || building.has(projectId))) {
        await new Promise(resolve => setTimeout(resolve, 10));
        signal.throwIfAborted();
      }
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      if (requiredProject(projectId).runConfig?.windowId !== requestedWindow) return detail(projectId);
      assertReviewRoundIdentity(requiredProject(projectId), () => store.tasks(projectId));
      const commitStart = action => {
        signal.throwIfAborted();
        return store.transaction(projectId, () => {
          signal.throwIfAborted();
          const current = availableProject(projectId);
          if (current.status === 'running' || current.status !== project.status || preparing.has(projectId)
              || current.runConfig?.windowId !== requestedWindow || current.adaptationRequest?.id !== project.adaptationRequest?.id
              || current.adaptationDeferred !== project.adaptationDeferred) return false;
          action(current);
          return true;
        });
      };
      const planStartedProject = async () => {
        signal.throwIfAborted();
        await plan(projectId);
        signal.throwIfAborted();
        wake();
        return detail(projectId);
      };
      if ((!project.adaptationDeferred && project.adaptationRequest?.kind === 'incremental-recheck')
          || (retryAdaptation && project.adaptationRequest && (project.runConfig?.extractionOnly || !configuredConnection('translation').model || !store.counts(projectId).total))) {
        const technical = clone(configuredConnection('technical'));
        await connectionFor('technical', technical);
        const started = commitStart(current => updateProject(projectId, { status: 'running', stage: '正在提取文字', lastError: undefined,
          runConfig: { extractionOnly: true, targetLanguage: getSettings().targetLanguage, textRequestBudget: current.runConfig?.textRequestBudget, connections: { technical } } }));
        return started ? planStartedProject() : detail(projectId);
      }
      const reviewOnly = ['proofreading', 'review-issues'].includes(mode);
      const proofreading = reviewOnly || (mode !== 'translation' && getSettings().proofreading);
      if (!reviewOnly) await connectionFor('translation');
      signal.throwIfAborted();
      if (proofreading || mode === 'repair') await connectionFor('proofreading');
      signal.throwIfAborted();
      if (project.adaptationRequest && !project.adaptationDeferred) await connectionFor('technical');
      signal.throwIfAborted();
      const languageChanged = (project.runConfig?.targetLanguage ?? project.targetLanguage) !== getSettings().targetLanguage;
      if (languageChanged && ['proofreading', 'review-issues', 'repair'].includes(mode)) throw new Error('目标语言已改变，请先翻译当前项目');
      const resuming = continuing && mode === (project.runConfig?.mode ?? 'all') && !languageChanged;
      const previousLanguage = project.runConfig?.targetLanguage ?? project.targetLanguage;
      const allText = store.units(projectId).map(unit => languageChanged && previousLanguage && isAutomationProtected(unit)
        && ['translated', 'proofread'].includes(unit.status) && !unit.translationLanguage ? { ...unit, translationLanguage: previousLanguage } : unit);
      const glossary = resuming && project.nameGlossary ? project.nameGlossary : scanTerminology(allText, project.nameGlossary, getSettings().targetLanguage);
      const questionIds = new Set(store.all('issues', projectId).filter(isReviewIssue).map(issue => issue.unitId));
      const eligibleReview = unit => !isAutomationProtected(unit)
        && (['translated', 'proofread'].includes(unit.status) || unit.status === 'skipped' && unit.skipRole === 'proofreading');
      if (reviewOnly && !resuming) {
        for (const check of currentNameChecks(project, allText, glossary, allText.filter(eligibleReview))) questionIds.add(check.unitId);
      }
      const questionTargets = allText.filter(unit => eligibleReview(unit) && (unit.review?.status === 'needs_evidence' || questionIds.has(unit.id)));
      const scopeUnitIds = resuming ? project.runConfig?.scopeUnitIds : mode === 'review-issues'
        ? questionTargets.map(unit => unit.id)
        : mode === 'proofreading' ? allText.filter(eligibleReview).map(unit => unit.id) : mode === 'repair' ? allText.filter((unit) => unit.status === 'skipped' || glossaryConflicts(unit, unit.translation, glossary).length).map((unit) => unit.id) : undefined;
      const inScope = createRunScope(scopeUnitIds);
      if (reviewOnly && !scopeUnitIds?.length) throw new Error(mode === 'review-issues' ? '当前项目没有待定向重审的文字疑点' : '当前项目尚无可校对的译文');
      const skippedExhausted = [], parked = [];
      const started = commitStart(previous => {
        assertReviewRoundIdentity(previous, () => store.tasks(projectId));
        if (Array.isArray(acknowledgeAwaitingRequestIds) && acknowledgeAwaitingRequestIds.length) {
          store.acknowledgeTextRequests(projectId, acknowledgeAwaitingRequestIds);
        }
        const windowId = randomUUID();
        if (languageChanged) for (const unit of allText) if (isAutomationProtected(unit) && unit.translationLanguage) store.putUnit(projectId, unit);
        const failedTasks = store.tasks(projectId, { statuses: ['skipped', 'paused'] });
        for (const unit of store.units(projectId)) if (!isAutomationProtected(unit) && inScope(unit) && (languageChanged || unit.status === 'skipped' || (reviewOnly && !resuming))) {
          const failed = failedTasks.findLast((task) => task.input?.some((input) => input.id === unit.id && input.revision === unit.revision));
          const role = unit.skipRole ?? failed?.role;
          if (!languageChanged && resuming && mode !== 'repair' && unit.status === 'skipped'
              && unit.skipKey === skipKeyFor(projectId, unit, role)) continue;
          const status = !languageChanged && (reviewOnly || role === 'proofreading') ? 'translated' : 'pending';
          // A unit whose own text keeps failing the same local check is not bought again; an edited
          // revision, a new role or a new target language starts a fresh count through skipRecord.
          const exhausted = status === 'pending' && !languageChanged && unit.status === 'skipped'
            && (unit.skipCount ?? 0) >= skipRetryLimit && unit.skipKey === skipKeyFor(projectId, unit, role);
          if (exhausted) { if (!unit.skipExhausted) store.putUnit(projectId, { ...unit, skipExhausted: true }); skippedExhausted.push({ id: unit.id }); continue; }
          store.putUnit(projectId, { ...unit, status, skipRole: undefined, skipExhausted: undefined,
            ...((languageChanged || reviewOnly) ? { reviewCoverage: undefined } : {}) });
        }
        // A pending unit that already spent its failure cycles is parked for the same reason: a
        // continuation may not bill identical work again. Editing it or the glossary clears the tally.
        for (const unit of store.units(projectId)) {
          if (!pendingTranslation(unit) || !inScope(unit) || languageChanged || reviewOnly) continue;
          if ((unit.skipCount ?? 0) < skipRetryLimit || unit.skipKey !== skipKeyFor(projectId, unit, unit.skipRole)) continue;
          store.putUnit(projectId, { ...unit, status: 'skipped', skipExhausted: true });
          parked.push({ id: unit.id });
        }
        for (const task of store.tasks(projectId, { statuses: ['skipped', 'failed', 'paused', 'queued', 'stale'] })) {
          if (resuming && mode !== 'repair' && !languageChanged && task.status === 'skipped') {
            const connectionRole = task.role === 'proofreading' ? 'translation' : task.role;
            const selected = getSettings().roles[connectionRole]?.useShared ? getSettings().connection : getSettings().roles[connectionRole]?.connection;
            const sameConnection = sha256([task.connection?.baseUrl, task.connection?.model, task.connection?.keyCipher, ...modelConnectionIdentityFields(task.connection)])
              === sha256([selected?.baseUrl, selected?.model, selected?.keyCipher, ...modelConnectionIdentityFields(selected)]);
            if (sameConnection && (task.reviewRoundId || task.unitIds.every(id => store.unit(projectId, id)?.status !== 'pending'))) continue;
          }
          store.putTask(projectId, { ...clearTextRecovery(task), textRecoveryWindowId: windowId,
            status: ['glossary', 'glossary-repair'].includes(task.kind) ? 'cancelled' : 'paused' });
        }
        updateProject(projectId, { status: 'running', stage: { all: '翻译与校对', translation: '翻译', proofreading: '校对', 'review-issues': '定向重审疑点', repair: '定向补漏' }[mode], lastError: undefined, targetLanguage: getSettings().targetLanguage,
          semanticPreparation: languageChanged ? undefined : project.semanticPreparation,
          textRound: resuming ? previous.textRound : undefined,
          nameGlossary: glossary, runConfig: { windowId, runId: resuming ? project.runConfig?.runId ?? randomUUID() : randomUUID(),
            reviewRoundId: resuming ? previous.textRound?.id ?? null : null, mode, ...(scopeUnitIds ? { scopeUnitIds } : {}), targetLanguage: getSettings().targetLanguage, translationStyle: getSettings().translationStyle || '', proofreading, processImages: getSettings().processImages,
            lowRiskMenuReviewPercent: mode === 'all' ? menuReviewPercent(resuming ? project.runConfig?.lowRiskMenuReviewPercent : getSettings().lowRiskMenuReviewPercent) : 0,
            textRequestBudget: runTextRequestBudget(getSettings().textRequestBudget, requiredProject(projectId).runConfig?.textRequestBudget, { allowIncrease: allowTextBudgetIncrease, allowClear: allowTextBudgetClear }), connections: Object.fromEntries(roles.map(role => [role, clone(configuredConnection(role))])) } });
      });
      if (!started) return detail(projectId);
      signal.throwIfAborted();
      textRecovery.delete(projectId); refusals.set(projectId, 0);
      for (const unit of [...skippedExhausted, ...parked]) addIssue(projectId, 'local-skip', `该条文字已连续 ${skipRetryLimit} 次未通过本地校验，本次继续保留原状、不再重复请求；请手动修改译文、术语或更换模型后再试`, unit.id);
      return planStartedProject();
    },
    async pauseProject({ projectId }) {
      if (preparing.has(projectId)) return commands.cancelProject({ projectId });
      revokeStarts(projectId);
      clearAdaptationWake(projectId);
      textRecovery.delete(projectId);
      updateProject(projectId, { status: 'paused', stage: '已暂停' });
      slots.cancelProject(projectId);
      for (const task of store.tasks(projectId, { statuses: ['queued'] })) store.putTask(projectId, { ...task, status: 'paused' });
      return detail(projectId);
    },
    async cancelProject({ projectId }) {
      revokeStarts(projectId);
      requiredProject(projectId);
      clearAdaptationWake(projectId);
      textRecovery.delete(projectId);
      const preparation = preparing.get(projectId);
      updateProject(projectId, { status: 'paused', stage: preparation ? '正在取消准备' : '正在暂停', lastError: undefined });
      preparation?.controller.abort();
      recollection.cancel(projectId);
      buildControllers.get(projectId)?.abort();
      slots.cancelProject(projectId);
      for (const task of store.tasks(projectId, { statuses: ['queued'] })) store.putTask(projectId, { ...task, status: 'paused' });
      await preparation?.done;
      await planning.get(projectId);
      await Promise.allSettled([...operations.values()].filter((operation) => operation.projectId === projectId).map((operation) => operation.promise));
      while (slots.hasProject(projectId) || building.has(projectId)) await new Promise((resolve) => setTimeout(resolve, 10));
      updateProject(projectId, { status: 'paused', stage: preparation ? '准备已取消' : '已暂停', lastError: undefined });
      return detail(projectId);
    },
  };
  return commands;
}
