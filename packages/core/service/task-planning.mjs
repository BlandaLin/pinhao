import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { PROMPT_VERSION } from '../provider.mjs';
import { sha256 } from '../../exchange/index.mjs';
import { scanTerminology, relevantGlossary, incrementalTerminologyCandidates } from '../glossary.mjs';
import { createTaskIndex } from '../task-index.mjs';
import { iterateRequestBatches } from '../request-batches.mjs';
import { translationTaskCredit } from '../progress.mjs';
import { dependencyHash, retainDependencySnapshot, freshSemanticPreparation } from '../semantic-state.mjs';
import { isAutomationProtected } from '../review-contract.mjs';
import { createReviewRound, isReviewCovered, inheritTextRecovery, inheritTextRepair } from '../review-round.mjs';
import { buildStoryContext } from '../../exchange/story.mjs';
import { confirmedSourceFact } from '../../exchange/source-context.mjs';
import { groupUnits, createRunScope, retainTaskUnits } from '../unit-grouping.mjs';
import { now, clone } from './project-state.mjs';
import {
  verifiedCandidates, pendingTranslation, automaticReview, reviewNeeded, acceptedTextIds, staleReading,
  readingState, renewedReadingWindow,
} from './text-material.mjs';
import { textCapacityFailure } from './failures.mjs';
import { issueUnitIds, reviewConcernIds } from './review-planning.mjs';

export function createTaskPlanning({
  projectState, connections, issues, buttons, voice, textMaterial, imageTasks, reviewPlanning, planning,
  lifecycle, textPausePending, errorMessage, wake, dispatchQueued,
}) {
  const { store, textSnapshot, requiredProject, updateProject, projectStory } = projectState;
  const { getSettings, projectStyle } = connections;
  const { addIssue, pauseAfterTextResponses } = issues;
  const { buttonOptions, planButtonReuse } = buttons;
  const { refreshProjectVoice, voicePromptOptions } = voice;
  const { textDependencies } = textMaterial;
  const { queueImages } = imageTasks;
  const {
    persistRound, loadRound, finishTerminology, currentNameChecks, discloseProtectedNames, openUnitIssues,
    planReview,
  } = reviewPlanning;

  const hasReplayableRequest = task => {
    const last = task?.requestHistory?.at(-1);
    return last?.artifact && !last.replayConsumed && ['receiving', 'cancelled'].includes(last.status);
  };

  function queue(project, index, role, units, kind, allUnits, predecessor, buttonReservations) {
    const projectId = project.id;
    const selected = project.runConfig?.connections[role] ?? (getSettings().roles[role].useShared ? getSettings().connection : getSettings().roles[role].connection);
    const targetLanguage = project.runConfig?.targetLanguage ?? getSettings().targetLanguage;
    const dependencies = units.length ? textDependencies(project, units, allUnits, undefined, kind) : undefined;
    const depsHash = dependencies ? dependencyHash(dependencies) : undefined;
    const fingerprint = sha256({ role, kind, adaptation: kind === 'adaptation' ? project.adaptationRequest?.id : undefined, prompt: PROMPT_VERSION, source: project.sourceFingerprint, targetLanguage, endpoint: selected.baseUrl, model: selected.model, dependencyHash: depsHash, units: units.map((u) => [u.id, u.revision, u.sourceHash, u.translation, u.notes]) });
    const input = units.map(u => ({ id: u.id, revision: u.revision, sourceHash: u.sourceHash }));
    // A planning preview can be wider than the paid page. Keep the artifact on its
    // original task when the same targets resume; recovery verifies its sent dependencies.
    const resumeCapture = hasReplayableRequest(predecessor) && predecessor.promptVersion === PROMPT_VERSION
      && predecessor.targetLanguage === targetLanguage && isDeepStrictEqual(predecessor.input, input);
    const match = resumeCapture ? predecessor : index.find({ fingerprint, role, kind, targetLanguage, input, dependencyHash: depsHash, promptVersion: PROMPT_VERSION }) ?? index.byFingerprint(fingerprint);
    const splitFingerprint = predecessor && match && match.id !== predecessor.id
      && (match.logicalStepId ?? match.id) !== (predecessor.logicalStepId ?? predecessor.id)
      ? sha256([fingerprint, predecessor.logicalStepId ?? predecessor.id]) : undefined;
    const existing = splitFingerprint ? index.byFingerprint(splitFingerprint) : match;
    const previousReuse = existing?.requestCount ? existing.buttonReuse : predecessor?.requestCount ? predecessor.buttonReuse : undefined;
    const reservations = role === 'translation' ? units.flatMap(unit => {
      const reservation = existing?.requestCount || predecessor?.requestCount ? previousReuse?.[unit.id] : buttonReservations?.get(unit.id);
      return reservation ? [[unit.id, reservation]] : [];
    }) : [];
    const buttonReuse = reservations.length ? Object.fromEntries(reservations) : undefined;
    if (existing) {
      if (['paused', 'stale', 'queued', 'succeeded'].includes(existing.status) && existing.status !== 'queued') {
        const hasEvidence = Boolean(existing.evidenceReplies?.length || existing.readingCheckpoint || existing.pendingEvidencePage);
        const preserveEvidence = hasEvidence && existing.targetLanguage === targetLanguage && existing.promptVersion === PROMPT_VERSION;
        const replaying = hasReplayableRequest(existing) || existing.requestHistory?.at(-1)?.status === 'receiving';
        const nextDependencies = replaying ? existing.dependencies
          : preserveEvidence ? retainDependencySnapshot(existing.dependencies, units.map(unit => unit.id)) : dependencies;
        const next = { ...existing, buttonReuse, dependencies: nextDependencies, dependencyHash: nextDependencies ? dependencyHash(nextDependencies) : depsHash,
          ...(hasEvidence && !preserveEvidence ? { ...staleReading, ...(existing.textStop?.code === 'TEXT_READING_STOP' ? { textStop: undefined } : {}) } : {}),
          ...renewedReadingWindow(existing, selected),
          status: 'queued', connection: clone(selected), targetLanguage, promptVersion: PROMPT_VERSION, error: undefined };
        store.putTask(projectId, next); index.set(next);
        return next;
      }
      return existing;
    }
    const id = randomUUID(), unitIds = units.map(unit => unit.id);
    const next = { id, projectId, role, ...(kind ? { kind } : {}), ...(buttonReuse && Object.keys(buttonReuse).length ? { buttonReuse } : {}), status: 'queued', fingerprint: splitFingerprint ?? fingerprint, dependencies, dependencyHash: depsHash, connection: clone(selected), targetLanguage, unitIds, input, attempts: 0, promptVersion: PROMPT_VERSION, createdAt: now(),
      ...(role !== 'technical' ? { logicalStepId: predecessor?.logicalStepId ?? predecessor?.id ?? id, textRecoveryWindowId: project.runConfig?.windowId, readNoProgress: 0 } : {}) };
    if (predecessor) {
      const owned = new Set(unitIds), fresh = predecessor.promptVersion === PROMPT_VERSION && predecessor.targetLanguage === targetLanguage;
      const retained = fresh ? retainDependencySnapshot(predecessor.dependencies, unitIds) : undefined;
      Object.assign(next, fresh ? readingState(predecessor) : {},
        { inheritedAcceptedUnitIds: [...acceptedTextIds(predecessor, new Map())], textWireState: predecessor.textWireState,
          candidateRecords: verifiedCandidates(predecessor).filter(record => owned.has(record.id)),
          reviewedUnitIds: predecessor.reviewedUnitIds?.filter(id => owned.has(id)),
          candidateReadBindings: predecessor.candidateReadBindings,
          semanticCandidates: predecessor.semanticCandidates,
          nativeRejections: predecessor.nativeRejections,
          nativeRepair: predecessor.nativeRepair && { ...predecessor.nativeRepair, unitIds: predecessor.nativeRepair.unitIds.filter(id => owned.has(id)) },
          ...(fresh || predecessor.textStop?.code !== 'TEXT_READING_STOP' ? { textStop: predecessor.textStop } : {}),
          ...renewedReadingWindow(predecessor, selected),
          ...(retained ? { dependencies: retained, dependencyHash: dependencyHash(retained) } : {}) });
      Object.assign(next, inheritTextRepair(inheritTextRecovery(next, [predecessor]), fresh ? predecessor : undefined));
      store.transaction(projectId, () => {
        const remaining = predecessor.input.filter(item => !owned.has(item.id));
        const previous = { ...predecessor, input: remaining,
          unitIds: [...new Set([...remaining.map(item => item.id), ...translationTaskCredit(predecessor).unitIds])],
          candidateRecords: (predecessor.candidateRecords ?? []).filter(record => !owned.has(record.id)),
          status: remaining.length ? 'paused' : 'stale' };
        store.putTask(projectId, previous);
        index.set(previous);
        store.putTask(projectId, next);
      });
    } else store.putTask(projectId, next);
    index.set(next);
    return next;
  }

  function plan(projectId) {
    if (planning.has(projectId)) return planning.get(projectId);
    const promise = planProject(projectId).finally(() => planning.delete(projectId));
    planning.set(projectId, promise); return promise;
  }
  async function planProject(projectId) {
    if (lifecycle.closing || textPausePending(projectId)) return;
    if (requiredProject(projectId).voiceMemory) await refreshProjectVoice(projectId);
    let project = requiredProject(projectId);
    if (lifecycle.closing || project.status !== 'running' || textPausePending(projectId)) return;
    const inScope = createRunScope(project.runConfig?.scopeUnitIds);
    const tasks = store.tasks(projectId, { statuses: ['paused', 'queued', 'running'] }).filter(task => {
      if (!['glossary', 'glossary-repair'].includes(task.kind)) return true;
      store.putTask(projectId, { ...task, status: 'cancelled', replacementReason: 'post-translation-terminology' });
      return false;
    });
    const index = createTaskIndex(tasks, {
      lookupFingerprint: fingerprint => store.taskByFingerprint(projectId, fingerprint),
      orderFor: task => store.taskOrder(task.id),
    });
    const queueWindow = getSettings().concurrency * 2;
    let planningUnits, buttonReservations;
    const enqueue = (role, units, kind, predecessor) => queue(project, index, role, units, kind, planningUnits, predecessor, buttonReservations);
    const adapting = project.adaptationRequest && !project.adaptationDeferred;
    if (adapting) {
      enqueue('technical', [], 'adaptation');
      if (!project.prepared || !project.workbenchDir || project.roundtripError || project.acceptance?.pendingIntegration) return;
    }
    if (project.runConfig?.extractionOnly) {
      if (!adapting && project.status === 'running') updateProject(projectId, { status: 'ready', stage: '文字工作台就绪', runConfig: project.runConfig.textRequestBudget && { textRequestBudget: project.runConfig.textRequestBudget, connections: {} } });
      return;
    }
    if (['all', 'translation'].includes(project.runConfig?.mode ?? 'all') && (project.runConfig?.processImages ?? getSettings().processImages) && !project.imagesPrepared) { queueImages(projectId); return; }
    let round = project.textRound?.phase === 'committed' ? { id: project.textRound.id, stage: 'committed' } : await loadRound(projectId);
    if (round?.format && round.stage !== 'committed') { await planReview(projectId, round); return; }
    let units = planningUnits = textSnapshot(projectId).units;
    let glossary = project.nameGlossary ?? scanTerminology([], undefined, project.runConfig?.targetLanguage ?? getSettings().targetLanguage);
    const mode = project.runConfig?.mode;
    const coverageOptions = buttonOptions(project);
    const needsReview = project.runConfig?.proofreading ?? getSettings().proofreading;
    let checks = needsReview ? currentNameChecks(project, units, glossary) : [];
    let issues = needsReview ? openUnitIssues(projectId) : [];
    let nameIds = new Set(checks.map(check => check.unitId)), issueIds = needsReview ? reviewConcernIds(units, glossary, issues) : new Set();
    if (!round || round.stage === 'committed') {
      if (needsReview && (checks.length || issues.some(issue => issue.category === 'locked-name-protected'))) discloseProtectedNames(projectId, units, checks);
      const targets = units.filter(unit => inScope(unit) && (automaticReview(mode) && pendingTranslation(unit)
        || needsReview && reviewNeeded(unit, mode, nameIds, issueIds, coverageOptions)));
      if (targets.length) round = await persistRound(projectId, { id: randomUUID(), projectId, targetIds: targets.map(unit => unit.id), stage: 'translation', revision: 0, runId: project.runConfig.runId });
    }
    const roundIds = round && round.stage !== 'committed' ? new Set(round.targetIds) : undefined;
    const pendingInRound = unit => pendingTranslation(unit) && inScope(unit) && (!roundIds || roundIds.has(unit.id)) && automaticReview(mode);
    const reuse = planButtonReuse(project, units, units.filter(pendingInRound), tasks);
    buttonReservations = reuse.reservations;
    if (reuse.reused) units = planningUnits = textSnapshot(projectId).units;
    const preparation = freshSemanticPreparation(project.semanticPreparation, { units, context: textSnapshot(projectId).context });
    const enqueueText = async (role, selected, kind) => {
      const version = store.unitVersion(projectId), runId = project.runConfig.runId, glossaryHash = project.nameGlossary?.hash;
      const preparationRevision = project.semanticPreparation?.revision;
      const current = () => !lifecycle.closing && !lifecycle.closed && requiredProject(projectId).status === 'running'
        && !textPausePending(projectId) && requiredProject(projectId).runConfig.runId === runId
        && store.unitVersion(projectId) === version && requiredProject(projectId).nameGlossary?.hash === glossaryHash
        && requiredProject(projectId).semanticPreparation?.revision === preparationRevision;
      const releasePlanningTurn = async () => {
        dispatchQueued(projectId);
        await new Promise(resolve => setImmediate(resolve));
        if (current()) return true;
        if (!lifecycle.closing && !lifecycle.closed && requiredProject(projectId).status === 'running' && !textPausePending(projectId)) wake();
        return false;
      };
      const available = new Map(selected.map(unit => [unit.id, unit]));
      const reserved = new Set();
      let capacity = queueWindow;
      // Existing batches own their inputs until completion, even after a single manual edit.
      for (const task of tasks.filter(task => task.role === role && task.kind === kind && ['running', 'queued'].includes(task.status))) {
        capacity = Math.max(0, capacity - 1);
        for (const id of task.unitIds) if (available.has(id)) reserved.add(id);
      }
      for (const task of tasks.filter(task => task.role === role && task.kind === kind && task.status === 'paused' && task.targetLanguage === (project.runConfig?.targetLanguage ?? getSettings().targetLanguage))) {
        if (!capacity) break;
        const reusable = retainTaskUnits(task, [], units, { current: { get: textSnapshot(projectId).context.unitById }, available, reserved });
        if (!reusable.length) continue;
        enqueue(role, reusable, kind, task);
        for (const unit of reusable) reserved.add(unit.id);
        capacity--;
        if (!await releasePlanningTurn()) return;
      }
      if (!capacity) return;
      const groups = groupUnits(selected.filter(unit => !reserved.has(unit.id))).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
      try { for (const group of iterateRequestBatches(groups, { role: kind ?? role, targetLanguage: project.runConfig?.targetLanguage ?? getSettings().targetLanguage,
        maxBatches: capacity, connection: project.runConfig?.connections?.[role],
        allUnits: units, referenceSelector: textSnapshot(projectId).references, glossaryForUnits: batch => relevantGlossary(glossary, batch),
        story: projectStory(projectId, units),
        promptOptions: batch => ({ reviewProtocol: role === 'proofreading', preparation,
          ...(projectStyle(project) ? { translationStyle: projectStyle(project) } : {}),
          ...voicePromptOptions(requiredProject(projectId), batch),
          terminologyCandidates: incrementalTerminologyCandidates(units, batch, glossary, project.runConfig?.targetLanguage ?? getSettings().targetLanguage) }) })) {
        if (!current()) { wake(); return; }
        enqueue(role, group, kind);
        if (!await releasePlanningTurn()) return;
      } }
      catch (error) {
        if (error.code !== 'TEXT_GROUP_CAPACITY_EXCEEDED') throw error;
        addIssue(projectId, 'text-capacity', errorMessage(error), error.unitIds?.[0], 'warning', { capacityFailure: textCapacityFailure(error) });
        pauseAfterTextResponses({ projectId, role }, error); wake(); return;
      }
    };
    const pending = units.filter(pendingInRound);
    const readyGroups = groupUnits(pending.filter(unit => !reuse.held.has(unit.id)));
    if (!project.sampleValidation && pending.length) {
      const sample = readyGroups.find((group) => group.some((u) => u.kind === 'message')) ?? readyGroups[0];
      if (sample) {
        const [first] = sample, source = first.context?.sourceContext;
        // A shared containing record alone does not establish a dialogue block for the first writer check.
        const structuralRecord = !first.context?.syncGroup && confirmedSourceFact(source, 'origin')?.basis === 'host-record-resource'
          && !confirmedSourceFact(source, 'blockKey');
        await enqueueText('translation', structuralRecord ? [first] : sample);
      }
      return;
    }
    await enqueueText('translation', readyGroups.flat());
    if (lifecycle.closing || lifecycle.closed || requiredProject(projectId).status !== 'running' || textPausePending(projectId)) return;
    const proofreading = requiredProject(projectId).runConfig?.proofreading ?? getSettings().proofreading;
    if (round?.stage === 'translation' && !pending.length
        && !store.tasks(projectId, { statuses: ['queued', 'running'] }).some(task => task.role === 'translation')) {
      ({ units, glossary } = finishTerminology(projectId, unit => inScope(unit) && (!roundIds || roundIds.has(unit.id))));
      if (proofreading) {
        checks = currentNameChecks(project, units, glossary);
        issues = openUnitIssues(projectId);
        nameIds = new Set(checks.map(check => check.unitId)); issueIds = reviewConcernIds(units, glossary, issues);
        if (checks.length || issues.some(issue => issue.category === 'locked-name-protected')) discloseProtectedNames(projectId, units, checks);
      }
    }
    const reviewOptions = glossary === coverageOptions.glossary ? coverageOptions : { ...coverageOptions, glossary };
    const toProofread = proofreading ? units.filter(unit => inScope(unit) && (!roundIds || roundIds.has(unit.id) || automaticReview(mode) && nameIds.has(unit.id))
      && reviewNeeded(unit, mode, nameIds, issueIds, reviewOptions)) : [];
    if (proofreading && round?.stage === 'translation' && !pending.length
        && !store.tasks(projectId, { statuses: ['queued', 'running'] }).some(task => task.role === 'translation')) {
      if (!toProofread.length && round.targetIds.length) {
        if (units.filter(unit => roundIds.has(unit.id)).every(unit => isAutomationProtected(unit) || isReviewCovered(unit, mode, reviewOptions))) {
          await persistRound(projectId, { ...round, stage: 'committed' }); wake(); return;
        }
        updateProject(projectId, { status: 'paused', stage: '本轮文字等待重试', lastError: '本轮尚未取得有效译文，已保留当前成果，可重试问题文字或导出工作包' }); return;
      }
      round = await persistRound(projectId, createReviewRound({ id: round.id, projectId, units,
        targetIds: toProofread.map(unit => unit.id), story: buildStoryContext(units, { sourceRevision: project.sourceFingerprint }), glossary,
        mode, lowRiskMenuReviewPercent: project.runConfig?.lowRiskMenuReviewPercent, buttonOptions: reviewOptions,
        reviewIssueUnitIds: issueUnitIds(issues) }));
      await planReview(projectId, round); return;
    }
    if (!proofreading && round?.stage === 'translation' && !pending.length
        && !store.tasks(projectId, { statuses: ['queued', 'running'] }).some(task => task.role === 'translation')) {
      await persistRound(projectId, { ...round, stage: 'committed' }); wake();
    }
  }

  return { plan };
}
