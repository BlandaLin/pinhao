import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { taskPrompt, PROMPT_VERSION, normalizeFragmentTranslation } from '../provider.mjs';
import { createPendingReferenceSelector } from '../text-references.mjs';
import { sha256 } from '../../exchange/index.mjs';
import { bindWolfRejections } from '../wolf-export.mjs';
import { terminologyHints, relevantGlossary, incrementalTerminologyCandidates } from '../glossary.mjs';
import { packRequestBatches, preparedRequestBatch, createRequestReferenceSelector, createReviewQuestionReader } from '../request-batches.mjs';
import { reconcileCandidates } from '../result-acceptance.mjs';
import { isTransientRequestFailure } from '../request-recovery.mjs';
import { translationTaskCredit } from '../progress.mjs';
import {
  createDependencySnapshot, dependencyHash, createSemanticState, freshSemanticPreparation,
  publishSemanticDecisions, createReadReceipt, buttonReuseInput, buttonReuseInputMatches,
} from '../semantic-state.mjs';
import { isAutomationProtected } from '../review-contract.mjs';
import { textRequestLimits } from '../text-capacity.mjs';
import { projectEvidenceReplies } from '../semantic-tools.mjs';
import {
  reviewScopes, reviewView, reviewScopeVersion, reviewGlossary, reviewResolutionScopes, changedReviewIds,
  reviewPageTask, savedReviewIds, reviewStoryForReading, partitionReviewScene, reviewPageFreshness,
  inheritSceneReading, textRecoveryFailure, parkedReviewPage, remainingNativeRepair,
} from '../review-round.mjs';
import { storyMaterialEntrypoints } from '../../exchange/story.mjs';
import { shrinkTextPage, textRetryPage, textTargetGroups, textPageCapacityFailure, retainTaskUnits } from '../unit-grouping.mjs';
import { now } from './project-state.mjs';
import {
  textStructureFailure, hostFailure, stopsTextWindow, textStopError, durableTextStop, textCapacityFailure,
  asError, failureDetails,
} from './failures.mjs';
import { validateTextTranslation, verifiedCandidates, acceptedTextIds, modelNotes } from './text-material.mjs';
import { promptVoiceBinding } from './voice.mjs';

export function createTaskExecution({
  projectState, connections, issues, nativeRuntime, buttons, voice, textMaterial, textRequests, reviewPlanning,
  adaptation, imageTasks, lifecycle, active, refusals, textPausePending,
  emit, errorMessage,
}) {
  const {
    reviewWrites, store, textSnapshot, requiredProject, updateProject, commitUnit, projectStory,
  } = projectState;
  const { getSettings, connectionFor, projectStyle } = connections;
  const {
    addIssue, resolveIssues, resolveTaskIssues, skipCycle, skipRecord, pauseAfterTextResponses,
  } = issues;
  const { workerCall } = nativeRuntime;
  const {
    buttonOptions, translationOwners, releaseButtonTarget, distributeButtonResult, acceptedButtonResult,
  } = buttons;
  const { refreshProjectVoice, acceptVoiceCandidates, voicePromptOptions } = voice;
  const { taskDependenciesFresh, taskMaterialFresh, retainFreshCandidates } = textMaterial;
  const { currentEvidenceUnits, requestRecords } = textRequests;
  const { saveReviewProgress, loadRound, reviewCandidateVersion } = reviewPlanning;
  const { executeTechnical } = adaptation;
  const { executeImages } = imageTasks;

  const reviewViews = new WeakMap();

  async function executeReviewTask(initial, signal) {
    const projectId = initial.projectId;
    let task = { ...initial, status: 'running' };
    const round = await loadRound(projectId);
    if (!round || round.id !== task.reviewRoundId || round.stage !== task.reviewStage) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const { stage } = round, story = reviewStoryForReading(round.story);
    const unitVersion = store.unitVersion(projectId), candidateVersion = reviewCandidateVersion(projectId, stage);
    const viewIsCurrent = () => {
      const pointer = requiredProject(projectId).textRound, checked = reviewPlanning.lastRoundCheck(projectId), cached = reviewPlanning.cachedRound(projectId);
      return pointer?.id === round.id && pointer.phase === stage && cached?.path === pointer.path && cached.round === round
        && checked?.id === round.id && checked.version === unitVersion && store.unitVersion(projectId) === unitVersion
        && reviewCandidateVersion(projectId, stage) === candidateVersion;
    };
    if (!viewIsCurrent()) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    const scope = (stage === 'resolve' ? reviewResolutionScopes(round, tasks) : reviewScopes(round, stage, tasks)).find(item => item.id === task.reviewScopeId);
    if (!scope) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    let snapshot = reviewViews.get(round);
    if (snapshot?.stage !== stage || snapshot.unitVersion !== unitVersion || snapshot.candidateVersion !== candidateVersion) {
      const view = reviewView(round, tasks, stage);
      snapshot = { stage, unitVersion, candidateVersion, view, byId: new Map(view.units.map(unit => [unit.id, unit])),
        get selectReferences() { return this.selector ??= createRequestReferenceSelector(view.units, { story }); } };
      reviewViews.set(round, snapshot);
    }
    const { view, byId } = snapshot;
    task = inheritSceneReading(task, view.units, tasks);
    if (reviewScopeVersion(round, scope, tasks, stage, byId) !== task.reviewScopeVersion) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const reviewTerms = task.reviewStage === 'scene' ? round.glossary : reviewGlossary(round, tasks);
    const scopeUnits = task.unitIds.map(id => byId.get(id)).filter(Boolean), targets = new Set(task.unitIds);
    const linkedGroups = new Set(scopeUnits.map(unit => unit.context?.syncGroup).filter(Boolean));
    const linkedReferences = linkedGroups.size ? view.units.filter(unit => !targets.has(unit.id) && linkedGroups.has(unit.context?.syncGroup)) : [];
    const readOnlyPeers = requiredProject(projectId).runConfig.mode === 'review-issues' || scope.lockedNameChecks?.length;
    const readOnlyUnitIds = new Set(linkedReferences.filter(unit => readOnlyPeers || isAutomationProtected(unit)).map(unit => unit.id));
    const references = [...new Set([...readOnlyUnitIds, ...scope.readIds])].filter(id => !targets.has(id)).slice(0, task.reviewPage ? Infinity : 32).map(id => byId.get(id)).filter(Boolean);
    const reviewedUnitIds = new Set(task.reviewPageReceipts ? savedReviewIds(task, targets) : task.reviewedUnitIds ?? task.reviewCandidate?.reviewedIds);
    const candidates = new Map(verifiedCandidates(task).filter(record => reviewedUnitIds.has(record.id)).map(record => [record.id, record]));
    retainFreshCandidates(task, view.units, candidates);
    for (const id of reviewedUnitIds) if (!candidates.has(id)) reviewedUnitIds.delete(id);
    const connection = await connectionFor('proofreading', task.connection);
    const validate = (unit, translation) => validateTextTranslation(unit, translation, { submitted: translation !== unit.translation, targetLanguage: task.targetLanguage });
    function saveReviewPage(complete) {
      store.putTask(projectId, reviewPageTask(task, candidates, reviewedUnitIds, scopeUnits, complete, now()));
      saveReviewProgress(projectId, reviewPlanning.cachedRound(projectId)?.round ?? round); emit();
    }
    for (;;) {
      if (signal.aborted || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, startedAt: now() }; store.putTask(projectId, task);
      let requestedUnits = [];
      try {
        const remaining = scopeUnits.filter(unit => !candidates.has(unit.id));
        // Estimate and send with the identical options. Estimating with a thin option set let the
        // real request carry reviewer scope, story material and notes on top — 90,948 characters
        // against a 14,000 budget, which timed out the first wave and stalled the whole round.
        const accepted = acceptedTextIds(task, candidates);
        const limits = textRequestLimits(connection);
        const issueVersion = reviewWrites.get(projectId)?.get('issues');
        const assertFresh = reviewPageFreshness(round, scope, byId, store) ?? (() => {
          if (!viewIsCurrent() || reviewWrites.get(projectId)?.get('issues') !== issueVersion) {
            throw Object.assign(new Error('校对参考或历史疑点在发送前已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
          }
        });
        assertFresh();
        const referencesForUnits = batch => {
          const ids = new Set(batch.map(unit => unit.id));
          return [...new Map([...(task.reviewPage ? [] : snapshot.selectReferences([batch])), ...references].map(unit => [unit.id, unit])).values()]
            .filter(unit => !ids.has(unit.id) && !accepted.has(unit.id));
        };
        const priorQuestions = createReviewQuestionReader(() => store.all('issues', projectId));
        const optionsForUnits = batch => {
          const reason = [scope.reason, ...priorQuestions(batch)].filter(Boolean).join('；');
          return { reviewProtocol: true, maxCharacters: limits.maxCharacters,
            ...(projectStyle(requiredProject(projectId)) ? { translationStyle: projectStyle(requiredProject(projectId)) } : {}),
            ...voicePromptOptions(requiredProject(projectId), batch, task.targetLanguage),
            reviewScope: { id: scope.reviewPage?.sceneId ?? scope.id, stage, version: task.reviewScopeVersion, title: scope.title,
              readCount: scope.reviewPage?.readCount ?? scope.readIds.length, ...(reason ? { reason } : {}),
              alternatives: Object.fromEntries(Object.entries(scope.alternatives ?? view.alternatives ?? {}).filter(([id]) => !accepted.has(id))),
              ...(scope.lockedNameChecks?.length ? { lockedNameChecks: scope.lockedNameChecks.filter(check => batch.some(unit => unit.id === check.unitId)) } : {}) },
            story: storyMaterialEntrypoints(story, batch.map(unit => unit.id)),
            terminologyHints: terminologyHints(reviewTerms, batch),
            evidenceResults: projectEvidenceReplies(task.evidenceReplies ?? [], accepted), readingNotes: task.readingNotes };
        };
        const nextPage = units => packRequestBatches(textTargetGroups(units), { role: 'proofreading', targetLanguage: task.targetLanguage, allUnits: view.units,
          story, connection, maxUnits: task.retryMaxUnits ?? limits.maxUnits,
          referenceSelector: groups => referencesForUnits(groups.flat()), glossaryForUnits: batch => relevantGlossary(reviewTerms, batch),
          promptOptions: optionsForUnits, maxBatches: 1 })[0] ?? [];
        if (partitionReviewScene(store, task, remaining, accepted, nextPage, getSettings().concurrency)) return;
        const units = nextPage(textRetryPage(task, remaining));
        if (!units.length) { saveReviewPage(true); return; }
        const { prompt, promptOptions, glossary, references: pageReferences } = preparedRequestBatch(units);
        requestedUnits = units;
        const invalid = await requestRecords({ task, pending: units, candidates, validate, connection, prompt, signal, allUnits: view.units,
          requestContext: { role: 'proofreading', references: pageReferences, glossary, promptOptions, story, readOnlyUnitIds, assertFresh },
          onTask: next => { task = next; } });
        if (signal.aborted || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        retainFreshCandidates(task, currentEvidenceUnits(task, view.units), candidates);
        const pageCandidates = new Map(units.filter(unit => candidates.has(unit.id)).map(unit => [unit.id, candidates.get(unit.id)]));
        const reconciled = reconcileCandidates({ units, allUnits: view.units, candidates: pageCandidates, validate, normalize: normalizeFragmentTranslation });
        for (const unit of units) if (!pageCandidates.has(unit.id)) candidates.delete(unit.id);
        const acceptedIds = new Set(reconciled.accepted.map(unit => unit.id));
        for (const id of task.reviewCandidate?.reviewedIds ?? []) if (acceptedIds.has(id)) reviewedUnitIds.add(id);
        if (!acceptedIds.size && (reconciled.remaining.length || invalid.length)) throw Object.assign(new Error([...invalid, ...reconciled.errors, '校对结果尚未覆盖本页目标'].join('；')), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        if (store.one('tasks', task.id)?.status === 'stale') return;
        saveReviewPage(scopeUnits.every(unit => candidates.has(unit.id))); return;
      } catch (error) {
        if (store.one('tasks', task.id)?.status === 'stale') return;
        if (error.code === 'PRESEND_STALE') {
          const recovery = textRecoveryFailure(task, requestedUnits, 'presend');
          task = recovery.task;
          if (recovery.retry) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
          error = textStopError('TEXT_RECOVERY_STOP', '校对依据反复变化，已保存现有成果。', 'presend');
        }
        for (const id of task.reviewedUnitIds ?? []) if (candidates.has(id)) reviewedUnitIds.add(id);
        for (const id of candidates.keys()) if (!reviewedUnitIds.has(id)) candidates.delete(id);
        task = { ...task, error: errorMessage(error), candidateRecords: [...candidates.values()], reviewedUnitIds: [...reviewedUnitIds],
          reviewChangedIds: changedReviewIds([...candidates.values()], scopeUnits),
          reviewIssues: (task.reviewIssues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)),
          ...(task.reviewCandidate ? { reviewCandidate: { ...task.reviewCandidate,
            reviewedIds: [...reviewedUnitIds], issues: (task.reviewCandidate.issues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)) } } : {}) };
        if (signal.aborted || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        if (error.code === 'MODEL_OUTPUT_TRUNCATED' && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) {
          saveReviewPage(scopeUnits.every(unit => candidates.has(unit.id))); return;
        }
        const smaller = (error.voicePageCapacity || error.code === 'MODEL_OUTPUT_TRUNCATED') && shrinkTextPage(task, requestedUnits, candidates);
        if (smaller) { task = { ...task, ...smaller }; store.putTask(projectId, task); continue; }
        error = textPageCapacityFailure(error, requestedUnits, candidates);
        const info = asError(error);
        if (durableTextStop(error)) {
          task = { ...task, status: 'paused', textStop: task.textStop?.code === error.code ? task.textStop
            : { code: error.code, message: errorMessage(error), reason: error.stopReason } };
          store.putTask(projectId, task);
          pauseAfterTextResponses(task, error); saveReviewProgress(projectId, round); return;
        }
        const network = isTransientRequestFailure(error), capacity = Boolean(textCapacityFailure(error));
        if (!info.global && !stopsTextWindow(error) && textStructureFailure(error)
            && requestedUnits.some(unit => candidates.has(unit.id))) { saveReviewPage(false); return; }
        if (!hostFailure(error) && (network || !info.global && !stopsTextWindow(error) && !capacity)) {
          const recovery = textRecoveryFailure(task, requestedUnits, network ? 'network' : 'format');
          task = recovery.task; if (recovery.retry) { store.putTask(projectId, task); continue; }
        }
        if (textStructureFailure(error) && error.code !== 'READ_NO_PROGRESS' && !getSettings().pauseOnLocalFailure
            && [...reviewedUnitIds].some(id => candidates.has(id))) {
          store.putTask(projectId, { ...parkedReviewPage(task, scopeUnits, reviewedUnitIds, candidates), status: 'skipped', finishedAt: now(),
            candidateRecords: [...candidates.values()], reviewedUnitIds: [...reviewedUnitIds], lastFailure: failureDetails(error, task.requestHistory?.at(-1)) });
          for (const unit of scopeUnits) if (!reviewedUnitIds.has(unit.id) || !candidates.has(unit.id))
            addIssue(projectId, 'local-skip', '此条校对未完成，已保留当前译文，可在问题文字中重试。', unit.id, 'warning', failureDetails(error));
          saveReviewProgress(projectId, round); emit(); return;
        }
        if (network || capacity || hostFailure(error) || textStructureFailure(error) || info.global || getSettings().pauseOnLocalFailure || stopsTextWindow(error)) {
          store.putTask(projectId, { ...task, status: 'paused', ...(capacity && error.stopReason
            ? { textStop: { code: error.code, message: errorMessage(error), reason: error.stopReason } } : {}) });
          pauseAfterTextResponses(task, error);
        } else {
          store.putTask(projectId, { ...parkedReviewPage(task, scopeUnits, reviewedUnitIds, candidates), status: 'skipped', finishedAt: now() });
          for (const unit of scopeUnits) if (!reviewedUnitIds.has(unit.id)) addIssue(projectId, 'review-evidence', task.error, unit.id);
        }
        saveReviewProgress(projectId, round);
        return;
      }
    }
  }
  async function executeTask(initial, signal) {
    const projectId = initial.projectId;
    const material = requiredProject(projectId);
    let task = { ...initial, status: 'running', productionInput: initial.productionInput ?? {
      generation: material.publication?.generation ?? 0, workbenchDir: material.workbenchDir,
      compositeManifestRef: material.publication?.compositeManifestRef } };
    store.putTask(projectId, task); emit();
    if (task.kind === 'image-ocr') return executeImages(task, signal);
    if (task.role === 'technical') return executeTechnical(task, signal);
    if (task.reviewRoundId) return executeReviewTask(task, signal);
    const initialSnapshot = textSnapshot(projectId), allUnits = initialSnapshot.units;
    const inputs = task.input.map(input => initialSnapshot.context.unitById(input.id)).filter(Boolean);
    const eligible = inputs.filter(unit => unit.status === (task.role === 'proofreading' ? 'translated' : 'pending') && !isAutomationProtected(unit));
    let units = retainTaskUnits(task, eligible, allUnits, { current: { get: initialSnapshot.context.unitById } });
    if (!units.length) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const connection = await connectionFor(task.role, task.connection);
    const candidates = new Map(verifiedCandidates(task).map((record) => [record.id, record]));
    const refreshUnits = () => {
      const current = task.input.map(input => store.unit(projectId, input.id)).filter(Boolean);
      units = retainTaskUnits(task, current.filter(unit => unit.status === (task.role === 'proofreading' ? 'translated' : 'pending') && !isAutomationProtected(unit)), current);
    };
    const validateRecord = (unit, translation) => {
      validateTextTranslation(unit, translation, { submitted: task.role === 'translation' || translation !== unit.translation,
        targetLanguage: task.targetLanguage ?? getSettings().targetLanguage });
    };
    const refreshCandidates = (requireComplete = false) => reconcileCandidates({ units, allUnits: textSnapshot(projectId).units, candidates, validate: validateRecord, normalize: normalizeFragmentTranslation, requireComplete });
    retainFreshCandidates(task, allUnits, candidates, { changedScope: !taskDependenciesFresh(task) });
    refreshCandidates();
    const pauseSample = (error) => {
      const message = errorMessage(error);
      store.putTask(projectId, { ...task, status: 'paused', error: message });
      updateProject(projectId, { status: 'paused', stage: '首批原生回写待处理', lastError: message });
      addIssue(projectId, 'native-sample', message, undefined, 'error');
      for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
    };
    const commitCandidates = async (message, retainMissing = false) => {
      const currentCandidates = () => {
        refreshUnits();
        // Paid tokens stay usable as long as the shared material is unchanged; per-unit CAS and the
        // glossary validator still decide what may be committed.
        if (!taskMaterialFresh(task, { committing: true })) {
          candidates.clear();
          throw Object.assign(new Error('共享资料已更新，正在按最新资料重新安排本批文字'), { code: 'REVISION_CONFLICT' });
        }
        const ready = units.filter(unit => candidates.has(unit.id));
        retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
        if (ready.some(unit => !candidates.has(unit.id))) {
          // Evidence changed after receipt. Keep the unfinished targets available for a fresh request.
          task = { ...task, status: 'queued', candidateRecords: [...candidates.values()], windowAttempts: 0, transportWindowAttempts: 0 };
          store.putTask(projectId, task);
          return;
        }
        return refreshCandidates(true);
      };
      let current = currentCandidates();
      if (!current) return;
      if (requiredProject(projectId).voiceMemory) {
        await refreshProjectVoice(projectId, task.targetLanguage);
        current = currentCandidates();
        if (!current) return;
      }
      let sampleValidation;
      const project = requiredProject(projectId);
      if (current.accepted.length && task.role === 'translation' && !project.sampleValidation) {
        const { accepted } = current;
        updateProject(projectId, { stage: '首批原生回写小样' });
        const sampleDir = path.join(project.workspaceDir, 'samples', randomUUID(), 'data');
        const translations = accepted.filter((u) => !u.legacyId.startsWith('script:') && !u.legacyId.startsWith('image:')).map((u) => ({ id: u.legacyId, legacyId: u.legacyId, translation: candidates.get(u.id).translation, notes: candidates.get(u.id).notes ?? u.notes }));
        let sample;
        const sampleInput = task.productionInput ?? { workbenchDir: project.workbenchDir, ...project.publication };
        try { sample = await workerCall('build', { projectId, workspaceDir: sampleInput.workbenchDir, compositeManifestRef: sampleInput.compositeManifestRef,
          ...(project.wolfNative ? { gameDir: project.gameDir } : {}),
          outputDir: sampleDir, translations, fontPath: getSettings().fontPath || undefined }, signal); }
        catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          failure.stage = 'native-sample';
          const rejected = failure.rejectedTranslations;
          const submitted = new Map(accepted.filter(unit => !unit.legacyId.startsWith('script:') && !unit.legacyId.startsWith('image:')).map(unit => [unit.legacyId, unit]));
          const wolfRows = failure.code === 'WOLF_TEXT_ENCODING' && project.wolfNative
            ? await bindWolfRejections(failure, sampleInput.workbenchDir, accepted) : undefined;
          if ((wolfRows?.length || failure.code === 'NATIVE_TEXT_REJECTED' && Array.isArray(rejected) && rejected.length && rejected.length <= 256)
              && rejected.every(row => submitted.has(row.legacyId) && typeof row.reason === 'string' && row.reason.length)) {
            const rejectedIds = new Set(rejected.map(row => submitted.get(row.legacyId).id));
            const groups = new Set(accepted.filter(unit => rejectedIds.has(unit.id)).map(unit => unit.context?.syncGroup).filter(Boolean));
            const retryIds = new Set(units.filter(unit => rejectedIds.has(unit.id) || groups.has(unit.context?.syncGroup)).map(unit => unit.id));
            const evidence = rejected.map(row => { const unit = submitted.get(row.legacyId), record = candidates.get(unit.id); return {
              unitId: unit.id, legacyId: row.legacyId, reason: row.reason.slice(0, 1024),
              translationHash: sha256(record.translation), ...(record.requestId ? { requestId: record.requestId } : {}), at: now() }; });
            for (const id of retryIds) candidates.delete(id);
            const dependencies = task.dependencies ? { ...task.dependencies,
              receipts: task.dependencies.receipts.filter(receipt => receipt.kind !== 'candidate' || !retryIds.has(receipt.id)) } : undefined;
            const message = `原生文字校验拒绝了以下译文，请按原生原因修正，不得新增引擎语法：${rejected.map(row => `${row.legacyId}：${row.reason}`).join('；')}`.slice(0, 4096);
            task = { ...task, candidateRecords: [...candidates.values()], dependencies,
              dependencyHash: dependencies ? dependencyHash(dependencies) : undefined,
              nativeRejections: [...(task.nativeRejections ?? []), ...evidence].slice(-768),
              nativeRepair: { unitIds: [...retryIds], message }, error: message,
              lastFailure: { code: failure.code, category: 'response_structure', at: now() } };
            store.putTask(projectId, task);
            failure.nativeTextRetryable = true;
          }
          throw failure;
        }
        if (signal.aborted) throw new Error('小样验证已暂停');
        if (requiredProject(projectId).voiceMemory) await refreshProjectVoice(projectId, task.targetLanguage);
        sampleValidation = { path: sample.buildDir ?? sampleDir, unitIds: accepted.map((u) => u.id), productionInput: sampleInput, inputHash: sha256([...candidates.values()]), validatedAt: now(), nativeStructure: 'passed', runtime: 'pending' };
        current = currentCandidates();
        if (!current) return;
      }
      const { accepted, remaining } = current;
      store.transaction(projectId, () => {
        const buttonProofs = task.buttonReuse && buttonOptions(requiredProject(projectId));
        const owners = buttonProofs && translationOwners(projectId, buttonProofs.targetLanguage);
        const committed = new Map();
        const voiceUnits = [];
        for (const unit of accepted) {
          if (isAutomationProtected(store.unit(projectId, unit.id))) continue;
          const record = candidates.get(unit.id);
          validateRecord(unit, record.translation);
          const notes = modelNotes(unit, record.notes) ?? unit.notes;
          const reservation = task.buttonReuse?.[unit.id];
          const current = reservation && store.unit(projectId, unit.id);
          const sourceResult = current && buttonReuseInputMatches(current, buttonReuseInput(unit))
            && acceptedButtonResult(current, record, notes, reservation, buttonProofs);
          const next = commitUnit(projectId, unit, { translation: record.translation, notes,
            ...(task.role === 'translation' ? { buttonReuseFallback: undefined } : {}),
            ...(sourceResult ? { buttonEquivalence: { ...reservation.proof, representativeId: unit.id, sourceResult } } : {}),
            ...(record.termChoices ? { termChoices: record.termChoices } : {}), status: task.role === 'proofreading' ? 'proofread' : 'translated', skipRole: undefined,
            // A paid answer replaces a fanned-out one, so the provenance marker must not outlive it.
            ...(unit.context?.translationSource ? { context: { ...unit.context, translationSource: undefined, translationSourceUnitId: undefined, fannedOutAt: undefined } } : {}),
            ...(task.reviewCandidate ? { review: { reviewId: task.reviewCandidate.reviewId, reviewedAt: now(),
              status: task.reviewCandidate.states.find(state => state.id === unit.id)?.status ?? 'proofread',
              issues: task.reviewCandidate.issues.filter(issue => issue.unitId === unit.id || issue.unitIds?.includes(unit.id)) } } : {}) }, unit.revision, { semanticIntent: Boolean(sourceResult) });
          committed.set(unit.id, next.revision);
          voiceUnits.push(next);
          if (reservation?.targets.length) {
            if (sourceResult) {
              const revision = store.revision(projectId, unit.id, sourceResult.revision);
              distributeButtonResult(projectId, { receipt: sourceResult, revision }, reservation.targets, buttonProofs, owners);
            } else {
              for (const target of reservation.targets) releaseButtonTarget(projectId, store.unit(projectId, target.id), buttonProofs, owners);
            }
          }
        }
        acceptVoiceCandidates(projectId, voiceUnits, task.targetLanguage);
        if (task.reviewCandidate) resolveIssues(projectId, ['review-evidence'], accepted.map(unit => unit.id));
        if (task.reviewCandidate) for (const issue of task.reviewCandidate.issues) {
          const ids = issue.unitIds ?? [issue.unitId ?? issue.id].filter(Boolean);
          for (const id of ids.filter(id => accepted.some(unit => unit.id === id))) {
            if (!issue.resolved && !['resolved', 'retained_ambiguity'].includes(issue.status)) addIssue(projectId, 'review-evidence', issue.message ?? issue.description ?? '此处含义已保留，补充上下文后可继续核对', id);
          }
        }
        if (task.semanticCandidates?.length) {
          const current = requiredProject(projectId);
          const { units: actualUnits, context } = textSnapshot(projectId);
          const actualById = new Map(actualUnits.map(unit => [unit.id, unit]));
          let preparation = createSemanticState(current.semanticPreparation);
          for (const batch of task.semanticCandidates) try {
            const used = new Set(batch.decisions.flatMap(decision => [...(decision.scope?.unitIds ?? []), ...(decision.evidenceIds ?? [])]));
            for (const input of batch.inputRevisions.filter(input => used.has(input.id))) {
              const actual = actualById.get(input.id);
              if (!actual || actual.revision !== (committed.get(input.id) ?? input.revision) || actual.sourceHash !== input.sourceHash) {
                throw new Error('语义资料中的文字已由用户更新，已保留当前文字和最新修改。');
              }
            }
            preparation = publishSemanticDecisions(preparation, batch.decisions, { ...buttonOptions(current), units: actualUnits, context, receipts: batch.receipts, actor: 'agent' });
          } catch (error) { addIssue(projectId, 'semantic-evidence', errorMessage(error)); }
          updateProject(projectId, { semanticPreparation: preparation });
        }
        if (!retainMissing && !getSettings().pauseOnLocalFailure) for (const unit of remaining) {
          const latest = store.unit(projectId, unit.id);
          if (latest.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipRecord(projectId, latest, task.role) });
        }
        const priorCredit = translationTaskCredit(store.one('tasks', task.id) ?? task);
        task = { ...task, nativeRepair: remainingNativeRepair(task.nativeRepair, committed), candidateRecords: undefined,
          commitSummary: { committed: accepted.length, remaining: remaining.length, committedAt: now(),
          unitIds: [...new Set([...priorCredit.unitIds, ...accepted.map(unit => unit.id)])], ...(priorCredit.incomplete ? { creditIncomplete: true } : {}) },
          parkedUnitIds: !retainMissing && !getSettings().pauseOnLocalFailure && remaining.length ? remaining.map(unit => unit.id) : undefined,
          status: remaining.length ? (retainMissing || getSettings().pauseOnLocalFailure ? 'paused' : 'skipped') : 'succeeded', finishedAt: now(), error: remaining.length ? message : undefined };
        store.putTask(projectId, task);
        if (sampleValidation) updateProject(projectId, { sampleValidation });
      });
      if (sampleValidation) { resolveIssues(projectId, ['native-sample']); addIssue(projectId, 'native-sample', '首批文字已通过原生回写与结构验证；继续处理其余场景。实机游玩验收另行记录。', undefined, 'info'); }
      if (accepted.length) {
        refusals.set(projectId, 0);
        resolveIssues(projectId, ['local-skip'], accepted.map(unit => unit.id));
        // Only this batch's own provider/execution evidence is closed; earlier failures stay in the list.
        resolveTaskIssues(projectId, task.id);
      }
      for (const unit of remaining) addIssue(projectId, 'local-skip', message, unit.id);
      if (remaining.length && getSettings().pauseOnLocalFailure && !retainMissing) {
        updateProject(projectId, { status: 'paused', stage: '等待重试', lastError: message });
        for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
      } else if (requiredProject(projectId).status === 'running') updateProject(projectId, { stage: task.role === 'translation' ? '翻译' : '校对', lastError: undefined });
    };
    for (;;) {
      if (signal.aborted || lifecycle.closed || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, startedAt: now() };
      store.putTask(projectId, task); emit();
      let requestedUnits = [];
      try {
        refreshUnits();
        if (!units.length) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
        retainFreshCandidates(task, textSnapshot(projectId).units, candidates, { changedScope: !taskDependenciesFresh(task) });
        refreshCandidates();
        const remainingUnits = units.filter((unit) => !candidates.has(unit.id));
        const accepted = acceptedTextIds(task, candidates);
        const limits = textRequestLimits(connection);
        const remainingGroups = textTargetGroups(textRetryPage(task, remainingUnits));
        const selectReferences = createPendingReferenceSelector(textSnapshot(projectId).units, { story: projectStory(projectId) });
        const referencesForPending = groups => selectReferences(groups).filter(unit => !accepted.has(unit.id));
        const sharedGlossary = relevantGlossary(requiredProject(projectId).nameGlossary, units);
        const optionsForUnits = batch => ({ reviewProtocol: task.role === 'proofreading', maxCharacters: limits.maxCharacters,
          ...(projectStyle(requiredProject(projectId)) ? { translationStyle: projectStyle(requiredProject(projectId)) } : {}),
          ...voicePromptOptions(requiredProject(projectId), batch, task.targetLanguage),
          story: storyMaterialEntrypoints(projectStory(projectId), batch.map(unit => unit.id)),
          preparation: freshSemanticPreparation(requiredProject(projectId).semanticPreparation, textSnapshot(projectId)),
          terminologyCandidates: incrementalTerminologyCandidates(textSnapshot(projectId).units, batch, requiredProject(projectId).nameGlossary, task.targetLanguage),
          evidenceResults: projectEvidenceReplies(task.evidenceReplies ?? [], accepted), readingNotes: task.readingNotes });
        const pending = remainingUnits.length ? packRequestBatches(remainingGroups, { connection, role: task.role,
          targetLanguage: task.targetLanguage ?? getSettings().targetLanguage, allUnits: textSnapshot(projectId).units,
          maxUnits: task.retryMaxUnits ?? limits.maxUnits, maxBatches: 1,
          referenceSelector: referencesForPending, glossaryForUnits: () => sharedGlossary, promptOptions: optionsForUnits })[0] : [];
        const prepared = preparedRequestBatch(pending);
        const context = prepared?.references ?? referencesForPending([pending]);
        const semanticReceipts = [...pending.map(unit => createReadReceipt(unit, { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) })),
          ...context.map(unit => {
            const candidate = candidates.get(unit.id), original = units.find(original => original.id === unit.id);
            const changed = candidate && original && (unit.translation !== original.translation || unit.notes !== original.notes);
            return createReadReceipt(changed ? { ...unit, revision: original.revision + 1 } : unit,
              { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) });
          }), ...(task.dependencies?.receipts ?? []).filter(receipt => receipt.kind === 'query')];
        const promptOptions = prepared?.promptOptions ?? optionsForUnits(pending);
        const promptRole = task.role;
        const prompt = prepared?.prompt ?? taskPrompt(promptRole, pending, task.targetLanguage ?? getSettings().targetLanguage, context, sharedGlossary, promptOptions);
        const dependencies = task.requestHistory?.at(-1)?.status === 'receiving' && taskDependenciesFresh(task) ? task.dependencies
          : createDependencySnapshot({ units, referenceUnits: context, candidateRecords: [...candidates.values()], glossary: requiredProject(projectId).nameGlossary,
          receipts: task.pendingEvidencePage?.receipts ?? task.evidenceReadReceipts ?? [],
          preparation: promptOptions.preparation, modelMaterial: prompt.material, voiceBinding: promptVoiceBinding(prompt, pending),
          promptVersion: PROMPT_VERSION, targetLanguage: task.targetLanguage });
        task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) }; store.putTask(projectId, task);
        requestedUnits = pending;
        const invalid = pending.length ? await requestRecords({ task, pending, candidates, validate: validateRecord, connection,
          prompt, signal, allUnits: textSnapshot(projectId).units, semanticReceipts,
          requestContext: { role: promptRole, references: context, glossary: sharedGlossary, promptOptions }, onTask: next => { task = next; } }) : [];
        if (signal.aborted || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        refreshUnits(); invalid.push(...refreshCandidates().errors);
        task = { ...task, candidateRecords: [...candidates.values()] };
        store.putTask(projectId, task);
        const missing = units.filter((unit) => !candidates.has(unit.id));
        const message = missing.length ? `本批还需补齐 ${missing.length} 个 ID：${missing.map((u) => u.id).join('、')}${invalid.length ? `。待修正条目：${invalid.join('；')}` : ''}` : undefined;
        if (missing.length && pending.length < remainingUnits.length && pending.every(unit => candidates.has(unit.id))) continue;
        if (missing.length) throw Object.assign(new Error(message), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        await commitCandidates(message);
        return;
      } catch (error) {
        if (signal.aborted || lifecycle.closed || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused', error: '任务已暂停' }); return; }
        const smaller = (error.voicePageCapacity || error.code === 'MODEL_OUTPUT_TRUNCATED') && shrinkTextPage(task, requestedUnits, candidates);
        if (smaller) { task = { ...task, ...smaller }; store.putTask(projectId, task); continue; }
        if (error.code === 'PRESEND_STALE') {
          // Nothing was sent: replan this batch against the state that changed and try again.
          retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
          const recovery = textRecoveryFailure(task, requestedUnits, 'presend');
          task = { ...recovery.task, dependencies: undefined, candidateRecords: [...candidates.values()], error: undefined };
          if (recovery.retry) { store.putTask(projectId, task); continue; }
        }
        if (error.code === 'REVISION_CONFLICT' || error.code === 'PRESEND_STALE') {
          store.putTask(projectId, { ...task, status: 'stale', error: errorMessage(error) });
          return;
        }
        if (error.stage === 'native-sample') {
          // Receiving the same text again is not progress when the native writer still rejects it.
          if (error.nativeTextRetryable) {
            const recovery = textRecoveryFailure(task, units.filter(unit => task.nativeRepair?.unitIds.includes(unit.id)), 'native');
            task = recovery.task; if (recovery.retry) { store.putTask(projectId, task); continue; }
          }
          pauseSample(error);
          return;
        }
        const info = asError(error);
        const message = errorMessage(error);
        task = { ...task, error: message }; store.putTask(projectId, task);
        if (durableTextStop(error)) {
          task = { ...task, textStop: task.textStop?.code === error.code ? task.textStop : { code: error.code, message, reason: error.stopReason } };
          if (candidates.size) {
            try { await commitCandidates(message, true); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (task.status === 'succeeded') return;
          }
          store.putTask(projectId, { ...task, status: 'paused' });
          pauseAfterTextResponses(task, error); return;
        }
        if (hostFailure(error)) {
          store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (error.code === 'MODEL_OUTPUT_TRUNCATED') {
          if (units.some(unit => !candidates.has(unit.id)) && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) continue;
          if (candidates.size) {
            try { await commitCandidates(message); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (store.one('tasks', task.id)?.status === 'succeeded') return;
          }
          const capacity = textPageCapacityFailure(error, requestedUnits, candidates);
          store.putTask(projectId, { ...(store.one('tasks', task.id) ?? task), status: 'paused', error: message, candidateRecords: [...candidates.values()],
            ...(capacity.stopReason ? { textStop: { code: capacity.code, message: errorMessage(capacity), reason: capacity.stopReason } } : {}) });
          pauseAfterTextResponses(task, capacity); return;
        }
        const network = isTransientRequestFailure(error), refused = info.code === 'MODEL_REFUSAL';
        if (textStructureFailure(error) && error.code !== 'READ_NO_PROGRESS') {
          retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
          refreshCandidates();
          if (units.some(unit => !candidates.has(unit.id)) && requestedUnits.some(unit => candidates.has(unit.id))) continue;
        }
        const recovery = textRecoveryFailure(task, requestedUnits.filter(unit => !candidates.has(unit.id)), network ? 'network' : refused ? 'refusal' : 'format');
        task = recovery.task;
        if (network) {
          if (recovery.retry) { store.putTask(projectId, task); continue; }
          store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (textStructureFailure(error)) {
          if (units.every(unit => candidates.has(unit.id))) { await commitCandidates(); return; }
          if (error.code !== 'READ_NO_PROGRESS' && recovery.retry) { store.putTask(projectId, task); continue; }
          if (error.code !== 'READ_NO_PROGRESS' && !getSettings().pauseOnLocalFailure
              && (candidates.size || translationTaskCredit(task).unitIds.length)) {
            try { await commitCandidates(message); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            return;
          }
          if (candidates.size) {
            try { await commitCandidates(message, true); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (task.status === 'succeeded') return;
          } else store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [] });
          pauseAfterTextResponses(task, error); return;
        }
        const refusalCount = refused && !recovery.retry ? (refusals.get(projectId) ?? 0) + 1 : 0;
        if (refusalCount) refusals.set(projectId, refusalCount);
        const allTasksRefused = refused && !store.units(projectId).some((unit) => !task.unitIds.includes(unit.id) && (unit.status === 'pending' || (task.role === 'proofreading' && unit.status === 'translated')));
        if (info.global || textCapacityFailure(error) || (stopsTextWindow(error) && info.code !== 'READ_NO_PROGRESS') || (refused && !recovery.retry && (refusalCount >= 3 || allTasksRefused))) {
          const failure = { taskId: task.id, ...failureDetails(error, task.requestHistory?.at(-1)) };
          // Provider and refusal pauses are environmental, not textual: the next continue may retry them.
          store.putTask(projectId, { ...task, status: 'paused', error: message, lastFailure: failure });
          addIssue(projectId, info.code === 'MODEL_REFUSAL' ? 'model-refusal' : 'provider', message, undefined, 'error', failure);
          pauseAfterTextResponses(task, error);
          return;
        }
        task = { ...task, error: message };
        store.putTask(projectId, task);
        if (recovery.retry && info.code !== 'READ_NO_PROGRESS') continue;
        if (candidates.size) {
          try { await commitCandidates(message); }
          catch (failure) { if (failure.stage === 'native-sample') pauseSample(failure); else throw failure; }
          return;
        }
        if (getSettings().pauseOnLocalFailure) {
          // The unit stays pending for retry, but the failed cycle is counted so that repeated
          // continuations cannot bill the same unchanged text without bound.
          store.transaction(projectId, () => {
            for (const unit of units) { const latest = store.unit(projectId, unit.id); if (latest?.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipCycle(projectId, latest, task.role) }); }
            store.putTask(projectId, { ...task, status: 'paused', error: message, lastFailure: failureDetails(error, task.requestHistory?.at(-1)) });
          });
          updateProject(projectId, { status: 'paused', stage: '等待重试', lastError: message });
          for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
        } else {
          store.transaction(projectId, () => {
            for (const unit of units) { const latest = store.unit(projectId, unit.id); if (latest.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipRecord(projectId, latest, task.role) }); }
            store.putTask(projectId, { ...task, status: 'skipped', parkedUnitIds: units.map(unit => unit.id), error: message, finishedAt: now() });
          });
        }
        for (const unit of units) addIssue(projectId, 'local-skip', message, unit.id, 'warning', failureDetails(error, task.requestHistory?.at(-1)));
        return;
      }
    }
  }

  return { executeTask };
}
