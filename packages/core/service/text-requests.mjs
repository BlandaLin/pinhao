import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  taskPrompt, rebindTextPrompt, applyTextRepair, sdkProvider, modelConnectionKey, receiveTextResponse, PROMPT_VERSION,
  compactEvidenceHistory, normalizeFragmentTranslation, normalizeTextRequestBudget, voiceCardCapacityError,
} from '../provider.mjs';
import { sha256 } from '../../exchange/index.mjs';
import { requestPromptCharacters } from '../request-batches.mjs';
import { createRecordCheckpoint } from '../request-checkpoint.mjs';
import { reconcileCandidates } from '../result-acceptance.mjs';
import { decideTextRetry, textFailureFacts } from '../text-retry-policy.mjs';
import { providerFailure } from '../request-recovery.mjs';
import { createReadReceipt, createDependencySnapshot, dependencyHash, createSemanticContext, voiceBindingFresh } from '../semantic-state.mjs';
import { isAutomationProtected, materializePartialReviewResponse } from '../review-contract.mjs';
import { textRequestLimits, assertTextRequestCapacity } from '../text-capacity.mjs';
import { prepareEvidencePages, projectEvidenceReplies } from '../semantic-tools.mjs';
import {
  reviewVoiceScopeVersion, bindReviewPage, restorePageCandidates, isRoundSelfCommit, assertReviewPageCommit,
  reuseSceneReading, clearTextRecovery, textRecoveryFailure, textRecoveryExhausted, restoreTextRepair,
  settleTextRepair,
} from '../review-round.mjs';
import {
  createRequestArtifact, recoverTextRequest, textReplayContext, textReplaySettlement, textRequestBindingHash,
} from '../request-artifacts.mjs';
import { reasoningPreference } from '../model-reasoning.mjs';
import { now, clone } from './project-state.mjs';
import {
  textStructureFailure, isTextRepairFailure, textStopError, durableTextStop, requiresBudgetReconfiguration,
  textCapacityFailure, failureDetails,
} from './failures.mjs';
import { acceptedTextIds, evidenceReceipt, staleReading, combineReceipts, modelNotes, sentReferences, sentTextDependencies } from './text-material.mjs';
import { promptVoiceBinding } from './voice.mjs';

export function createTextRequests({
  projectState, connections, issues, buttons, voice, textMaterial, provider, diagnostics, slots,
  secretValues, cooldown, cooldownRemaining, recoveryFor, textPausePending, connectionKey, emit, errorMessage,
}) {
  const { trackReviewWrite, store, textSnapshot, requiredProject, projectStory } = projectState;
  const { getSettings } = connections;
  const { addIssue } = issues;
  const { refreshButtonReservations } = buttons;
  const { refreshProjectVoice, voicePromptOptions, voiceSelector } = voice;
  const { textDependencies, taskDependenciesFresh, taskMaterialFresh, retainFreshCandidates } = textMaterial;

  function evidencePage(requests, task, pending, allUnits, requestContext, connection, accepted, readingNotes) {
    const base = taskPrompt(requestContext.role, pending, task.targetLanguage, [], requestContext.glossary,
      { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
        wireState: task.textWireState, evidenceResults: [], evidenceHistory: compactEvidenceHistory(task.evidenceReplies ?? []), readingNotes });
    const options = { story: requestContext.story ?? projectStory(task.projectId, allUnits),
      maxCharacters: Math.max(1000, textRequestLimits(connection).maxCharacters - requestPromptCharacters(base) - 500),
      checkpoint: task.readingCheckpoint, readMaterialHashes: task.readMaterialHashes, excludeUnitIds: accepted };
    const visited = new Set([sha256(requests.map(({ query }) => query))]);
    let page = prepareEvidencePages(requests, allUnits, options);
    while (!page.answers.length && page.nextQueries.length) {
      const key = sha256(page.nextQueries);
      if (visited.has(key)) break;
      visited.add(key);
      const next = prepareEvidencePages(page.nextQueries.map(query => ({ query })), allUnits,
        { ...options, checkpoint: page.checkpoint, readMaterialHashes: page.readMaterialHashes });
      page = { ...next, progress: page.progress || next.progress, receipts: combineReceipts(page.receipts, next.receipts),
        pageReads: page.pageReads + next.pageReads, pageHits: page.pageHits + next.pageHits,
        storyReceipts: [...page.storyReceipts, ...next.storyReceipts], localReceipts: [...page.localReceipts, ...next.localReceipts] };
    }
    return reuseSceneReading(task, store, allUnits, page);
  }
  function currentEvidenceUnits(task, allUnits) {
    const snapshot = textSnapshot(task.projectId);
    if (!task.reviewRoundId) return snapshot.units;
    const frozen = new Map(allUnits.map(unit => [unit.id, unit]));
    return snapshot.units.map(current => {
      const unit = frozen.get(current.id);
      return unit && (unit.revision === current.revision && unit.sourceHash === current.sourceHash
        || isRoundSelfCommit({ id: task.reviewRoundId }, unit, current)) ? unit : current;
    });
  }

  async function requestRecords({ task, pending, candidates, validate, connection, prompt, signal, onTask, allUnits = pending, requestContext }) {
    const lockedNameChecks = requestContext?.promptOptions?.reviewScope?.lockedNameChecks ?? [];
    const readOnlyUnitIds = requestContext?.readOnlyUnitIds;
    let voiceBinding;
    const selectVoice = voiceSelector(task.projectId, task.targetLanguage);
    const assertTargetsFresh = () => {
      requestContext?.assertFresh?.();
      if (!voiceBindingFresh(voiceBinding, selectVoice)) {
        throw Object.assign(new Error('本批人物用语依据已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
      }
      if (replay && (!taskDependenciesFresh(task) || !readReceipts.every(createSemanticContext(currentEvidenceUnits(task, allUnits)).receiptFresh))) {
        throw Object.assign(new Error('原回复所用资料已更新，已保留请求与账目'), { code: 'PRESEND_STALE' });
      }
      if (pending.some(unit => {
        const current = store.unit(task.projectId, unit.id);
        return !current || isAutomationProtected(current) || current.revision !== unit.revision || current.sourceHash !== unit.sourceHash;
      })) throw Object.assign(new Error('本批目标文字在发送前已更新或受到人工保护，已按最新版本重新规划'), { code: 'PRESEND_STALE' });
    };
    const queueSignal = AbortSignal.any([signal, recoveryFor(task.projectId).controller.signal]);
    queueSignal.throwIfAborted();
    if (task.textStop?.code === 'TEXT_READING_STOP') {
      addIssue(task.projectId, 'semantic-evidence', task.textStop.message, undefined, 'warning', { code: task.textStop.code });
      throw textStopError(task.textStop.code, task.textStop.message, task.textStop.reason);
    }
    const budget = normalizeTextRequestBudget(requiredProject(task.projectId).runConfig?.textRequestBudget ?? getSettings().textRequestBudget);
    const budgetBinding = sha256([budget, connectionKey(connection), connection.maxOutputTokens, connection.verifiedBilling]);
    const accepted = acceptedTextIds(task, candidates);
    for (const unit of pending) accepted.delete(unit.id);
    const last = task.requestHistory?.at(-1);
    let staged = task.pendingEvidencePage;
    const currentUnits = task.reviewPage ? allUnits : currentEvidenceUnits(task, allUnits);
    const previousTranslations = new Set(currentUnits.filter(unit => accepted.has(unit.id) && unit.translation !== unit.source)
      .map(unit => candidates.get(unit.id)?.translation ?? unit.translation).filter(Boolean));
    let readingNotes = task.readingNotes && ![...previousTranslations].some(value => task.readingNotes.includes(value))
      ? task.readingNotes : undefined;
    const snapshot = textSnapshot(task.projectId);
    const evidenceContext = currentUnits === snapshot.units ? snapshot.context : createSemanticContext(currentUnits);
    const evidenceIsFresh = evidenceContext.receiptFresh;
    const outdatedHistory = (task.evidenceReadReceipts ?? []).some(receipt => !evidenceIsFresh(receipt));
    if (outdatedHistory || staged?.receipts?.some(receipt => !evidenceIsFresh(receipt))) {
      const requests = staged?.requests;
      readingNotes = undefined;
      task = { ...task, ...(outdatedHistory ? staleReading : {}), pendingEvidencePage: undefined, readingNotes };
      if (requests?.length) {
        const resolved = evidencePage(requests, task, pending, currentUnits, requestContext, connection, accepted, readingNotes);
        const { answers, units, storyReceipts, checkpoint, readMaterialHashes, receipts, localReceipts } = resolved;
        staged = answers.length ? { answers, units, storyReceipts, checkpoint, readMaterialHashes, receipts, requests, localReceipts } : undefined;
        task.pendingEvidencePage = staged;
      } else staged = undefined;
      if (task.dependencies) {
        const dependencies = { ...task.dependencies, receipts: combineReceipts(
          task.dependencies.receipts.filter(receipt => receipt.purpose !== 'evidence'),
          (staged?.receipts ?? []).map(receipt => ({ ...receipt, purpose: 'evidence' }))) };
        task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) };
      }
      store.putTask(task.projectId, task); onTask(task);
      if (!staged) prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, requestContext.references, requestContext.glossary,
        { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
          evidenceResults: [], evidenceHistory: [], readingNotes: undefined });
    }
    const previousReplies = task.evidenceReplies ?? [];
    let references = requestContext.references;
    if (staged) {
      const alreadyRead = new Set(previousReplies.flatMap(answer => answer.returnedIds ?? []));
      references = [...new Map([...staged.units, ...requestContext.references.filter(unit => !alreadyRead.has(unit.id))].filter(unit => !accepted.has(unit.id)
        && !pending.some(target => target.id === unit.id)).map(unit => [unit.id, unit])).values()];
      const visible = [...staged.answers, ...(staged.localReceipts ?? []).slice(0, Math.max(0, 2 - staged.answers.length))];
      const promptOptions = { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
        wireState: task.textWireState, evidenceResults: projectEvidenceReplies(visible, accepted),
        evidenceHistory: compactEvidenceHistory(previousReplies), readingNotes };
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, references, requestContext.glossary, promptOptions);
    } else if (!outdatedHistory && prompt.wire?.payload.readingNotes && !readingNotes) {
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, requestContext.references, requestContext.glossary,
        { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage), readingNotes });
    }
    const requestsDirectory = path.join(requiredProject(task.projectId).workspaceDir, 'requests');
    task = await restoreTextRepair(task, requestsDirectory, isTextRepairFailure);
    prompt = applyTextRepair(rebindTextPrompt(prompt, task.textWireState), task, pending);
    if (prompt.wire?.voiceLockedOverflow) throw Object.assign(voiceCardCapacityError(pending.map(unit => unit.id)), { voicePageCapacity: true });
    voiceBinding = promptVoiceBinding(prompt, pending);
    const evidence = staged?.receipts ?? task.evidenceReadReceipts ?? [];
    let semanticReceipts = evidence;
    const previousTask = task;
    if (!task.reviewRoundId) {
      const { dependencyUnits } = requestContext;
      const dependencies = sentTextDependencies({ prompt, units: dependencyUnits, pending, references, receipts: evidence,
        candidateRecords: [...candidates.values()], unitById: (allUnits === snapshot.units ? snapshot.context : createSemanticContext(allUnits)).unitById, targetLanguage: task.targetLanguage });
      task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) };
      semanticReceipts = combineReceipts([...pending, ...sentReferences(prompt, references)].map(unit => {
        const original = candidates.has(unit.id) && dependencyUnits.find(row => row.id === unit.id);
        const changed = original && (unit.translation !== original.translation || unit.notes !== original.notes);
        return createReadReceipt(changed ? { ...unit, revision: original.revision + 1 } : unit,
          { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) });
      }), evidence);
    }
    const recoveryBinding = { taskId: task.id, projectId: task.projectId, role: task.role,
      targets: pending.map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision })), wire: prompt.wire?.state,
      dependencyHash: task.dependencyHash, reviewScopeVersion: task.reviewRoundId ? reviewVoiceScopeVersion(task.reviewScopeVersion, voiceBinding) : task.reviewScopeVersion,
      targetLanguage: task.targetLanguage, promptVersion: PROMPT_VERSION, connection: { baseUrl: connection.baseUrl, model: connection.model,
        ...reasoningPreference(connection), protocol: connection.protocol },
      system: sha256(prompt.system), prompt: sha256(prompt.prompt),
      replayContext: textReplayContext(prompt.wire, voiceBinding, evidence, semanticReceipts) };
    const logicalStepId = task.logicalStepId ?? task.id;
    const stage = task.reviewStage ?? task.role;
    const requestMaterial = { system: prompt.system, prompt: prompt.prompt, role: task.role, model: connection.model, baseUrl: connection.baseUrl,
      recoveryBinding, projectId: task.projectId, taskId: task.id, logicalStepId, stage, evidenceContinuation: Boolean(staged), targetUnitIds: pending.map(unit => unit.id),
      requestContext: { projectId: task.projectId, taskId: task.id, purpose: task.role } };
    const bindingHash = textRequestBindingHash(requestMaterial);
    const replay = await recoverTextRequest({ last, requestsDirectory, current: { ...requestMaterial,
      recoveryBinding: { ...recoveryBinding, dependencyHash: previousTask.dependencyHash } },
      dependenciesFresh: () => taskDependenciesFresh(previousTask), evidenceFresh: evidenceIsFresh });
    if (replay) { task = previousTask; voiceBinding = replay.voiceBinding; semanticReceipts = replay.semanticReceipts; }
    const readReceipts = replay?.evidence ?? recoveryBinding.replayContext.evidence;
    const awaiting = store.textRequestAwaiting(task.projectId, task.parentLogicalStepId ?? logicalStepId);
    const admission = decideTextRetry({}, 'admission', pending, candidates, { awaiting, replayId: replay && last.id }, {}, Date.now());
    if (admission.action === 'reconcile') {
      throw textStopError('TEXT_REQUEST_AWAITING', '上一条请求未能确认是否扣费，为防重复扣费已暂停并保留进度。核对服务商账单后点击「继续制作」。', admission.reason);
    }
    if (!replay && requiresBudgetReconfiguration(task.textStop?.reason) && task.textStop.budgetBinding === budgetBinding) {
      throw textStopError(task.textStop.code, task.textStop.message, task.textStop.reason);
    }
    const cooldownKey = modelConnectionKey(connection);
    const checkCooldown = () => {
      if (cooldownRemaining(cooldownKey)) throw Object.assign(new Error('等待模型连接冷却'), { code: 'TEXT_CONNECTION_COOLDOWN' });
    };
    if (!replay) checkCooldown();
    const started = Date.now(), replaySettlement = replay ? textReplaySettlement(replay, awaiting.find(record => record.requestId === last.id)) : {};
    let lastProgress = started;
    const request = replay ? { ...last, replayConsumed: true } : { id: randomUUID(), startedAt: now(), requested: pending.length, recoveryBindingHash: bindingHash,
      inputCharacters: requestPromptCharacters(prompt), status: 'receiving', transportRequests: 0,
      ...(prompt.budget ? { previewBudget: { ...prompt.budget, characters: requestPromptCharacters(prompt) } } : {}) };
    const ledgerBinding = { requestId: request.id, logicalStepId, taskId: task.id, role: task.role, stage,
      evidenceContinuation: Boolean(staged), targetUnitIds: requestMaterial.targetUnitIds };
    const observeLedger = patch => store.observeTextRequest(task.projectId, { ...ledgerBinding, ...patch });
    const artifact = replay ? { observe: async () => {}, reference: () => last.artifact, finish: async () => last.artifact, fail: async () => last.artifact }
      : await createRequestArtifact({ directory: requestsDirectory, requestId: request.id, diagnostics,
      request: requestMaterial, secrets: [...secretValues], onLedger: observeLedger });
    await artifact.observe({ type: 'queued' });
    request.artifact = artifact.reference();
    const previous = (replay ? task.requestHistory.slice(0, -1) : task.requestHistory ?? []).slice(-19);
    const save = (patch, quiet = false) => {
      const next = { ...task, ...patch, requestHistory: [...previous, { ...request }] }, receipt = bindReviewPage(next, pending, request.id, patch.reviewCandidate,
        { ...requestContext, allUnits, referenceIds: prompt.material?.referenceIds });
      if (receipt) {
        task = store.putReviewPage(task.projectId, next, receipt, () => assertReviewPageCommit(task, assertTargetsFresh,
          () => currentEvidenceUnits(task, allUnits), next.candidateReadBindings[request.id].evidence));
        restorePageCandidates(task, candidates); trackReviewWrite(task.projectId, task.reviewStage);
      } else { task = next; store.putTask(task.projectId, task); } onTask(task);
      if (!quiet) emit('project', task.projectId);
    };
    if (!replay) save({ requestCount: (task.requestCount ?? 0) + 1, ...(prompt.wire ? { textWireState: prompt.wire.state } : {}) });
    let simulatedReservation, managedTransport = false;
    const reserveSend = ({ index, reservation, compatibilityField }) => {
      assertTargetsFresh();
      managedTransport = true;
      if (index === 1 && simulatedReservation) return simulatedReservation;
      const reserve = () => store.reserveTextSend(task.projectId, { ...ledgerBinding, index, budget, reservation });
      if (!compatibilityField) return reserve();
      return store.transaction(task.projectId, () => {
        const current = store.one('tasks', task.id);
        if (!current || current.textRecoveryWindowId !== task.textRecoveryWindowId) return { ok: false, reason: 'text-request-binding-mismatch' };
        const recovery = textRecoveryFailure(current, pending, `compatibility:${compatibilityField}`, compatibilityField === 'reasoning' ? 2 : 1);
        if (!recovery.allowed) return { ok: false, reason: 'text-compatibility-limit' };
        const admitted = reserve();
        if (admitted.ok) { task = recovery.task; store.putTask(task.projectId, task); onTask(task); }
        return admitted;
      });
    };
    const onDispatched = ({ index }) => { request.transportRequests = index; observeLedger({ index, dispatched: true }); };
    const deliverStaged = () => staged ? { pendingEvidencePage: undefined, readingCheckpoint: staged.checkpoint, textStop: undefined,
      readMaterialHashes: staged.readMaterialHashes, evidenceReadReceipts: staged.receipts,
      readUnitIds: [...new Set([...(task.readUnitIds ?? []), ...staged.units.map(unit => unit.id)])],
      evidenceReplies: [...previousReplies, ...staged.answers.map(evidenceReceipt)],
      storyReadingReceipts: [...(task.storyReadingReceipts ?? []), ...staged.storyReceipts] } : {};
    const observeTransport = event => {
      if (simulatedReservation && !managedTransport && event.type === 'send') return;
      return artifact.observe(event);
    };
    const finishSimulation = async () => {
      if (!simulatedReservation?.ok || managedTransport) return;
      simulatedReservation = undefined;
      onDispatched({ index: 1 });
      await artifact.observe({ type: 'send', index: 1, dispatched: true, simulated: true });
      await artifact.observe({ type: 'locally-resolved' });
    };
    const rejectedEntries = new Map();
    const checkpoint = createRecordCheckpoint({ pending, candidates, normalize: normalizeFragmentTranslation, validate: (unit, translation) => {
      try { validate(unit, translation); }
      catch (error) { rejectedEntries.set(unit.id, { unitId: unit.id, message: errorMessage(error) }); throw error; }
    }, onChange: summary => {
      Object.assign(request, { returned: summary.returned, checkpointed: summary.accepted });
      request.rejectedEntries = [...rejectedEntries.values()];
      for (const unit of pending) if (candidates.has(unit.id)) candidates.set(unit.id, { ...candidates.get(unit.id), requestId: request.id, terminalValidated: true });
    } });
    const preserveNotes = records => Array.isArray(records) ? records.map(record => ({ ...record,
      ...(Object.hasOwn(record ?? {}, 'notes') ? { notes: modelNotes(pending.find(unit => unit.id === record.id), record.notes) } : {}) })) : records;
    let response;
    const beforeIds = new Set(candidates.keys());
    const discardStaleVoice = () => {
      if (!voiceBinding) return;
      const current = selectVoice(voiceBinding.targetIds, voiceBinding.plan);
      for (const unit of pending) if (!voiceBindingFresh(voiceBinding, () => current, [unit.id])) candidates.delete(unit.id);
    };
    const candidateBindings = () => pending.some(unit => candidates.get(unit.id)?.requestId === request.id) ? {
      candidateReadBindings: { ...task.candidateReadBindings, [request.id]: {
        targets: recoveryBinding.targets, evidence: readReceipts,
        ...(voiceBinding ? { voiceBinding } : {}),
        ...(voiceBinding?.cards.length && task.reviewRoundId ? { reviewScopeVersion: recoveryBinding.reviewScopeVersion } : {}),
      } },
    } : {};
    const admitTerminal = records => {
      checkpoint.finish(preserveNotes(records));
      const page = new Map(pending.filter(unit => candidates.has(unit.id)).map(unit => [unit.id, candidates.get(unit.id)]));
      reconcileCandidates({ units: pending, allUnits, candidates: page, validate, normalize: normalizeFragmentTranslation });
      for (const unit of pending) if (!page.has(unit.id)) candidates.delete(unit.id);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
    };
    const bindNameReviews = (review, verified = true) => {
      if (!lockedNameChecks.length) return;
      for (const unit of pending) {
        const required = lockedNameChecks.filter(check => check.unitId === unit.id);
        if (!required.length || !candidates.has(unit.id)) continue;
        const dispositions = (review?.nameReviews ?? []).filter(item => item.unitId === unit.id);
        if (!verified || required.some(check => !dispositions.some(item => item.termId === check.termId))) {
          candidates.delete(unit.id);
          continue;
        }
        const receipts = required.map(check => {
          const { outcome, reason } = dispositions.find(item => item.termId === check.termId);
          return { check, outcome, reason };
        });
        candidates.set(unit.id, { ...candidates.get(unit.id), lockedNameReviews: receipts });
      }
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
    };
    let localStop;
    try {
      assertTargetsFresh();
      if (replay) {
        response = { ...receiveTextResponse(replay.text, replay), finishReason: replay.finishReason };
      } else {
        const exhausted = textRecoveryExhausted(task, pending);
        if (exhausted) throw textStopError('TEXT_RECOVERY_STOP', '这批文字的局部恢复机会已用完，请检查后继续。', exhausted);
        await artifact.observe({ type: 'cooldown' });
        queueSignal.throwIfAborted();
        if (voiceBinding?.cards.length) await refreshProjectVoice(task.projectId, task.targetLanguage);
        // Nothing is bought for stale material: the last gate before the transport call re-checks it
        // and hands the batch back for a replan instead of paying for output that cannot be used.
        if (!task.reviewRoundId && !taskMaterialFresh(task)) throw Object.assign(new Error('共享术语、查询结果或目标文字在发送前已更新，本批已重新规划'), { code: 'PRESEND_STALE' });
        assertTargetsFresh();
        if (!task.reviewRoundId && task.input.some(input => { const current = store.unit(task.projectId, input.id); return current && (current.revision !== input.revision || current.sourceHash !== input.sourceHash); })) {
          throw Object.assign(new Error('本批目标文字在发送前已被修改，已按最新版本重新规划'), { code: 'PRESEND_STALE' });
        }
        if (staged?.receipts?.length && !staged.receipts.every(createSemanticContext(currentEvidenceUnits(task, allUnits)).receiptFresh)) {
          throw Object.assign(new Error('补查材料在发送前已更新，正在重新读取相关页'), { code: 'PRESEND_STALE' });
        }
        task = refreshButtonReservations(task, pending);
        let capacity;
        try { capacity = assertTextRequestCapacity({ connection, system: prompt.system, prompt: prompt.prompt, unitIds: pending.map(unit => unit.id) }); }
        catch (error) { if (voiceBinding?.cards.length) error.voicePageCapacity = true; throw error; }
        request.capacity = { estimatedInputTokens: capacity.estimatedInputTokens, contextWindow: capacity.contextWindow,
          maxOutputTokens: capacity.maxOutputTokens, capacitySource: capacity.capacitySource, overLimit: false };
        save({});
        checkCooldown();
        if (provider !== sdkProvider && budget.maxTokens == null && budget.maxCost == null) {
          simulatedReservation = store.reserveTextSend(task.projectId, { ...ledgerBinding, index: 1, budget });
          if (!simulatedReservation.ok) throw textStopError('TEXT_REQUEST_BUDGET_STOP', '文字请求预算已停止，已保存当前材料与进度。', simulatedReservation.reason);
        }
        if (provider !== sdkProvider && !simulatedReservation) {
          throw textStopError('TEXT_REQUEST_BUDGET_STOP', '当前文字提供方无法核验硬预算。', 'unverified-transport');
        }
        try { response = await provider({ role: task.role, connection, ...prompt, signal, queueSignal, textRequestBudget: budget, reserveSend, onDispatched,
          onTransport: observeTransport, localRequestId: provider === sdkProvider ? request.id : undefined,
          onProgress: progress => {
            request.receivedCharacters = progress.receivedCharacters;
            request.textCharacters = progress.textCharacters ?? 0;
            request.reasoningCharacters = progress.reasoningCharacters ?? 0;
            if (Date.now() - lastProgress < 1000) return;
            lastProgress = Date.now();
            save({});
          } }); }
        finally { await finishSimulation(); }
      }
      if (task.reviewPage) await slots.waitForEarlierReviewPages(task);
      signal.throwIfAborted();
      // A paid response keeps its accounting even when the host rejects its text afterwards.
      Object.assign(request, providerFailure(response));
      if (voiceBinding?.cards.length) await refreshProjectVoice(task.projectId, task.targetLanguage);
      if (replay) assertTargetsFresh();
      task = { ...task, ...deliverStaged() };
      if (response?.evidenceRequests?.length && requestContext) {
        if (!voiceBindingFresh(voiceBinding, selectVoice)) {
          observeLedger({ locallyResolved: true });
          throw Object.assign(new Error('补查请求所用的人物用语依据已更新'), { code: 'PRESEND_STALE' });
        }
        // A request for more evidence is provisional; earlier independent candidates stay saved.
        for (const unit of pending) candidates.delete(unit.id);
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now(), evidenceQuery: true });
        const resolved = evidencePage(response.evidenceRequests, task, pending, allUnits, requestContext, connection, accepted,
          response.readingNotes ?? task.readingNotes);
        const counts = { evidenceRounds: 1, evidenceQueries: response.evidenceRequests.length, localPages: resolved.pageReads, pageHits: resolved.pageHits };
        const readNoProgress = (task.readNoProgress ?? 0) + Number(!resolved.progress);
        const added = createDependencySnapshot({ units: [], referenceUnits: resolved.units, receipts: resolved.receipts,
          preparation: requestContext.promptOptions.preparation, promptVersion: PROMPT_VERSION, targetLanguage: task.targetLanguage });
        const base = task.dependencies ?? textDependencies(requiredProject(task.projectId), pending);
        const dependencies = { ...base, receipts: [...new Map([...base.receipts, ...added.receipts].map(receipt => [sha256(receipt), receipt])).values()],
          decisions: [...new Map([...base.decisions, ...added.decisions].map(decision => [decision.id, decision])).values()] };
        if (readNoProgress >= 3 || !resolved.answers.length) {
          localStop = textStopError('TEXT_READING_STOP', '补查没有可继续读取的新材料，已保存阅读位置。', readNoProgress >= 3 ? 'no-progress-limit' : 'no-unread-page');
        }
        const { answers, units, storyReceipts, checkpoint: readingCheckpoint, readMaterialHashes, localReceipts } = resolved;
        store.transaction(task.projectId, () => {
          observeLedger({ ...counts, locallyResolved: true, ...replaySettlement });
          save({ dependencies, dependencyHash: dependencyHash(dependencies),
            evidenceRounds: (task.evidenceRounds ?? 0) + 1, readNoProgress,
            ...(resolved.readingNotes || typeof response.readingNotes === 'string' && response.readingNotes.trim() ? { readingNotes: resolved.readingNotes ?? response.readingNotes } : {}),
            ...(answers.length ? { pendingEvidencePage: { answers, units, storyReceipts, checkpoint: readingCheckpoint, readMaterialHashes, localReceipts,
              requests: clone(response.evidenceRequests), receipts: combineReceipts(task.evidenceReadReceipts ?? [], resolved.receipts) } }
              : { readingCheckpoint }),
            ...(localReceipts.length ? { localReadingReceipts: [...(task.localReadingReceipts ?? []), ...localReceipts] } : {}),
            ...(localStop ? { textStop: { code: localStop.code, message: localStop.message, reason: localStop.stopReason } } : {}),
            candidateRecords: [...candidates.values()] }, true);
          if (localStop) addIssue(task.projectId, 'semantic-evidence', errorMessage(localStop), undefined, 'warning', { code: localStop.code });
        });
        emit('project', task.projectId);
        await artifact.observe({ type: 'locally-resolved' });
        await artifact.observe({ type: 'evidence-processed', ...counts });
        request.artifact = await artifact.finish(response);
        save({});
        // An evidence round is only usable while every read stays valid: a query answer can change when
        // new project material appears, so this check stays project-wide.
        if (!task.reviewRoundId && !taskMaterialFresh(task)) throw Object.assign(new Error('补查期间文字资料已有更新，正在按最新资料重新安排'), { code: 'REVISION_CONFLICT' });
      } else {
        let review;
        if (response?.review) {
          for (const unit of pending) candidates.delete(unit.id);
          // Revision ownership belongs to the captured request, not a number copied by the model.
          const captured = new Map(pending.map(unit => [unit.id, unit.revision]));
          const bound = Array.isArray(response.review.edits) ? { ...response.review,
            edits: response.review.edits.map(edit => ({ ...edit, expectedRevision: captured.get(edit?.id),
              ...(Object.hasOwn(edit ?? {}, 'notes') ? { notes: modelNotes(pending.find(unit => unit.id === edit?.id), edit.notes) } : {}) })) } : response.review;
          review = materializePartialReviewResponse(bound, { units: pending, allUnits, validate, lockedNameChecks, readOnlyUnitIds });
          for (const entry of review.errors ?? []) for (const id of entry.unitIds ?? []) if (pending.some(unit => unit.id === id))
            rejectedEntries.set(id, { unitId: id, message: entry.message });
          response.records = review.records.map(({ id, translation, notes }) => ({ id, translation, notes }));
        }
        admitTerminal(response?.records);
        bindNameReviews(review);
        discardStaleVoice();
        request.newValidIds = request.newValidIds?.filter(id => candidates.has(id));
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now() });
        const semanticCandidate = response.semanticDecisions?.length && voiceBindingFresh(voiceBinding, selectVoice) ? { requestId: request.id,
          decisions: clone(response.semanticDecisions), receipts: clone(semanticReceipts),
          inputRevisions: pending.map(unit => ({ id: unit.id, revision: unit.revision, sourceHash: unit.sourceHash })) } : undefined;
        store.transaction(task.projectId, () => {
          if (!review) assertReviewPageCommit(task, assertTargetsFresh, () => currentEvidenceUnits(task, allUnits), readReceipts);
          observeLedger({ locallyResolved: true, ...replaySettlement });
          const bindings = candidateBindings();
          if (!task.reviewRoundId && request.newValidIds?.length) {
            retainFreshCandidates({ ...task, ...bindings }, currentEvidenceUnits(task, allUnits), candidates);
            task = clearTextRecovery(task, request.newValidIds.filter(id => candidates.has(id) && !task.nativeRepair?.unitIds.includes(id)));
          }
          save({ ...settleTextRepair(task, pending, candidates, request), candidateRecords: [...candidates.values()], ...bindings, textStop: undefined,
            responseSummary: { requested: pending.length, returned: request.returned, accepted: candidates.size, finishReason: response.finishReason },
            ...(review ? { reviewCandidate: review, reviewedUnitIds: [...new Set([...(task.reviewedUnitIds ?? []),
              ...review.reviewedIds.filter(id => candidates.has(id))])] } : {}),
            ...(semanticCandidate ? { semanticCandidates: [...(task.semanticCandidates ?? []), semanticCandidate] } : {}) }, true);
        });
        emit('project', task.projectId);
        await artifact.observe({ type: 'locally-resolved' });
        request.artifact = await artifact.finish(response);
        save({});
        return [...checkpoint.errors, ...(review?.errors ?? []).map(error => error.message)];
      }
    } catch (error) {
      if (replay && signal.aborted) throw error;
      if (error.completedRecords?.length && (!task.reviewPage || error.partialReview)) {
        admitTerminal(error.completedRecords);
        bindNameReviews(undefined, false);
      }
      discardStaleVoice();
      if (task.reviewRoundId && error.code === 'PRESEND_STALE') for (const unit of pending) candidates.delete(unit.id);
      const failedAt = Date.now(), info = textFailureFacts(error, failedAt);
      const capacityFailure = textCapacityFailure(error);
      const invalidated = new Set((error.invalidatedIds ?? []).filter(id => pending.some(unit => unit.id === id)));
      for (const id of invalidated) if (!rejectedEntries.has(id)) rejectedEntries.set(id, { unitId: id, message: errorMessage(error) });
      request.rejectedEntries = [...rejectedEntries.values()];
      const invalidGroups = new Set(pending.filter(unit => invalidated.has(unit.id)).map(unit => unit.context?.syncGroup).filter(Boolean));
      for (const unit of pending) if (invalidated.has(unit.id) || invalidGroups.has(unit.context?.syncGroup)) candidates.delete(unit.id);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      let staleReview;
      if (task.reviewRoundId && error.partialReview) {
        if (task.reviewPage) await slots.waitForEarlierReviewPages(task);
        const captured = new Map(pending.map(unit => [unit.id, unit.revision]));
        const partial = materializePartialReviewResponse({ ...error.partialReview,
          edits: error.partialReview.edits.map(edit => ({ ...edit, expectedRevision: captured.get(edit.id),
            ...(Object.hasOwn(edit, 'notes') ? { notes: modelNotes(pending.find(unit => unit.id === edit.id), edit.notes) } : {}) })),
          invalidEntries: [...(error.partialReview.invalidEntries ?? []), ...pending.filter(unit => invalidated.has(unit.id) || invalidGroups.has(unit.context?.syncGroup))
            .map(unit => ({ unitId: unit.id, message: '本次回复中的对应条目有歧义，需要重新确认。' }))] },
        { units: pending, allUnits, validate, lockedNameChecks, readOnlyUnitIds });
        for (const entry of partial.errors ?? []) for (const id of entry.unitIds ?? []) if (pending.some(unit => unit.id === id))
          rejectedEntries.set(id, { unitId: id, message: entry.message });
        checkpoint.append(partial.records.map(({ id, translation, notes }) => ({ id, translation, notes })));
        bindNameReviews(partial);
        discardStaleVoice();
        const saved = new Set([...(task.reviewedUnitIds ?? []), ...partial.reviewedIds].filter(id => candidates.has(id)));
        try {
          save({ reviewedUnitIds: [...saved], reviewCandidate: partial,
            reviewIssues: [...(task.reviewIssues ?? []), ...partial.issues], candidateRecords: [...candidates.values()], ...candidateBindings() });
        } catch (rejection) {
          if (rejection.code !== 'PRESEND_STALE') throw rejection;
          staleReview = rejection;
          for (const unit of pending) candidates.delete(unit.id);
        }
      }
      Object.assign(request, { status: signal.aborted || textPausePending(task.projectId) ? 'cancelled' : 'failed', elapsedMs: Date.now() - started,
        finishedAt: now(), error: errorMessage(error), ...(info.code ? { code: info.code } : {}), ...(info.status ? { httpStatus: info.status } : {}),
        ...providerFailure(error, failedAt), ...(capacityFailure ? { capacityFailure } : {}) });
      const transport = decideTextRetry(info, 'transport', pending, candidates, undefined, { used: task.transportWindowAttempts ?? 0 }, failedAt);
      if (transport.action === 'defer') cooldown.deferUntil(cooldownKey, transport.deadline);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      save({ ...(textStructureFailure(error) && !durableTextStop(error) ? deliverStaged() : {}),
        ...settleTextRepair(task, pending, candidates, request, request.status === 'failed' && isTextRepairFailure(error) ? error : undefined),
        candidateRecords: [...candidates.values()], ...candidateBindings(), error: errorMessage(error), lastFailure: failureDetails(error, request),
        ...(durableTextStop(error) ? { textStop: { code: error.code, message: errorMessage(error), reason: error.stopReason,
          ...(requiresBudgetReconfiguration(error.stopReason) ? { budgetBinding } : {}) } } : {}) });
      if (task.reviewPage && response && error.code === 'PRESEND_STALE') await artifact.observe({ type: 'locally-resolved' });
      request.artifact = await artifact.fail(error, response);
      save({});
      if (error.code === 'READ_NO_PROGRESS') addIssue(task.projectId, 'semantic-evidence', errorMessage(error));
      throw staleReview ?? error;
    }
    if (localStop) throw localStop;
    return requestRecords({ task, pending, candidates, validate, connection, prompt, signal, onTask, allUnits, requestContext });
  }

  return { currentEvidenceUnits, requestRecords };
}
