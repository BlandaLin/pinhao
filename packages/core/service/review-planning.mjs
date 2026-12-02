import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { PROMPT_VERSION, normalizeFragmentTranslation } from '../provider.mjs';
import { sha256 } from '../../exchange/index.mjs';
import {
  scanTerminology, terminologyUpdates, terminologyReviewStamp, createNameContext, stampedNameChecks, lockedNameReviewStamp,
  samplingTerminologyRiskIds,
} from '../glossary.mjs';
import { reconcileCandidates } from '../result-acceptance.mjs';
import { isAutomationProtected } from '../review-contract.mjs';
import {
  prepareReviewTransport, refreshReviewRound, reviewScopes, reviewView, reviewScopeVersion, currentReviewTasks,
  reviewStageComplete, reviewProgressProjection, reviewOutcome, finalizeIndependentReview,
  invalidatedIndependentReviews, isRoundSelfCommit, matchesRoundSelfResult, preserveLegacySceneHistory,
  carryReviewCandidates, reviewPageTaskFields, inheritTextRecovery, assertReviewRoundIdentity,
  inheritTextRepair,
} from '../review-round.mjs';
import { now, clone } from './project-state.mjs';
import { validateTextTranslation, verifiedCandidates, sampledCoverage, renewedReadingWindow } from './text-material.mjs';

export const issueUnitIds = issues => [...new Set(issues.map(issue => issue.unitId))].sort();

export function reviewConcernIds(units, glossary, issues) {
  const sampled = units.filter(unit => unit.status === 'translated' && sampledCoverage(unit.reviewCoverage));
  return new Set([...issueUnitIds(issues), ...samplingTerminologyRiskIds(sampled, glossary)]);
}

export function createReviewPlanning({
  projectState, connections, issues, buttons, voice, textMaterial,
  lifecycle, active, textPausePending, errorMessage, wake, dispatchQueued,
}) {
  const { reviewWrites, store, textSnapshot, requiredProject, updateProject, commitUnit } = projectState;
  const { getSettings } = connections;
  const { addIssue, resolveIssues, skipRecord } = issues;
  const { buttonOptions } = buttons;
  const { voiceLanguage, acceptVoiceCandidates, voiceSelector } = voice;
  const { retainFreshCandidates } = textMaterial;

  const roundCache = new Map(), roundChecks = new Map(), lockedNameScans = new Map();

  async function persistRound(projectId, round) {
    const project = requiredProject(projectId), directory = path.join(project.workspaceDir, 'rounds', round.id);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${round.revision ?? 0}.json`), temporary = `${file}.${randomUUID()}.tmp`;
    const cached = roundCache.get(projectId);
    const sameMaterial = cached?.path === file && cached.round.format === round.format && cached.round.revision === round.revision;
    if (!sameMaterial) { await writeFile(temporary, JSON.stringify(round), 'utf8'); await rename(temporary, file); }
    roundCache.set(projectId, { path: file, round });
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    const textRound = { id: round.id, path: file, phase: round.stage ?? 'translation',
      targetCount: round.targetIds.length, ...(round.committedAt ? { committedAt: round.committedAt } : {}),
      candidates: tasks.filter(task => task.status === 'succeeded').length, ...reviewProgressProjection(round, tasks) };
    updateProject(projectId, { textRound, runConfig: { ...requiredProject(projectId).runConfig, reviewRoundId: round.id } });
    if (round.stage === 'committed') { roundCache.delete(projectId); roundChecks.delete(projectId); }
    return round;
  }
  function saveReviewProgress(projectId, round, refresh = false) {
    const pointer = requiredProject(projectId).textRound;
    if (!round || pointer?.id !== round.id || pointer.phase !== round.stage) return;
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    const project = requiredProject(projectId), next = { ...pointer, ...reviewProgressProjection(round, tasks,
      refresh && textSnapshot(projectId).units, project.nameGlossary, voiceSelector(projectId, round.targetLanguage),
      { project, openIssueIds: () => issueUnitIds(openUnitIssues(projectId)) }), candidates: tasks.filter(task => task.status === 'succeeded').length };
    if (sha256(pointer) !== sha256(next)) updateProject(projectId, { textRound: next });
  }
  async function loadRound(projectId) {
    const project = requiredProject(projectId), pointer = project.textRound;
    assertReviewRoundIdentity(project, () => store.tasks(projectId));
    if (!pointer) return undefined;
    const cached = roundCache.get(projectId);
    if (cached?.path === pointer.path && cached.round.id === pointer.id && cached.round.stage === pointer.phase) return cached.round;
    const round = JSON.parse(await readFile(pointer.path, 'utf8'));
    if (round.projectId !== projectId || round.id !== pointer.id) throw new Error('校对轮次与项目不匹配，请保留工作目录并检查轮次材料');
    const latest = requiredProject(projectId).textRound;
    if (latest?.path !== pointer.path || latest.id !== pointer.id || latest.phase !== pointer.phase) return loadRound(projectId);
    const loaded = roundCache.get(projectId);
    if (loaded?.path === pointer.path && loaded.round.id === pointer.id && loaded.round.stage === pointer.phase) return loaded.round;
    round.stage = pointer.phase;
    roundCache.set(projectId, { path: pointer.path, round }); return round;
  }
  function finishTerminology(projectId, canWrite = () => true) {
    const project = requiredProject(projectId);
    let units = textSnapshot(projectId).units;
    let glossary = scanTerminology(units, project.nameGlossary, project.runConfig?.targetLanguage ?? project.targetLanguage);
    const byId = new Map(units.map(unit => [unit.id, unit]));
    store.transaction(projectId, () => {
      for (const patch of terminologyUpdates(units, glossary)) {
        const unit = byId.get(patch.id);
        if (!unit || !canWrite(unit) || isAutomationProtected(store.unit(projectId, unit.id))) continue;
        try {
          validateTextTranslation(unit, patch.translation, { submitted: true, targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage });
          const previous = unit.terminologyNormalization;
          commitUnit(projectId, unit, { translation: patch.translation, terminologyNormalization: {
            sourceHash: unit.sourceHash,
            originalTranslation: previous?.sourceHash === unit.sourceHash && previous.appliedTranslation === unit.translation
              ? previous.originalTranslation : unit.translation,
            appliedTranslation: patch.translation,
          } }, unit.revision);
        } catch (error) { addIssue(projectId, 'terminology', `姓名字段保留现有译文：${errorMessage(error)}`, unit.id, 'warning'); }
      }
    });
    units = textSnapshot(projectId).units;
    glossary = scanTerminology(units, glossary, project.runConfig?.targetLanguage ?? project.targetLanguage);
    if (glossary.hash !== project.nameGlossary?.hash) updateProject(projectId, { nameGlossary: glossary });
    return { units, glossary };
  }

  function currentNameChecks(project, units, glossary, targets = units) {
    const version = store.unitVersion(project.id);
    const language = project.runConfig?.targetLanguage ?? project.targetLanguage ?? getSettings().targetLanguage;
    const { sourceLanguage } = project;
    let scan = lockedNameScans.get(project.id);
    if (!scan || scan.version !== version || scan.glossary !== glossary?.hash || scan.language !== language
        || scan.sourceLanguage !== sourceLanguage) {
      scan = { version, glossary: glossary?.hash, language, sourceLanguage,
        context: createNameContext(units, glossary, { targetLanguage: language, sourceLanguage }) };
      lockedNameScans.set(project.id, scan);
    }
    if (targets !== units) return stampedNameChecks(targets, scan.context);
    return scan.checks ??= stampedNameChecks(units, scan.context);
  }

  function discloseProtectedNames(projectId, units, checks) {
    const protectedIds = new Set(units.filter(isAutomationProtected).map(unit => unit.id));
    const affected = new Set(checks.filter(check => protectedIds.has(check.unitId)).map(check => check.unitId));
    const cleared = store.all('issues', projectId).filter(issue => issue.category === 'locked-name-protected' && !issue.resolvedAt && !affected.has(issue.unitId));
    if (cleared.length) resolveIssues(projectId, ['locked-name-protected'], cleared.map(issue => issue.unitId));
    for (const id of affected) addIssue(projectId, 'locked-name-protected', '此处人名可能与锁定译名不一致，已保留受保护的译文。', id);
  }

  const openUnitIssues = projectId => store.all('issues', projectId).filter(issue => !issue.resolvedAt && issue.unitId);

  function pruneReviewVoice(projectId, round, tasks) {
    if (!requiredProject(projectId).voiceMemory) return;
    const stages = ['scene', 'consistency', 'resolve'];
    const current = stages.slice(0, stages.indexOf(round.stage) + 1).flatMap(stage => currentReviewTasks(round, tasks, stage));
    let rewind;
    for (const task of current.filter(task => ['succeeded', 'skipped', 'paused', 'queued'].includes(task.status) && task.candidateReadBindings)) {
      const candidates = new Map(verifiedCandidates(task).map(record => [record.id, record]));
      const count = candidates.size;
      retainFreshCandidates(task, round.units, candidates, { voiceOnly: true });
      if (candidates.size === count) continue;
      rewind ??= task.reviewStage;
      const reviewedUnitIds = (task.reviewedUnitIds ?? []).filter(id => candidates.has(id));
      const reviewIssues = (task.reviewIssues ?? []).filter(issue => candidates.has(issue.unitId));
      Object.assign(task, { status: 'paused', candidateRecords: [...candidates.values()], reviewedUnitIds,
        reviewIssues, reviewChangedIds: task.reviewChangedIds?.filter(id => candidates.has(id)),
        reviewCandidate: { ...task.reviewCandidate, reviewedIds: reviewedUnitIds, issues: reviewIssues },
        finishedAt: undefined, windowAttempts: 0, transportWindowAttempts: 0 });
      store.putTask(projectId, task);
    }
    return rewind;
  }

  async function rewindReviewVoice(projectId, round, tasks, stage) {
    if (!stage || stage === round.stage) return round;
    for (const task of tasks.filter(task => task.reviewStage !== stage && task.status === 'queued')) {
      task.status = 'paused'; store.putTask(projectId, task);
    }
    return persistRound(projectId, { ...round, stage });
  }

  async function planReview(projectId, round) {
    const project = requiredProject(projectId), runId = project.runConfig.runId;
    if (!round.scopeTransport) round = await persistRound(projectId,
      prepareReviewTransport(round, store.tasks(projectId, { reviewRoundId: round.id })));
    const current = textSnapshot(projectId).units, beforeRefresh = round;
    const glossary = project.nameGlossary;
    const issueIds = round.menuReview || current.some(unit => unit.review?.selfCommit?.roundId === round.id)
      ? issueUnitIds(openUnitIssues(projectId)) : undefined;
    const options = round.menuReview ? buttonOptions(project) : undefined;
    const buttonBasis = value => sha256([value.sourceLanguage, value.runConfig?.targetLanguage, value.semanticPreparation?.decisions.filter(decision => decision.locked)]);
    const basis = round.menuReview ? buttonBasis(project) : Boolean(project.voiceMemory || project.semanticPreparation?.decisions?.some(decision => decision.locked));
    const check = { id: round.id, version: store.unitVersion(projectId), glossaryHash: glossary?.hash, issues: issueIds?.join(','), basis };
    const previousCheck = roundChecks.get(projectId);
    let tasks = store.tasks(projectId, { reviewRoundId: round.id });
    const refreshed = previousCheck?.id === check.id && previousCheck.version === check.version && previousCheck.glossaryHash === check.glossaryHash
      && previousCheck.issues === check.issues && previousCheck.basis === check.basis
      ? { round, changedIds: [] } : refreshReviewRound(round, current, undefined, glossary,
        { reviewIssueUnitIds: issueIds, buttonOptions: options, project, tasks, openIssueIds: () => issueIds });
    if (refreshed.round !== round) {
      round = preserveLegacySceneHistory(round, refreshed.round, tasks);
      const affected = new Set(refreshed.changedIds);
      for (const task of tasks) {
        if (task.reviewReadIds?.some(id => affected.has(id))) {
          active.get(task.id)?.controller.abort(); store.putTask(projectId, { ...task, status: 'stale' });
        }
      }
      await persistRound(projectId, round);
      tasks = store.tasks(projectId, { reviewRoundId: round.id });
    }
    roundChecks.set(projectId, check);
    const rewind = pruneReviewVoice(projectId, round, tasks);
    if (rewind && rewind !== round.stage) round = await rewindReviewVoice(projectId, round, tasks, rewind);
    for (const stage of ['scene', 'consistency']) {
      if (stage === 'consistency' && round.stage === 'scene' && !tasks.some(task => task.reviewStage === stage)) continue;
      const valid = new Set(currentReviewTasks(round, tasks, stage).map(task => task.id));
      const planned = new Set(reviewScopes(round, stage, tasks).map(scope => scope.id));
      // Indexed evidence can read past a frozen scope. Revalidate a completed page against a fresh
      // overlay before the round is allowed to commit its candidates.
      const changedView = refreshed.changedIds.length ? reviewView(round, tasks, stage).units : undefined;
      for (const task of tasks.filter(task => task.reviewStage === stage && task.status !== 'stale')) {
        if (valid.has(task.id)) {
          if (!planned.has(task.reviewScopeId) && ['queued', 'running'].includes(task.status)) {
            active.get(task.id)?.controller.abort(); store.putTask(projectId, { ...task, status: 'paused' }); task.status = 'paused';
          }
          if (changedView && task.status === 'succeeded' && task.candidateReadBindings) {
            const candidates = new Map(verifiedCandidates(task).map(record => [record.id, record]));
            retainFreshCandidates(task, changedView, candidates);
            if (candidates.size !== task.candidateRecords?.length) {
              const reviewedUnitIds = (task.reviewedUnitIds ?? []).filter(id => candidates.has(id));
              const reviewIssues = (task.reviewIssues ?? []).filter(issue => candidates.has(issue.unitId));
              Object.assign(task, { status: 'paused', candidateRecords: [...candidates.values()], reviewedUnitIds,
                reviewIssues, reviewChangedIds: task.reviewChangedIds?.filter(id => candidates.has(id)),
                finishedAt: undefined, windowAttempts: 0, transportWindowAttempts: 0 });
              store.putTask(projectId, task);
            }
          }
          continue;
        }
        active.get(task.id)?.controller.abort(); store.putTask(projectId, { ...task, status: 'stale' }); task.status = 'stale';
      }
    }
    if (round.stage === 'scene' && ![...active.values()].some(job => job.projectId === projectId))
      check.version = finalizeIndependentReview(store, round, tasks, commitUnit, check.version);
    if (round.stage === 'scene' && reviewStageComplete(round, tasks, 'scene')) {
      round = await persistRound(projectId, { ...round, stage: 'consistency' });
    }
    if (round.stage === 'consistency' && reviewStageComplete(round, tasks, 'consistency')) {
      round = await persistRound(projectId, { ...round, stage: 'resolve' });
    }
    const scopes = round.stage === 'resolve' ? reviewOutcome(round, tasks).unresolved : reviewScopes(round, round.stage, tasks);
    const view = reviewView(round, tasks), byId = new Map(view.units.map(unit => [unit.id, unit]));
    const selected = requiredProject(projectId).runConfig.connections.proofreading;
    const currentPlanning = () => {
      const latest = requiredProject(projectId);
      return !lifecycle.closing && !lifecycle.closed && latest.status === 'running' && !textPausePending(projectId)
        && store.unitVersion(projectId) === check.version && latest.runConfig.runId === runId
        && latest.nameGlossary?.hash === check.glossaryHash
        && (!round.menuReview || buttonBasis(latest) === check.basis && issueUnitIds(openUnitIssues(projectId)).join(',') === check.issues);
    };
    let capacity = Math.max(0, getSettings().concurrency * 2 - tasks.filter(task => ['running', 'queued'].includes(task.status)).length);
    const failedPages = tasks.filter(task => task.textRecovery?.length || task.retryPageUnitIds?.length);
    for (const scope of scopes) {
      if (!capacity) break;
      if (!currentPlanning()) { wake(); return; }
      const version = reviewScopeVersion(round, scope, tasks, round.stage, byId);
      const existing = tasks.findLast(task => task.reviewStage === round.stage && task.reviewScopeId === scope.id && task.reviewScopeVersion === version);
      if (existing && ['queued', 'running', 'succeeded', 'skipped'].includes(existing.status)) continue;
      const id = existing?.id ?? randomUUID();
      const prior = existing ?? tasks.findLast(task => task.reviewStage === round.stage && task.reviewScopeId === scope.id);
      const carried = prior && !existing
        ? carryReviewCandidates(round, scope, prior, current, version, view, verifiedCandidates, retainFreshCandidates, beforeRefresh) : undefined;
      const { textRequestBudget, targetLanguage, windowId } = requiredProject(projectId).runConfig;
      const task = inheritTextRepair(inheritTextRecovery({ readNoProgress: 0, ...carried, ...existing, ...renewedReadingWindow(existing, selected), textRecoveryWindowId: windowId,
        id, projectId, role: 'proofreading', kind: `review-${round.stage}`,
        textBudgetVersion: prior ? prior.textBudgetVersion : round.stage === 'scene' && textRequestBudget?.maxActualSends === undefined ? textRequestBudget?.autoVersion : undefined,
        ...reviewPageTaskFields(scope, prior, id),
        reviewRoundId: round.id, reviewStage: round.stage, reviewScopeId: scope.id, reviewScopeVersion: version,
        fingerprint: sha256([round.id, round.stage, scope.id, version]), promptVersion: PROMPT_VERSION,
        reviewReadIds: scope.readIds, unitIds: scope.unitIds, input: scope.unitIds.map(id => byId.get(id)).filter(Boolean).map(({ id, revision, sourceHash }) => ({ id, revision, sourceHash })),
        status: carried?.reviewedUnitIds.length === scope.unitIds.length ? 'succeeded' : 'queued', connection: clone(selected), targetLanguage,
        attempts: existing?.attempts ?? 0, createdAt: existing?.createdAt ?? now() }, failedPages), prior);
      store.putTask(projectId, task); tasks.push(task); capacity--; if (task.status === 'succeeded') { wake(); continue; }
      dispatchQueued(projectId);
      await new Promise(resolve => setImmediate(resolve));
      if (!currentPlanning()) { wake(); return; }
    }
    if (scopes.length || tasks.some(task => ['running', 'queued'].includes(task.status))) {
      updateProject(projectId, { stage: { scene: '逐场景校对', consistency: '核对译名与疑点', resolve: '核对修改分歧' }[round.stage] }); return;
    }
    if (round.stage !== 'resolve') return;
    const outcome = reviewOutcome(round, tasks), baseline = new Map(round.units.map(unit => [unit.id, unit]));
    const sampled = id => sampledCoverage(outcome.coverage?.[id]);
    const reviewed = outcome.units.filter(unit => !sampled(unit.id) && !isAutomationProtected(unit));
    const proposals = new Map(reviewed.map(unit => [unit.id, unit]));
    const accepted = reconcileCandidates({ units: reviewed, allUnits: round.units, candidates: proposals,
      normalize: normalizeFragmentTranslation,
      validate: (unit, translation) => validateTextTranslation(unit, translation, { submitted: translation !== baseline.get(unit.id)?.translation,
        targetLanguage: requiredProject(projectId).runConfig?.targetLanguage }), requireComplete: true });
    if (accepted.remaining.length) {
      updateProject(projectId, { status: 'paused', stage: '校对修改待确认', lastError: accepted.errors.join('；') || '关联显示字段需保持一致，候选已保存' }); return;
    }
    if (!currentPlanning()) { wake(); return; }
    const nameDecisions = new Map();
    for (const task of currentReviewTasks(round, tasks, 'consistency')) {
      const checked = new Set(task.reviewedUnitIds ?? []);
      for (const record of verifiedCandidates(task)) if (checked.has(record.id) && record.lockedNameReviews?.length) nameDecisions.set(record.id, record);
    }
    const skippedIds = new Set(outcome.skippedIds);
    const issuesById = new Map();
    for (const issue of outcome.issues) {
      const issues = issuesById.get(issue.unitId) ?? [];
      issues.push(issue); issuesById.set(issue.unitId, issues);
    }
    const decisionsById = new Map();
    for (const entry of round.glossary?.entries ?? []) for (const id of entry.unitIds ?? []) {
      const decisions = decisionsById.get(id) ?? [];
      decisions.push(terminologyReviewStamp(entry)); decisionsById.set(id, decisions);
    }
    let finalRewind;
    const committed = store.transaction(projectId, () => {
      finalRewind = pruneReviewVoice(projectId, round, tasks);
      if (finalRewind) return false;
      const entries = outcome.units.map(proposal => [proposal, store.unit(projectId, proposal.id)]);
      if (entries.some(([, unit]) => unit?.review?.selfCommit?.roundId === round.id) && invalidatedIndependentReviews(round,
        store.units(projectId), store.one('projects', projectId), store.tasks(projectId, { reviewRoundId: round.id }),
        () => issueUnitIds(openUnitIssues(projectId))).length) return false;
      if (entries.some(([proposal, unit]) => {
        const original = baseline.get(proposal.id);
         return !isRoundSelfCommit(round, original, unit) && (!unit || unit.revision !== original.revision || unit.sourceHash !== original.sourceHash
           || isAutomationProtected(unit) !== isAutomationProtected(original));
      })) return false;
      const voiceUnits = [];
      for (const [proposal, unit] of entries) {
        if (isAutomationProtected(unit)) continue;
        const coverage = outcome.coverage?.[unit.id];
        if (sampled(unit.id)) {
          commitUnit(projectId, unit, { status: 'translated', reviewCoverage: coverage, review: undefined }, unit.revision);
          continue;
        }
        const skipped = skippedIds.has(unit.id), issues = issuesById.get(unit.id) ?? [];
        const open = issues.some(issue => issue.resolution === 'open');
        const translation = skipped ? unit.translation : proposal.translation, notes = skipped ? unit.notes : proposal.notes ?? unit.notes;
        if (matchesRoundSelfResult(round, baseline.get(unit.id), unit, { translation, notes, issues, skipped })) continue;
        const revision = unit.revision + Number(translation !== unit.translation || notes !== unit.notes);
        const directed = nameDecisions.get(unit.id);
        const stamps = new Map((unit.lockedNameReviews ?? []).map(receipt => [receipt.stamp, receipt]));
        if (!skipped && directed?.translation === translation) for (const { check, outcome, reason } of directed.lockedNameReviews) {
          const receipt = { outcome, reason };
          stamps.set(check.stamp, { stamp: check.stamp, ...receipt });
          const finalStamp = lockedNameReviewStamp({ ...unit, translation }, check);
          stamps.set(finalStamp, { stamp: finalStamp, ...receipt });
        }
        const next = commitUnit(projectId, unit, { translation, notes,
          reviewCoverage: coverage && { ...coverage, revision },
          ...(stamps.size ? { lockedNameReviews: [...stamps.values()] } : {}),
          ...(!skipped && !open ? { terminologyNormalization: undefined, terminologyReview: {
            sourceHash: unit.sourceHash, translation, decisions: decisionsById.get(unit.id) ?? [],
          } } : {}), ...(skipped ? skipRecord(projectId, unit, 'proofreading') : { status: 'proofread' }), review: skipped
            ? unit.review
            : { roundId: round.id, reviewedAt: now(),
            reviewId: `round-${round.id}-${round.revision}`, status: open ? 'needs_evidence' : 'proofread',
            issues, sourceRevision: unit.revision } }, unit.revision);
        if (!skipped && !open) voiceUnits.push(next);
      }
      acceptVoiceCandidates(projectId, voiceUnits, voiceLanguage(requiredProject(projectId)));
      return true;
    });
    if (!committed) {
      if (finalRewind) await rewindReviewVoice(projectId, round, tasks, finalRewind);
      roundChecks.delete(projectId); wake(); return;
    }
    const resolvedIds = reviewed.filter(unit => !skippedIds.has(unit.id)
      && !issuesById.get(unit.id)?.some(issue => issue.resolution === 'open')).map(unit => unit.id);
    resolveIssues(projectId, ['review-evidence', 'text-question'], resolvedIds);
    for (const issue of outcome.issues.filter(issue => issue.resolution === 'open')) addIssue(projectId, 'review-evidence', issue.message, issue.unitId);
    await persistRound(projectId, { ...round, stage: 'committed', committedAt: now() });
    updateProject(projectId, { nameGlossary: scanTerminology(textSnapshot(projectId).units,
      requiredProject(projectId).nameGlossary, requiredProject(projectId).runConfig?.targetLanguage) });
    wake();
  }

  function reviewCandidateVersion(projectId, stage) {
    // Only earlier stages overlay translations. This stage's accepted targets are filtered per page.
    if (stage === 'scene') return 0;
    const writes = reviewWrites.get(projectId), scene = writes?.get('scene') ?? 0;
    return stage === 'consistency' ? scene : Math.max(scene, writes?.get('consistency') ?? 0);
  }

  return {
    persistRound, saveReviewProgress, loadRound, finishTerminology, currentNameChecks, discloseProtectedNames,
    openUnitIssues, planReview, reviewCandidateVersion,
    cachedRound: id => roundCache.get(id),
    lastRoundCheck: id => roundChecks.get(id),
    forgetProject(id) { roundCache.delete(id); roundChecks.delete(id); lockedNameScans.delete(id); },
    clear() { roundCache.clear(); roundChecks.clear(); lockedNameScans.clear(); },
  };
}
