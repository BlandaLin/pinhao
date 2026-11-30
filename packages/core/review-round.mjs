import { randomUUID } from 'node:crypto';
import { sha256, validateTranslation } from '../exchange/index.mjs';
import { buildStoryContext } from '../exchange/story.mjs';
import { containsTerm, relevantGlossary, glossaryHash, scanTerminology, terminologyUpdates, glossaryConflicts, lockedNameMismatches, samplingTerminologyRiskIds, isNameField, terminologyHints } from './glossary.mjs';
import { promptContext, glossaryPromptProjection, glossaryPromptRows, REQUEST_BATCH_LIMITS, countPlannedTextPages } from './provider.mjs';
import { isAutomationProtected } from './review-contract.mjs';
import { createSemanticContext, provenButtonEquivalence, voiceBindingFresh } from './semantic-state.mjs';
import { createReviewQuestionReader, preparedRequestBatch } from './request-batches.mjs';
import { confirmedSourceFact } from '../exchange/source-context.mjs';
import { readVoiceMemory, voiceSourceContext } from './voice-memory.mjs';

export const REVIEW_ROUND_VERSION = 'pinhao-review-round-1';
export const REVIEW_COVERAGE_VERSION = 'pinhao-menu-review-1';
const sampledKinds = new Set(['representative', 'exempt']);
const coverageKinds = new Set(['reviewed', 'representative', 'exempt', 'needs_evidence', 'human']);
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const identity = unit => [unit.id, unit.revision, unit.sourceHash, unit.source, unit.translation, unit.notes ?? '', unit.locked, unit.manualLock,
  unit.kind, promptContext(unit.context), unit.tokens, unit.controls ?? unit.context?.controlBindings];
const identityVersions = new WeakMap();
const identityVersion = unit => { let version = identityVersions.get(unit); if (!version) { version = sha256(identity(unit)); identityVersions.set(unit, version); } return version; };
const changed = (record, unit) => record.translation !== unit.translation || (record.notes ?? '') !== (unit.notes ?? '');
const terminal = task => ['succeeded', 'skipped'].includes(task.status);
const scopeTransport = () => ({ maxUnits: REQUEST_BATCH_LIMITS.maxUnits, pinned: { scene: [], consistency: [] } });

/** The original scene owns the durable layout; only its page tasks can run. */
export function partitionReviewScene(store, task, remaining, accepted, nextPage, concurrency) {
  if (task.reviewStage !== 'scene' || task.reviewPage || concurrency < 2 || remaining.length <= REQUEST_BATCH_LIMITS.maxUnits
      || accepted.size || task.requestCount || task.attempts !== 1 || task.reviewScenePages) return false;
  const pages = [];
  countPlannedTextPages(remaining, accepted, units => {
    const page = nextPage(units);
    pages.push({ unitIds: page.map(unit => unit.id), readIds: preparedRequestBatch(page)?.prompt.material.referenceIds ?? [] });
    return page;
  });
  if (pages.length < 2) return false;
  store.putTask(task.projectId, { ...task, status: 'stale', reviewScenePages: pages });
  return true;
}

function scenePageScopes(scope, layout, byId) {
  if (!layout) return [scope];
  const positions = new Map(layout.reviewScenePages.flatMap(({ unitIds }, index) => unitIds.map(id => [id, index])));
  const groups = new Map(), targets = layout.reviewScenePages.map(() => []);
  for (const id of scope.unitIds) {
    const group = byId.get(id)?.context?.syncGroup;
    if (group) groups.set(group, Math.min(positions.get(id) ?? 0, groups.get(group) ?? Infinity));
  }
  // Keep the original group order unless the source structure adds or relinks a target.
  const owned = new Set(scope.unitIds);
  for (const id of new Set([...positions.keys(), ...scope.unitIds])) if (owned.has(id)) {
    targets[groups.get(byId.get(id)?.context?.syncGroup) ?? positions.get(id) ?? 0].push(id);
  }
  return layout.reviewScenePages.map(({ readIds }, index) => ({ ...scope,
    id: `${scope.id}-page-${index + 1}`, unitIds: targets[index], readIds: [...new Set([...readIds,
      ...scope.readIds.filter(id => groups.get(byId.get(id)?.context?.syncGroup) === index && !owned.has(id))])],
    reviewPage: { sceneId: scope.id, index, readCount: scope.readIds.length, logicalStepId: layout.logicalStepId, auto: Boolean(layout.textBudgetVersion) } }));
}

export function reviewPageTaskFields(scope, prior, id) {
  const page = scope.reviewPage;
  return page ? { reviewPage: page, logicalStepId: page.auto ? prior?.logicalStepId ?? prior?.id ?? id : page.logicalStepId,
    parentLogicalStepId: page.auto ? page.logicalStepId : undefined, textBudgetVersion: undefined }
    : { logicalStepId: prior?.logicalStepId ?? prior?.id ?? id, parentLogicalStepId: prior?.parentLogicalStepId };
}

const recoveryTargetKey = ({ id, revision, sourceHash }) => JSON.stringify([id, revision, sourceHash]);
const recoveryTargets = units => new Map(units.map(unit => [recoveryTargetKey(unit), { id: unit.id, revision: unit.revision, sourceHash: unit.sourceHash }]));
const touchesRecovery = (entry, targets) => entry.targets.some(target => targets.has(recoveryTargetKey(target)));

function mergeTextRecovery(entries, incoming) {
  const targets = recoveryTargets(incoming.targets);
  const attempts = { ...incoming.attempts }, unrelated = new Set(entries);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const entry of unrelated) {
      if (!touchesRecovery(entry, targets)) continue;
      unrelated.delete(entry);
      expanded = true;
      for (const [key, target] of recoveryTargets(entry.targets)) targets.set(key, target);
      for (const [category, count] of Object.entries(entry.attempts)) attempts[category] = Math.max(attempts[category] ?? 0, count);
    }
  }
  return [...unrelated, { targets: [...targets.values()], attempts }];
}

/** Page/task identifiers are scheduling details. Failure allowances follow the frozen inputs. */
export function textRecoveryFailure(task, requestedUnits, category, limit = 3) {
  const targets = recoveryTargets(requestedUnits.length ? requestedUnits : task.input ?? []);
  if (!targets.size) return { task, retry: false, allowed: false };
  const legacy = { format: task.windowAttempts ?? 0, network: task.transportWindowAttempts ?? 0 };
  const prior = task.textRecovery ?? [{ targets: [...targets.values()], attempts: legacy }];
  const textRecovery = mergeTextRecovery(prior, { targets: [...targets.values()], attempts: {} });
  const { attempts } = textRecovery.at(-1);
  const count = attempts[category] ?? 0;
  if (count >= limit) return { task, retry: false, allowed: false };
  attempts[category] = count + 1;
  return { task: { ...task, textRecovery, windowAttempts: attempts.format ?? 0, transportWindowAttempts: attempts.network ?? 0 },
    retry: attempts[category] < limit, allowed: true };
}

export function textRecoveryExhausted(task, requestedUnits, limit = 3) {
  const targets = recoveryTargets(requestedUnits);
  for (const entry of task.textRecovery ?? []) if (touchesRecovery(entry, targets)) {
    const exhausted = Object.keys(entry.attempts).find(category => !category.startsWith('compatibility:') && entry.attempts[category] >= limit);
    if (exhausted) return exhausted;
  }
}

/** Renew after novel durable acceptance, or for a newly authorized manual window. */
export function clearTextRecovery(task, acceptedIds) {
  const accepted = acceptedIds && new Set(acceptedIds);
  if (accepted && !accepted.size) return task;
  const textRecovery = accepted ? (task.textRecovery ?? []).filter(entry => !entry.targets.some(({ id }) => accepted.has(id))) : [];
  const changed = !accepted || textRecovery.length !== task.textRecovery?.length;
  const retryPageUnitIds = accepted ? task.retryPageUnitIds?.filter(id => !accepted.has(id)) : task.retryPageUnitIds;
  const readNoProgress = !accepted && task.textStop?.code === 'TEXT_READING_STOP' ? task.readNoProgress : 0;
  return { ...task, textRecovery, retryPageUnitIds: retryPageUnitIds?.length ? retryPageUnitIds : undefined,
    ...((changed || !textRecovery.length) ? { windowAttempts: 0, transportWindowAttempts: 0, readNoProgress } : {}) };
}

export function inheritTextRecovery(task, peers) {
  const targets = recoveryTargets(task.input ?? []);
  let textRecovery = task.textRecovery ?? [], retryPageUnitIds = task.retryPageUnitIds, retryMaxUnits = task.retryMaxUnits;
  for (const peer of peers) {
    if (peer.id === task.id || peer.projectId !== task.projectId || peer.role !== task.role || peer.targetLanguage !== task.targetLanguage
      || peer.reviewRoundId !== task.reviewRoundId || peer.reviewStage !== task.reviewStage || peer.textRecoveryWindowId !== task.textRecoveryWindowId) continue;
    for (const entry of peer.textRecovery ?? []) if (touchesRecovery(entry, targets)) textRecovery = mergeTextRecovery(textRecovery, entry);
    if (peer.retryPageUnitIds?.length) {
      const ids = new Set((peer.input ?? []).filter(target => targets.has(recoveryTargetKey(target))).map(target => target.id));
      const page = peer.retryPageUnitIds.filter(id => ids.has(id));
      if (page?.length && (!retryPageUnitIds || page.length < retryPageUnitIds.length)) {
        retryPageUnitIds = page;
        retryMaxUnits = peer.retryMaxUnits;
      }
    }
  }
  return textRecovery.length || retryPageUnitIds ? { ...task, textRecovery, retryMaxUnits, retryPageUnitIds } : task;
}

function reviewPageWrites(project, units) {
  const { roleMaps, cards } = readVoiceMemory(project);
  const voiceEvidence = new Set(cards.filter(card => ['candidate', 'confirmed', 'locked'].includes(card.state)).flatMap(card => card.evidence.map(item => item.unitId)));
  return units.some(unit => voiceEvidence.has(unit.id) || isNameField(unit) || unit.kind === 'database_name' || unit.termChoices?.length
    || confirmedSourceFact(voiceSourceContext(unit, roleMaps), 'speaker'))
    || samplingTerminologyRiskIds(units, project.nameGlossary).size > 0;
}

/** A write page is a fence for its scene. Independent siblings buffer their commits in page order. */
export function createReviewPageLanes() {
  const active = new Map();
  const earlier = (left, right) => left.projectId === right.projectId && left.reviewRoundId === right.reviewRoundId
    && left.reviewPage?.sceneId === right.reviewPage.sceneId && left.reviewPage.index < right.reviewPage.index;
  return {
    start(task, queued, project, unitById) {
      if (!task.reviewPage) return true;
      if (queued.some(peer => earlier(peer, task) && !active.has(peer.id))) return false;
      const peers = [...active.values()].filter(peer => peer.task.projectId === task.projectId && peer.task.reviewRoundId === task.reviewRoundId);
      const siblings = peers.filter(peer => peer.task.reviewPage.sceneId === task.reviewPage.sceneId);
      const serial = reviewPageWrites(project, task.unitIds.map(unitById).filter(Boolean));
      const targets = new Set(task.unitIds);
      if (siblings.length >= 2 || siblings.some(peer => peer.task.reviewPage.index === task.reviewPage.index)
          || peers.some(peer => peer.serial || peer.task.unitIds.some(id => targets.has(id))) || serial && peers.length) return false;
      const { promise, resolve } = Promise.withResolvers();
      active.set(task.id, { task, serial, promise, resolve });
      return true;
    },
    release(task) { active.get(task.id)?.resolve(); active.delete(task.id); },
    wait(task) {
      return Promise.all([...active.values()].filter(peer => earlier(peer.task, task)).map(peer => peer.promise));
    },
  };
}

const decisionVersions = entries => entries.map(({ id, revision, evidenceHash, lockRevision }) => [id, revision, evidenceHash, lockRevision]);

/** The current scene may have advanced to a new snapshot while an unaffected page was running. */
export function reviewPageFreshness(round, scope, byId, store) {
  if (!scope.reviewPage) return;
  const { projectId } = round;
  const expected = reviewScopeVersion(round, scope, [], 'scene', byId);
  const targetUnits = scope.unitIds.map(id => byId.get(id));
  const targetGroups = new Set(targetUnits.map(unit => unit.context?.syncGroup).filter(Boolean));
  const groupMembers = new Map();
  for (const id of [...scope.unitIds, ...scope.readIds, ...scope.protectedTargetIds ?? []]) {
    const group = byId.get(id)?.context?.syncGroup;
    if (targetGroups.has(group)) {
      const members = groupMembers.get(group) ?? new Set(); members.add(id); groupMembers.set(group, members);
    }
  }
  const ids = new Set([...scope.unitIds, ...scope.readIds]);
  const questions = () => createReviewQuestionReader(() => store.all('issues', projectId));
  const originalQuestions = sha256(questions()(targetUnits));
  return () => {
    const project = store.one('projects', projectId);
    const live = new Map([...ids].flatMap(id => {
      const before = byId.get(id), unit = store.unit(projectId, id);
      return unit ? [[id, isRoundSelfCommit(round, before, unit) ? before : unit]] : [];
    }));
    if (project?.textRound?.id !== round.id || project.textRound.phase !== 'scene'
        || scope.unitIds.some(id => isAutomationProtected(live.get(id)))
        || [...groupMembers].some(([group, members]) => store.unitsInSyncGroup(projectId, group).some(unit => !members.has(unit.id)))
        || reviewScopeVersion({ ...round, glossary: project.nameGlossary }, scope, [], 'scene', live) !== expected
        || sha256(questions()(scope.unitIds.map(id => live.get(id)))) !== originalQuestions) {
      throw Object.assign(new Error('校对页目标或所用依据已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
    }
  };
}

export function assertReviewPageCommit(task, assertTargetsFresh, units, receipts) {
  if (!task.reviewRoundId) return;
  // Unsharded requests can still admit the unaffected targets after per-unit voice checks.
  if (task.reviewPage) assertTargetsFresh();
  if (receipts.length && !receipts.every(createSemanticContext(units()).receiptFresh)) {
    throw Object.assign(new Error('校对页补查依据已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
  }
}

function earlierSceneReading(task, units, tasks) {
  if (!task.reviewPage || task.evidenceReplies?.length || task.pendingEvidencePage) return;
  const context = createSemanticContext(units);
  return tasks().filter(peer => peer.status === 'succeeded' && peer.reviewPage?.sceneId === task.reviewPage.sceneId && peer.reviewPage.index < task.reviewPage.index
      && typeof peer.readingNotes === 'string' && peer.readingNotes.trim()
      && !peer.candidateRecords?.some(({ translation }) => translation && peer.readingNotes.includes(translation))
      && peer.evidenceReplies?.length && peer.evidenceReplies.every(({ query }) => query.term || query.story && !query.story.mode)
      && peer.evidenceReadReceipts?.length && peer.evidenceReadReceipts.every(context.receiptFresh))
    .sort((a, b) => b.evidenceReplies.length - a.evidenceReplies.length)[0];
}

/** A sibling can reuse verified, frozen reading receipts without reopening a completed cursor. */
export function inheritSceneReading(task, units, tasks) {
  const prior = earlierSceneReading(task, units, () => tasks);
  if (!prior) return task;
  const { readingCheckpoint, readingNotes, readMaterialHashes, evidenceReplies, evidenceReadReceipts } = prior;
  return { ...task, readingCheckpoint: readingCheckpoint && { scopes: readingCheckpoint.scopes }, readingNotes, readMaterialHashes, evidenceReplies, evidenceReadReceipts };
}

export function reuseSceneReading(task, store, units, page) {
  if (!page.answers.length) return page;
  const prior = earlierSceneReading(task, units, () => store.tasks(task.projectId, { reviewRoundId: task.reviewRoundId, statuses: ['succeeded'] }));
  if (!prior) return page;
  const queryKey = ({ offset, limit, ...query }) => sha256(query);
  const complete = new Set(prior.evidenceReplies.filter(answer => answer.nextOffset === null)
    .map(answer => sha256([queryKey(answer.query), answer.dependencyVersion])));
  if (!page.answers.every(answer => !answer.deferred && complete.has(sha256([queryKey(answer.query), answer.dependencyVersion])))) return page;
  const reused = new Set(page.answers.map(answer => queryKey(answer.query)));
  return { ...page, answers: page.answers.map(answer => ({ ...answer, nextOffset: null })), readingNotes: prior.readingNotes,
    nextQueries: page.nextQueries.filter(query => !reused.has(queryKey(query))),
    receipts: [...new Map([...prior.evidenceReadReceipts, ...page.receipts].map(receipt => [sha256(receipt), receipt])).values()],
    checkpoint: { ...page.checkpoint, scopes: { ...page.checkpoint.scopes, ...prior.readingCheckpoint?.scopes } },
    readMaterialHashes: [...new Set([...page.readMaterialHashes, ...prior.readMaterialHashes ?? []])] };
}

const riskFields = new Set([
  'risk', 'riskflags', 'riskmarkers', 'risklevel', 'reviewrisk', 'needsreview', 'uncertain', 'ambiguous', 'ambiguity', 'doubt',
  'speaker', 'speakerid', 'actorid', 'character', 'characters', 'characterid', 'person', 'personid', 'personname',
  'entity', 'entitytype', 'namementions', 'plot', 'plotchoice', 'story', 'storychoice', 'storybranch', 'dialogue', 'dialogtext',
  'direction', 'directionambiguity', 'item', 'itemid', 'itemambiguity', 'branch', 'branchpath', 'branchcondition',
  'choice', 'choices', 'condition', 'conditions', 'format', 'formatparameters', 'parameters', 'humannote', 'manualnote',
]);
const hasRisk = value => Object.entries(value ?? {}).some(([key, marker]) => riskFields.has(key.replace(/[_-]/g, '').toLowerCase())
  && Boolean(marker) && (!Array.isArray(marker) || marker.length > 0));
const unsafeCaption = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}{}%$\\<>\[\]]/u;
const cancelCaption = /^(?:cancel|annuler|abbrechen|cancelar|annulla|キャンセル|取り消し|取消|取消し|취소)[.!。！]?$/iu;
function safeMenuCaption(unit) {
  const c = unit.context ?? {}, p = unit.nativeButtonProof;
  if (!p || isAutomationProtected(unit) || unit.buttonEquivalence?.detached || ['human', 'external'].includes(unit.notesOrigin)
    || Boolean(unit.notes?.trim()) && !unit.notesOrigin
    || unit.review?.issues?.length || unit.review?.status === 'needs_evidence' || unit.tokens?.length || unit.controls && Object.keys(unit.controls).length
    || c.controlBindings && Object.keys(c.controlBindings).length || c.siteKind || p.template
    || hasRisk(unit) || hasRisk(c) || hasRisk(p.constraints)) return false;
  for (const value of [unit.source, unit.translation]) if (typeof value !== 'string' || !value.trim() || unsafeCaption.test(value)
    || [...graphemes.segment(value)].length > 16) return false;
  // The current native proof establishes a cancel action. A custom label needs its own proven caption sense.
  return (cancelCaption.test(unit.source.normalize('NFKC').trim()) || p.constraints?.captionSense === p.action)
    && cancelCaption.test(unit.translation.normalize('NFKC').trim());
}

function menuInput(unit) {
  return sha256([unit.id, unit.sourceHash, unit.revision, unit.translation, unit.notes, unit.notesOrigin, unit.context,
    unit.nativeButtonProof, unit.buttonEquivalence?.detached, unit.review, safeMenuCaption(unit)]);
}

const lockedNameEvidence = unit => [unit.lockedNameReviews, unit.translationLanguage, unit.sourceLanguage, unit.context?.sourceLanguage,
  unit.context?.nameMentions, unit.context?.translationNameMentions];
function nameEvidenceChanged(unit, latest) {
  const before = lockedNameEvidence(unit), after = lockedNameEvidence(latest);
  return before.some((value, index) => value !== after[index]) && sha256(before) !== sha256(after);
}

function menuButtonBasis({ sourceLanguage, targetLanguage, preparation } = {}) {
  const decisions = preparation?.decisions?.filter(decision => decision.locked) ?? [];
  return { sourceLanguage, targetLanguage, ...(decisions.length ? { preparation: { decisions } } : {}) };
}

function validMenuTranslation(unit, translation, { glossary, targetLanguage }) {
  if (glossaryConflicts(unit, translation, glossary).length) return false;
  try { validateTranslation(unit, translation, { submitted: true, targetLanguage }); return true; }
  catch { return false; }
}

function planMenuReview(units, targets, { projectId, glossary, buttonOptions, reviewIssueUnitIds, percent, lockedNameChecks }) {
  const grouped = new Map(), strata = new Map();
  const blocked = new Set([...reviewIssueUnitIds, ...lockedNameChecks.map(check => check.unitId), ...samplingTerminologyRiskIds(units, glossary)]);
  const options = { projectId, glossary, ...buttonOptions };
  for (const unit of units) {
    if (!targets.has(unit.id) || unit.status !== 'translated' || isAutomationProtected(unit)) continue;
    const proof = provenButtonEquivalence(unit, options);
    if (!proof) continue;
    const peers = grouped.get(proof.groupKey) ?? [];
    peers.push({ unit, proof }); grouped.set(proof.groupKey, peers);
  }
  for (const [groupKey, peers] of grouped) {
    // A link, shared physical file or disagreeing translation weakens the group's common proof.
    if (new Set(peers.map(({ proof }) => proof.locator.file)).size !== peers.length
      || new Set(peers.map(({ unit }) => unit.translation)).size !== 1) continue;
    const eligible = peers.filter(({ unit }) => !blocked.has(unit.id) && safeMenuCaption(unit) && validMenuTranslation(unit, unit.translation, options));
    if (!eligible.length) continue;
    const native = eligible[0].unit.nativeButtonProof;
    const register = native.constraints?.register ?? eligible[0].unit.context?.register ?? native.semanticScope;
    const stratum = JSON.stringify([native.action, register]);
    if (eligible.some(({ unit }) => (unit.nativeButtonProof.constraints?.register ?? unit.context?.register ?? unit.nativeButtonProof.semanticScope) !== register)) continue;
    const representative = eligible.find(({ unit }) => unit.buttonEquivalence?.sourceResult?.unitId === unit.id) ?? eligible[0];
    const members = eligible.map(({ unit }) => ({ id: unit.id, input: menuInput(unit) }));
    const group = { groupKey, stratum, representativeId: representative.unit.id, members,
      order: sha256([projectId, REVIEW_COVERAGE_VERSION, groupKey]), selected: false };
    const groups = strata.get(stratum) ?? [];
    groups.push(group); strata.set(stratum, groups);
  }
  const groups = [...strata.values()].flatMap(groups => {
    groups.sort((a, b) => a.order.localeCompare(b.order) || a.groupKey.localeCompare(b.groupKey));
    groups.slice(0, Math.ceil(groups.length * percent / 100)).forEach(group => { group.selected = true; });
    return groups;
  });
  return { percent, policyVersion: REVIEW_COVERAGE_VERSION, groups, buttonBasis: menuButtonBasis(options) };
}

export function currentReviewCoverage(unit) {
  const stamp = unit?.reviewCoverage;
  if (!stamp || !coverageKinds.has(stamp.kind) || typeof stamp.roundId !== 'string'
    || stamp.sourceHash !== unit.sourceHash || stamp.revision !== unit.revision) return;
  if (sampledKinds.has(stamp.kind) && (stamp.policyVersion !== REVIEW_COVERAGE_VERSION || unit.status !== 'translated')) return;
  return stamp;
}

export function isReviewCovered(unit, mode, buttonOptions) {
  if (isAutomationProtected(unit)) return true;
  if (mode === 'proofreading' || mode === 'review-issues') return false;
  if (unit.status === 'proofread') return true;
  const stamp = currentReviewCoverage(unit);
  return Boolean(sampledKinds.has(stamp?.kind) && safeMenuCaption(unit)
    && (!buttonOptions || provenButtonEquivalence(unit, buttonOptions)?.groupKey === stamp.groupKey));
}

export function reviewCoverageFor(round, unit, kind, { groupKey = null, representativeId = null, reason } = {}) {
  return { kind, roundId: round.id, policyVersion: REVIEW_COVERAGE_VERSION, groupKey, representativeId,
    sourceHash: unit.sourceHash, revision: unit.revision, reason: reason ?? kind };
}

export function createReviewRound({ projectId, units, targetIds, story, glossary, id = randomUUID(), mode,
  lowRiskMenuReviewPercent = 0, buttonOptions, reviewIssueUnitIds = [] }) {
  const targets = new Set(targetIds);
  const percent = !['proofreading', 'review-issues'].includes(mode) && Number.isInteger(lowRiskMenuReviewPercent)
    && lowRiskMenuReviewPercent >= 1 && lowRiskMenuReviewPercent <= 100 ? lowRiskMenuReviewPercent : 0;
  const sourceLanguage = buttonOptions?.sourceLanguage, targetLanguage = glossary?.targetLanguage ?? buttonOptions?.targetLanguage;
  const lockedNameChecks = lockedNameMismatches(units, glossary, targetLanguage, { sourceLanguage });
  const menuReview = percent ? planMenuReview(units, targets, { projectId, glossary, buttonOptions, reviewIssueUnitIds, percent, lockedNameChecks }) : undefined;
  return { format: REVIEW_ROUND_VERSION, id, projectId, revision: 0, createdAt: new Date().toISOString(),
    targetIds: units.filter(unit => targets.has(unit.id) && !isAutomationProtected(unit)).map(unit => unit.id),
    units: structuredClone(units), story: structuredClone(story), glossary: structuredClone(glossary), stage: 'scene', scopeTransport: scopeTransport(),
    ...(targetLanguage ? { targetLanguage } : {}), ...(sourceLanguage ? { sourceLanguage } : {}),
    ...(menuReview ? { menuReview, reviewIssueUnitIds: [...reviewIssueUnitIds] } : {}) };
}

/** Keep paid or partially completed scopes intact when enabling batching on an unfinished round. */
export function prepareReviewTransport(round, tasks = []) {
  if (round.scopeTransport) return round;
  const transport = scopeTransport();
  for (const stage of ['scene', 'consistency']) transport.pinned[stage] = [...new Set(currentReviewTasks(round, tasks, stage)
    .filter(task => terminal(task) || task.candidateRecords?.length || task.reviewCandidate?.records?.length
      || task.evidenceReplies?.length || task.storyReadingReceipts?.length || task.readingNotes
      || task.requestHistory?.some(request => request.transportRequests > 0 || request.artifact?.sentAt))
    .map(task => task.reviewScopeId))];
  return { ...round, revision: (round.revision ?? 0) + 1, scopeTransport: transport };
}

/** Manual changes replace only their frozen records; scope hashes invalidate the dependent tasks. */
export function refreshReviewRound(round, currentUnits, story = round.story, glossary = round.glossary, {
  reviewIssueUnitIds = round.reviewIssueUnitIds, buttonOptions,
} = {}) {
  const current = new Map(currentUnits.map(unit => [unit.id, unit]));
  const changedIds = round.units.filter(unit => {
    const latest = current.get(unit.id);
    return latest && !isRoundSelfCommit(round, unit, latest) && (identityVersion(unit) !== identityVersion(latest) || isAutomationProtected(unit) !== isAutomationProtected(latest)
      || round.menuReview && (unit.nativeButtonProof || latest.nativeButtonProof) && menuInput(unit) !== menuInput(latest)
      || nameEvidenceChanged(unit, latest));
  }).map(unit => unit.id);
  const ids = new Set(changedIds);
  const units = round.units.map(unit => ids.has(unit.id) ? structuredClone(current.get(unit.id)) : unit);
  let glossaryChanged = false;
  if (glossary !== round.glossary && (!glossary?.hash || glossary.hash !== round.glossary?.hash)) {
    const stamp = entry => sha256({ wire: glossaryPromptRows([entry])[0], id: entry.id,
      revision: entry.revision, evidenceHash: entry.evidenceHash, unitIds: entry.unitIds, lockSource: entry.lockSource,
      lockRevision: entry.lockRevision, approvedAliases: entry.approvedAliases });
    const previous = new Map((round.glossary?.entries ?? []).map(entry => [entry.id, entry]));
    const entries = (glossary?.entries ?? []).map(entry => {
      const frozen = previous.get(entry.id);
      return frozen && stamp(frozen) === stamp(entry) ? frozen : entry;
    });
    glossary = { ...glossary, entries, hash: glossaryHash(entries) };
    const usedIds = new Set([...round.menuReview?.groups.flatMap(group => group.members.map(member => member.id)) ?? [],
      ...[...reviewScopes(round, 'scene'), ...reviewScopes(round, 'consistency')].flatMap(scope => [...scope.unitIds, ...scope.readIds])]);
    const material = units.filter(unit => usedIds.has(unit.id));
    const projection = value => {
      const relevant = relevantGlossary(value, material);
      return { wireBasis: glossaryPromptProjection(relevant), decisions: decisionVersions(relevant), hints: terminologyHints(value, material),
        nameChecks: lockedNameMismatches(units, value, round.targetLanguage, round).map(check => check.stamp),
        menuRisks: round.menuReview ? [...samplingTerminologyRiskIds(material, value)] : undefined,
        associations: (value?.entries ?? []).filter(entry => entry.unitIds?.some(id => usedIds.has(id))).map(({ id, unitIds }) => ({ id, unitIds })) };
    };
    glossaryChanged = sha256(projection(round.glossary)) !== sha256(projection(glossary));
  }
  const issueChanged = Boolean(round.menuReview) && sha256([...reviewIssueUnitIds ?? []].sort()) !== sha256([...round.reviewIssueUnitIds ?? []].sort());
  const buttonBasis = round.menuReview && buttonOptions && menuButtonBasis(buttonOptions);
  const basisChanged = buttonBasis && sha256(buttonBasis) !== sha256(round.menuReview.buttonBasis);
  if (!changedIds.length && !glossaryChanged && !issueChanged && !basisChanged) return { round, changedIds, glossaryChanged };
  const nextStory = story === round.story ? buildStoryContext(units, { sourceRevision: round.story?.sourceRevision, previous: round.story }) : story;
  return { changedIds, glossaryChanged, round: { ...round, revision: round.revision + 1, stage: 'scene',
    units, story: structuredClone(nextStory), glossary: structuredClone(glossary),
    ...(issueChanged ? { reviewIssueUnitIds: [...reviewIssueUnitIds ?? []] } : {}),
    ...(basisChanged ? { menuReview: { ...round.menuReview, buttonBasis: structuredClone(buttonBasis) } } : {}) } };
}

function sceneScopes(round, layouts) {
  const targets = new Set(round.targetIds), assigned = new Set(), scopes = [];
  for (const group of round.menuReview?.groups ?? []) for (const { id } of group.members) {
    if (!group.selected || id !== group.representativeId) targets.delete(id);
  }
  for (const scene of round.story?.scenes ?? []) {
    const reads = scene.scope?.unitIds ?? scene.unitIds ?? (scene.blockIds ?? []).flatMap(id => round.story.blocks.find(block => block.id === id)?.unitIds ?? []);
    const ids = (scene.scope?.targetUnitIds ?? reads).filter(id => targets.has(id) && !assigned.has(id));
    if (!ids.length) continue;
    ids.forEach(id => assigned.add(id));
    scopes.push({ id: scene.id, kind: 'scene', title: scene.title, unitIds: ids, readIds: [...reads] });
  }
  const remaining = new Map();
  for (const unit of round.units) if (targets.has(unit.id) && !assigned.has(unit.id)) {
    const c = unit.context ?? {}, key = JSON.stringify([c.file ?? c.map ?? '', c.event ?? '', c.page ?? '', c.scene ?? '']);
    const entry = remaining.get(key) ?? { id: `position-${sha256(key).slice(0, 20)}`, kind: 'position-block', unitIds: [], readIds: [] };
    entry.unitIds.push(unit.id); entry.readIds.push(unit.id); remaining.set(key, entry);
  }
  scopes.push(...remaining.values());
  const sync = new Map();
  for (const unit of round.units) if (unit.context?.syncGroup) {
    const ids = sync.get(unit.context.syncGroup) ?? []; ids.push(unit.id); sync.set(unit.context.syncGroup, ids);
  }
  const ownerById = new Map(scopes.flatMap(scope => scope.unitIds.map(id => [id, scope]))), activeScopes = new Set(scopes), pinned = new Set();
  const mergeOwners = (ids, layoutId) => {
    const owners = [...new Set(ids.map(id => ownerById.get(id)).filter(Boolean))];
    if (!owners.length) return;
    const merged = owners.find(scope => pinned.has(scope.id)) ?? owners[0];
    if (layoutId && !pinned.has(merged.id)) { merged.id = layoutId; pinned.add(layoutId); }
    merged.unitIds = [...new Set(owners.flatMap(scope => scope.unitIds))];
    merged.readIds = [...new Set([...owners.flatMap(scope => scope.readIds), ...ids])];
    for (const id of merged.unitIds) ownerById.set(id, merged);
    for (const owner of owners) if (owner !== merged) activeScopes.delete(owner);
  };
  // A refreshed native scope or a new cross-scene link still inherits its existing page owner.
  for (const [id, layout] of layouts ?? []) {
    mergeOwners([...(scopes.find(scope => scope.id === id)?.unitIds ?? []), ...layout.reviewScenePages.flatMap(page => page.unitIds)], id);
  }
  for (const ids of sync.values()) mergeOwners(ids);
  return [...activeScopes];
}

function transportScopes(round, scopes, stage) {
  if (!round.scopeTransport) return scopes;
  const { maxUnits, pinned } = round.scopeTransport, retained = new Set(pinned[stage]);
  const batches = [], members = [];
  let size = 0;
  const flush = () => {
    if (members.length === 1) batches.push(members[0]);
    else if (members.length) batches.push({ id: `${stage === 'scene' ? 'review' : 'targeted'}-batch-${sha256(members.map(scope => scope.id)).slice(0, 20)}`,
      kind: stage === 'scene' ? 'scene-batch' : 'scene-consistency', title: `${members.length} 个独立片段（分别校对）`,
      ...(stage === 'consistency' ? { reason: members.map(scope => scope.reason).filter(Boolean).join('；') } : {}),
      ...(members.some(scope => scope.lockedNameChecks?.length) ? { lockedNameChecks: members.flatMap(scope => scope.lockedNameChecks ?? []) } : {}),
      ...(members.some(scope => scope.protectedTargetIds?.length) ? { protectedTargetIds: [...new Set(members.flatMap(scope => scope.protectedTargetIds ?? []))] } : {}),
      unitIds: [...new Set(members.flatMap(scope => scope.unitIds))], readIds: [...new Set(members.flatMap(scope => scope.readIds))] });
    members.length = 0; size = 0;
  };
  for (const scope of scopes) {
    if (retained.has(scope.id) || scope.reviewPage || scope.unitIds.length > maxUnits) { flush(); batches.push(scope); continue; }
    if (size + scope.unitIds.length > maxUnits) flush();
    members.push(scope); size += scope.unitIds.length;
  }
  flush();
  return batches;
}

function menuReviewReceipts(tasks) {
  const reviewed = new Map();
  for (const task of tasks.filter(terminal)) {
    const saved = new Set((task.reviewedUnitIds ?? []).filter(id => task.unitIds.includes(id)));
    for (const record of task.candidateRecords ?? []) if (saved.has(record.id)) {
      reviewed.set(record.id, { record, issues: (task.reviewCandidate?.issues ?? []).filter(issue => issue.unitId === record.id) });
    }
  }
  return reviewed;
}

function menuCoverage(round, units, tasks, glossary, termRiskIds) {
  if (!round.menuReview?.groups.length) return { coverage: {}, fallback: [] };
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const reviewed = menuReviewReceipts(tasks);
  const options = { projectId: round.projectId, glossary, ...round.menuReview.buttonBasis };
  const blocked = new Set([...(round.reviewIssueUnitIds ?? []), ...termRiskIds]);
  const coverage = {}, fallback = [];
  for (const group of round.menuReview.groups) {
    const { groupKey, representativeId, members, selected } = group;
    const representative = byId.get(representativeId), reviewedRep = reviewed.get(representativeId);
    const sound = (member, unit, translation) => round.menuReview.policyVersion === REVIEW_COVERAGE_VERSION
      && unit && !blocked.has(member.id) && safeMenuCaption(unit) && member.input === menuInput(unit)
      && provenButtonEquivalence(unit, options)?.groupKey === groupKey && validMenuTranslation(unit, translation, options);
    const clean = !selected || (representative && reviewedRep && !reviewedRep.issues.length
      && reviewedRep.record.translation === representative.translation && (reviewedRep.record.notes ?? '') === (representative.notes ?? '')
      && sound(members.find(member => member.id === representativeId), representative, reviewedRep.record.translation));
    for (const member of members) {
      if (selected && member.id === representativeId) continue;
      const unit = byId.get(member.id);
      if (!unit || isAutomationProtected(unit)) continue;
      if (!clean || !sound(member, unit, selected ? reviewedRep.record.translation : unit.translation)) { fallback.push(member.id); continue; }
      coverage[unit.id] = reviewCoverageFor(round, unit, selected ? 'representative' : 'exempt', { groupKey, representativeId,
        reason: selected ? '已逐项复核同组代表的洁净结果' : '本轮低风险菜单抽样未选中此组' });
    }
  }
  return { coverage, fallback };
}

export function reviewScopes(round, stage = round.stage, tasks = []) {
  if (stage === 'scene') {
    const protectedIds = new Set(round.units.filter(isAutomationProtected).map(unit => unit.id));
    const layouts = new Map(tasks.filter(task => task.reviewRoundId === round.id && task.reviewScenePages).map(task => [task.reviewScopeId, task]));
    const byId = layouts.size && new Map(round.units.map(unit => [unit.id, unit]));
    const scopes = sceneScopes(round, layouts);
    return transportScopes(round, scopes.flatMap(scope => scenePageScopes(scope, layouts.get(scope.id), byId)), stage).map(scope => {
      const protectedTargetIds = scope.unitIds.filter(id => protectedIds.has(id));
      return protectedTargetIds.length ? { ...scope, protectedTargetIds, unitIds: scope.unitIds.filter(id => !protectedIds.has(id)) } : scope;
    }).filter(scope => scope.unitIds.length);
  }
  const targets = new Set(round.targetIds), view = reviewView(round, tasks, 'consistency');
  const byId = new Map(view.units.map(unit => [unit.id, unit])), scopes = [], syncMembers = new Map();
  const glossary = scanTerminology(view.units, round.glossary ?? { entries: [] }, round.targetLanguage ?? round.glossary?.targetLanguage);
  const paid = new Set(paidConsistencyTasks(round, tasks).flatMap(task => savedReviewIds(task, new Set(task.unitIds))
    .filter(id => !(task.reviewCandidate?.issues ?? []).some(issue => issue.unitId === id && issue.resolution === 'open'))));
  const add = (id, kind, unitIds, readIds, reason, extra) => scopes.push({ id: `targeted-${id}`, kind, unitIds, readIds, reason, ...extra });
  const lockedNameChecks = lockedNameMismatches(view.units, glossary, round.targetLanguage, round);
  const scenes = currentReviewTasks(round, tasks, 'scene');
  const sceneReads = new Map((round.story?.scenes ?? []).flatMap(scene => {
    const ids = scene.scope?.unitIds ?? scene.unitIds ?? [];
    return ids.map(id => [id, ids]);
  }));
  for (const check of lockedNameChecks) add(`locked-name-${sha256([check.unitId, check.termId]).slice(0, 20)}`, 'locked-name',
    [check.unitId], sceneReads.get(check.unitId) ?? [check.unitId], '核对该句的锁定人名', { lockedNameChecks: [check] });
  if (round.menuReview) {
    const risks = samplingTerminologyRiskIds(view.units, glossary);
    for (const check of lockedNameChecks) risks.add(check.unitId);
    const { fallback } = menuCoverage(round, view.units, scenes, glossary, risks);
    for (const id of fallback) add(`menu-fallback-${sha256(id).slice(0, 20)}`, 'menu-position', [id], [id], '抽审证据已变化，逐处校对');
  }
  for (const entry of glossary.entries) if (entry.needsReview) {
    const ids = (entry.unitIds ?? []).filter(id => !entry.recommended || !entry.identityProven
      || glossaryConflicts(byId.get(id), byId.get(id)?.translation, glossary).some(value => value.id === entry.id));
    add(`term-${entry.id}`, 'terminology', ids, entry.unitIds, `核对仍有分歧的译名：${entry.source}`);
  }
  for (const task of scenes) {
    const checked = new Set(savedReviewIds(task, new Set(task.unitIds)));
    for (const issue of task.reviewCandidate?.issues ?? []) if (issue.resolution === 'open' && checked.has(issue.unitId))
      add(`issue-${sha256([issue.unitId, issue.message]).slice(0, 20)}`, 'review-issue', [issue.unitId], [issue.unitId], issue.message);
  }
  for (const id of Object.keys(view.alternatives)) add(`conflict-${sha256(id).slice(0, 20)}`, 'candidate-conflict', [id], [id], '核对已有修改分歧');
  for (const unit of round.units) if (unit.context?.syncGroup) {
    const ids = syncMembers.get(unit.context.syncGroup) ?? []; ids.push(unit.id); syncMembers.set(unit.context.syncGroup, ids);
  }
  for (const [group, ids] of syncMembers) if (new Set(ids.map(id => byId.get(id)?.translation)).size > 1)
    add(`sync-${sha256(group).slice(0, 20)}`, 'linked-display', ids, ids, '关联显示位置的译文不一致');
  const merged = [];
  const writable = id => targets.has(id) && byId.has(id) && !isAutomationProtected(byId.get(id));
  for (const scope of scopes) {
    scope.unitIds = scope.unitIds.filter(id => writable(id) && (!paid.has(id) || scope.lockedNameChecks?.some(check => check.unitId === id)));
    if (!scope.unitIds.length) continue;
    const groups = new Set(scope.unitIds.map(id => byId.get(id)?.context?.syncGroup).filter(Boolean));
    const linked = [...groups].flatMap(group => syncMembers.get(group) ?? []);
    if (scope.kind !== 'locked-name') {
      scope.unitIds = [...new Set([...scope.unitIds, ...linked.filter(writable)])];
      const protectedTargetIds = linked.filter(id => targets.has(id) && !writable(id));
      if (protectedTargetIds.length) scope.protectedTargetIds = protectedTargetIds;
    }
    scope.readIds = [...new Set([...scope.readIds, ...scope.unitIds, ...linked])];
    const related = merged.filter(value => value.unitIds.some(id => scope.unitIds.includes(id)));
    if (related.length) {
      scope.id = `targeted-joined-${sha256([...related.map(value => value.id), scope.id].sort()).slice(0, 20)}`;
      scope.unitIds = [...new Set([...related.flatMap(value => value.unitIds), ...scope.unitIds])];
      scope.readIds = [...new Set([...related.flatMap(value => value.readIds), ...scope.readIds])];
      scope.reason = [...new Set([...related.map(value => value.reason), scope.reason])].join('；');
      const checks = [...related.flatMap(value => value.lockedNameChecks ?? []), ...scope.lockedNameChecks ?? []];
      if (checks.length) scope.lockedNameChecks = checks;
      const protectedIds = [...related.flatMap(value => value.protectedTargetIds ?? []), ...scope.protectedTargetIds ?? []];
      if (protectedIds.length) scope.protectedTargetIds = [...new Set(protectedIds)];
      for (const value of related) merged.splice(merged.indexOf(value), 1);
    }
    merged.push(scope);
  }
  return transportScopes(round, merged, 'consistency');
}

function taskProposals(tasks, stage) {
  const values = new Map();
  for (const task of tasks.filter(task => task.reviewStage === stage && (terminal(task) || stage === 'consistency' && !task.reviewScopeId?.startsWith('targeted-')))) {
    const changedIds = new Set(task.reviewChangedIds ?? []);
    const ownedIds = new Set(task.unitIds ?? []);
    const checked = new Set(savedReviewIds(task, ownedIds));
    for (const record of task.candidateRecords ?? []) if (changedIds.has(record.id) && checked.has(record.id)) {
      const list = values.get(record.id) ?? [];
      if (!list.some(value => value.translation === record.translation && (value.notes ?? '') === (record.notes ?? ''))) list.push({ ...record, taskId: task.id });
      values.set(record.id, list);
    }
  }
  return values;
}

export function reviewView(round, tasks, stage = round.stage, normalize = true) {
  const view = new Map(round.units.map(unit => [unit.id, unit])), baseline = new Map(view), alternatives = {};
  for (const previous of stage === 'scene' ? [] : stage === 'consistency' ? ['scene'] : ['scene', 'consistency']) {
    for (const [id, proposals] of taskProposals(currentReviewTasks(round, tasks, previous), previous)) {
      if (isAutomationProtected(view.get(id))) continue;
      if (proposals.length === 1) { const unit = view.get(id); if (unit) { view.set(id, { ...unit, translation: proposals[0].translation, notes: proposals[0].notes }); delete alternatives[id]; } }
      else { alternatives[id] = proposals; view.set(id, baseline.get(id)); }
    }
    if (previous === 'scene' && normalize) {
      const units = [...view.values()], glossary = scanTerminology(units, round.glossary ?? { entries: [] }, round.glossary?.targetLanguage);
      for (const patch of terminologyUpdates(units, glossary)) if (round.targetIds.includes(patch.id) && !isAutomationProtected(view.get(patch.id))) {
        const unit = view.get(patch.id), previous = unit.terminologyNormalization;
        view.set(patch.id, { ...unit, translation: patch.translation, terminologyNormalization: {
          sourceHash: unit.sourceHash, originalTranslation: previous?.sourceHash === unit.sourceHash && previous.appliedTranslation === unit.translation
            ? previous.originalTranslation : unit.translation, appliedTranslation: patch.translation } });
      }
    }
  }
  return { units: [...view.values()], alternatives };
}

/** Version each actual paid page against its frozen review range and selected card receipts. */
export function reviewVoiceScopeVersion(baseVersion, voiceBinding) {
  return voiceBinding?.cards?.length ? sha256([baseVersion, 'voice-memory-1', voiceBinding.cards]) : baseVersion;
}

export function reviewScopeVersion(round, scope, tasks, stage, byId, voiceBinding) {
  byId ??= new Map(reviewView(round, tasks, stage).units.map(unit => [unit.id, unit]));
  const ids = [...new Set([...scope.unitIds, ...scope.readIds])], material = ids.map(id => byId.get(id)).filter(Boolean);
  const terms = relevantGlossary(round.glossary, material);
  const baseVersion = sha256([scope.id, stage, scope.alternatives ?? null,
    ids.map(id => byId.has(id) ? [id, identityVersion(byId.get(id))] : [id, 'missing']),
    glossaryPromptProjection(terms),
    ...(scope.reviewPage ? [decisionVersions(terms), terminologyHints(round.glossary, material)] : []),
    ...(scope.lockedNameChecks?.length ? [scope.lockedNameChecks.map(({ stamp, sourceSegment, canonical, approvedAliases }) =>
      [stamp, sourceSegment, canonical, approvedAliases])] : []),
    ...(scope.protectedTargetIds?.length ? [scope.protectedTargetIds] : [])]);
  return reviewVoiceScopeVersion(baseVersion, voiceBinding);
}

export function currentReviewTasks(round, tasks, stage) {
  const scopes = stage === 'resolve' ? reviewResolutionScopes(round, tasks) : reviewScopes(round, stage, tasks);
  const byId = new Map(reviewView(round, tasks, stage).units.map(unit => [unit.id, unit]));
  const versions = new Map(scopes.map(scope => [scope.id, reviewScopeVersion(round, scope, tasks, stage, byId)]));
  const paid = new Set(stage === 'consistency' ? paidConsistencyTasks(round, tasks).map(task => task.id) : []);
  const current = tasks.filter(task => task.reviewRoundId === round.id && task.reviewStage === stage
    && (paid.has(task.id) || task.reviewScopeVersion === versions.get(task.reviewScopeId)));
  if (!current.some(task => task.reviewPage)) return current;
  const order = new Map(scopes.map((scope, index) => [scope.id, index]));
  return current.sort((a, b) => order.get(a.reviewScopeId) - order.get(b.reviewScopeId));
}

/** Preserve validated paid work without retaining the obsolete full-review scheduler. */
export function paidConsistencyTasks(round, tasks) {
  const byId = new Map(reviewView(round, tasks, 'consistency', false).units.map(unit => [unit.id, unit]));
  return tasks.filter(task => task.reviewRoundId === round.id && task.reviewStage === 'consistency'
    && !task.reviewScopeId?.startsWith('targeted-') && savedReviewIds(task, new Set(task.unitIds ?? [])).length
    && task.reviewScopeVersion === reviewScopeVersion(round, { id: task.reviewScopeId, unitIds: task.unitIds,
      readIds: task.reviewReadIds ?? task.unitIds }, tasks, 'consistency', byId));
}

export function reviewGlossary(round, tasks) {
  return scanTerminology(reviewView(round, tasks, 'consistency').units, round.glossary ?? { entries: [] }, round.glossary?.targetLanguage);
}

const reviewPageTargets = units => units.map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision }));
const reviewPageKey = (task, inputs) => sha256([task.reviewStage, task.reviewScopeId, inputs]);
const reviewPageDependency = (task, requestId) => sha256([task.reviewScopeVersion, task.promptVersion,
  task.targetLanguage, task.candidateReadBindings?.[requestId]]);

/** Bind admitted results to the actual sent targets, including the evidence and voice material. */
export function bindReviewPage(task, pending, requestId, review) {
  if (!task.reviewRoundId || !review) return;
  const admitted = new Set(task.candidateRecords.filter(record => record.requestId === requestId).map(record => record.id));
  const reviewed = new Set(review.reviewedIds);
  const inputs = reviewPageTargets(pending), targets = inputs.filter(({ id }) => admitted.has(id) && reviewed.has(id));
  if (!targets.length) return;
  return { roundId: task.reviewRoundId, pageKey: reviewPageKey(task, inputs),
    scopeVersion: task.reviewScopeVersion, dependencyVersion: reviewPageDependency(task, requestId), requestId, targets };
}

export function reviewPageTask(task, candidates, reviewedUnitIds, scopeUnits, complete, finishedAt) {
  const issues = [...new Map([...(task.reviewIssues ?? []), ...(task.reviewCandidate?.issues ?? [])]
    .filter(issue => candidates.has(issue.unitId)).map(issue => [sha256([issue.unitId, issue.kind, issue.message]), issue])).values()];
  const records = [...candidates.values()];
  return { ...task, status: complete ? 'succeeded' : 'queued', candidateRecords: records,
    reviewedUnitIds: [...reviewedUnitIds], reviewIssues: issues, reviewCandidate: { ...task.reviewCandidate, issues },
    reviewChangedIds: changedReviewIds(records, scopeUnits),
    ...(complete ? { finishedAt } : {}), acceptedAt: undefined };
}

export function parkedReviewPage(task, scopeUnits, reviewedUnitIds, candidates) {
  const parkedUnitIds = scopeUnits.filter(unit => !reviewedUnitIds.has(unit.id) || !candidates.has(unit.id)).map(unit => unit.id);
  return { ...task, parkedUnitIds };
}

export function restorePageCandidates(task, candidates) {
  candidates.clear();
  for (const record of task.candidateRecords ?? []) candidates.set(record.id, record);
}

export function mergeReviewPage(previous, task, receipt) {
  const receipts = previous.reviewPageReceipts ?? [];
  if (receipts.some(page => page.pageKey === receipt.pageKey && page.dependencyVersion === receipt.dependencyVersion)) return previous;
  const previouslySaved = new Set(savedReviewIds(previous, new Set(previous.unitIds)));
  const legacyReviewedUnitIds = previous.legacyReviewedUnitIds ?? [...previouslySaved];
  const admitted = new Set(receipt.targets.map(target => target.id));
  const saved = new Set([...previouslySaved, ...admitted]);
  const records = new Map((previous.candidateRecords ?? []).filter(record => saved.has(record.id)).map(record => [record.id, record]));
  for (const record of task.candidateRecords) if (admitted.has(record.id)) records.set(record.id, record);
  const issues = [...(previous.reviewIssues ?? previous.reviewCandidate?.issues ?? []).filter(issue => saved.has(issue.unitId) && !admitted.has(issue.unitId)),
    ...(task.reviewCandidate?.issues ?? []).filter(issue => admitted.has(issue.unitId))];
  const merged = { ...task, candidateRecords: [...records.values()], reviewedUnitIds: [...saved],
    candidateReadBindings: { ...previous.candidateReadBindings, ...task.candidateReadBindings },
    legacyReviewedUnitIds, reviewPageReceipts: [...receipts, receipt], reviewIssues: issues, reviewCandidate: { ...task.reviewCandidate, issues } };
  const bound = boundReceiptIds(merged, [receipt]);
  if (!admitted.size || bound.size !== admitted.size) throw new Error('校对页回执与已验证结果不匹配');
  return clearTextRecovery(merged, [...bound].filter(id => !previouslySaved.has(id)));
}

function boundReceiptIds(task, pages = task.reviewPageReceipts ?? []) {
  const inputs = new Map((task.input ?? []).map(target => [target.id, target]));
  const records = new Map((task.candidateRecords ?? []).map(record => [record.id, record]));
  return new Set(pages.flatMap(page => {
    const binding = task.candidateReadBindings?.[page.requestId], bound = new Map(binding?.targets?.map(target => [target.id, target]));
    if (!binding || page.roundId !== task.reviewRoundId || page.scopeVersion !== task.reviewScopeVersion
      || page.pageKey !== reviewPageKey(task, binding.targets)
      || page.dependencyVersion !== reviewPageDependency(task, page.requestId)) return [];
    return page.targets.filter(({ id, revision, sourceHash }) => inputs.get(id)?.revision === revision
      && inputs.get(id)?.sourceHash === sourceHash && bound.get(id)?.revision === revision && bound.get(id)?.sourceHash === sourceHash
      && records.get(id)?.requestId === page.requestId).map(({ id }) => id);
  }));
}

/** Older transport batches can carry a validated target across a human-only scope refresh. */
function legacySceneCarry(round, refreshed, tasks) {
  if (round === refreshed || round.glossary?.hash !== refreshed.glossary?.hash) return [];
  const before = new Map(round.units.map(unit => [unit.id, unit]));
  const current = new Map(refreshed.units.map(unit => [unit.id, unit]));
  const manual = (unit, latest) => latest?.confirmation?.source === 'human' && latest.status === 'proofread'
    && latest.sourceHash === unit?.sourceHash;
  const fresh = id => before.has(id) && current.has(id) && identityVersion(before.get(id)) === identityVersion(current.get(id))
    && isAutomationProtected(before.get(id)) === isAutomationProtected(current.get(id));
  return currentReviewTasks(round, tasks, 'scene').filter(task => !task.reviewPageReceipts && task.reviewScopeId?.startsWith('review-batch-')
    && task.reviewReadIds?.some(id => manual(before.get(id), current.get(id)) && !fresh(id))
    && task.reviewReadIds.every(id => fresh(id) || manual(before.get(id), current.get(id)))).flatMap(task => {
    const checked = new Set(savedReviewIds(task, new Set(task.unitIds)));
    return (task.candidateRecords ?? []).flatMap(record => {
      const unit = current.get(record.id), original = before.get(record.id), binding = task.candidateReadBindings?.[record.requestId];
      if (!checked.has(record.id) || !unit || !original || !record.terminalValidated || binding?.evidence?.length !== 0 || binding.voiceBinding?.cards?.length
        || !binding.targets.some(target => target.id === unit.id && target.revision === original.revision && target.sourceHash === original.sourceHash)) return [];
      if (manual(original, unit)) return [unit];
      return fresh(unit.id) && !isAutomationProtected(unit) ? [{ ...unit, translation: record.translation, notes: record.notes ?? unit.notes }] : [];
    });
  });
}

export function preserveLegacySceneHistory(round, refreshed, tasks) {
  const human = legacySceneCarry(round, refreshed, tasks).filter(isAutomationProtected);
  return human.length ? { ...refreshed, legacySceneHumanReviews: { ...round.legacySceneHumanReviews,
    ...Object.fromEntries(human.map(unit => [unit.id, unit.sourceHash])) } } : refreshed;
}

export function reviewedIdsForCarry(round, task, current) {
  if (!task.reviewPageReceipts) return task.reviewedUnitIds ?? task.reviewCandidate?.reviewedIds;
  const frozen = new Map(round.units.map(unit => [unit.id, unit])), bound = boundReceiptIds(task);
  return [...task.legacyReviewedUnitIds ?? [], ...current.filter(unit => bound.has(unit.id)
    && isRoundSelfCommit(round, frozen.get(unit.id), unit)).map(unit => unit.id)];
}

export function savedReviewIds(task, owned) {
  if (['stale', 'cancelled'].includes(task.status)) return [];
  if (task.status === 'skipped' && task.parkedUnitIds?.length) {
    const parked = new Set(task.parkedUnitIds);
    owned = new Set([...owned].filter(id => !parked.has(id)));
  }
  if (task.reviewPageReceipts) {
    const admitted = boundReceiptIds(task), legacy = new Set(task.legacyReviewedUnitIds);
    return (task.reviewedUnitIds ?? []).filter(id => owned.has(id) && (admitted.has(id)
      || legacy.has(id) && task.candidateRecords?.some(record => record.id === id)));
  }
  const saved = new Set((task.candidateRecords ?? []).map(record => record.id));
  return (task.status === 'succeeded' ? [...owned]
    : (task.reviewedUnitIds ?? (task.status === 'skipped' ? [] : task.reviewCandidate?.reviewedIds) ?? []).filter(id => saved.has(id))).filter(id => owned.has(id));
}

/** A read-only scene result view uses the same validated page receipts as progress. */
export function savedSceneReviewUnits(round, tasks) {
  const scopes = new Map(reviewScopes(round, 'scene', tasks).map(scope => [scope.id, new Set(scope.unitIds)]));
  const records = new Map();
  for (const task of currentReviewTasks(round, tasks, 'scene')) {
    const owned = new Set((task.unitIds ?? []).filter(id => scopes.get(task.reviewScopeId)?.has(id)));
    const saved = new Map((task.candidateRecords ?? []).map(record => [record.id, record]));
    for (const id of savedReviewIds(task, owned)) records.set(id, saved.get(id));
  }
  return round.units.filter(unit => records.has(unit.id)).map(unit => {
    const record = records.get(unit.id);
    return { ...unit, ...(record ? { translation: record.translation, notes: record.notes ?? unit.notes } : {}) };
  });
}

export function sceneReviewView(round, tasks, units, glossary, selectVoice) {
  const refreshed = units ? refreshReviewRound(round, units, undefined, glossary).round : round;
  const context = createSemanticContext(refreshed.units);
  const freshTasks = units ? tasks.map(task => {
    if (task.reviewStage !== 'scene' || !task.candidateReadBindings) return task;
    const pages = new Map();
    const records = (task.candidateRecords ?? []).filter(record => {
      const binding = task.candidateReadBindings[record.requestId];
      if (!binding) return true;
      if (!pages.has(record.requestId)) {
        const fresh = (binding.evidence ?? []).every(context.receiptFresh), voice = binding.voiceBinding;
        pages.set(record.requestId, { fresh, cards: fresh && voice && selectVoice?.(voice.targetIds, voice.plan) });
      }
      const { fresh, cards } = pages.get(record.requestId);
      return fresh && (!selectVoice || voiceBindingFresh(binding.voiceBinding, () => cards, [record.id]));
    });
    if (records.length === task.candidateRecords?.length) return task;
    const saved = new Set(records.map(record => record.id));
    return { ...task, status: task.status === 'succeeded' ? 'paused' : task.status, candidateRecords: records,
      reviewedUnitIds: savedReviewIds(task, new Set(task.unitIds)).filter(id => saved.has(id)) };
  }) : tasks;
  const ordinary = savedSceneReviewUnits(refreshed, freshTasks);
  const historic = refreshed.units.filter(unit => unit.sourceHash === refreshed.legacySceneHumanReviews?.[unit.id]
    && unit.confirmation?.source === 'human' && unit.status === 'proofread');
  const current = new Map((units || []).filter(unit => unit.review?.selfCommit?.roundId === round.id).map(unit => [unit.id, unit]));
  const rolled = refreshed.units.flatMap(unit => isRoundSelfCommit(round, unit, current.get(unit.id)) ? [current.get(unit.id)] : []);
  const restored = [...legacySceneCarry(round, refreshed, freshTasks), ...historic, ...rolled];
  const byId = new Map([...ordinary, ...restored].map(unit => [unit.id, unit]));
  return { round: refreshed, tasks: freshTasks, units: refreshed.units.filter(unit => byId.has(unit.id)).map(unit => byId.get(unit.id)),
    restored: byId.size - ordinary.length, historic: new Set(restored.filter(isAutomationProtected).map(unit => unit.id)).size };
}

/** Progress follows saved, validated review work, not the later D2 unit commit. */
export function reviewRoundProgress(round, tasks, stage = round.stage) {
  if (!['scene', 'consistency', 'resolve'].includes(stage)) return undefined;
  const scopes = stage === 'resolve' ? reviewResolutionScopes(round, tasks) : reviewScopes(round, stage, tasks);
  const targets = new Set(scopes.flatMap(scope => scope.unitIds));
  const scopeTargets = new Map(scopes.map(scope => [scope.id, new Set(scope.unitIds)]));
  const reviewed = new Map(), skipped = new Set();
  for (const task of currentReviewTasks(round, tasks, stage)) {
    if (['stale', 'cancelled'].includes(task.status)) continue;
    const owned = new Set((task.unitIds ?? []).filter(id => scopeTargets.get(task.reviewScopeId)?.has(id)));
    const ids = savedReviewIds(task, owned);
    if (task.status === 'skipped') {
      const saved = new Set(ids);
      for (const id of task.parkedUnitIds ?? owned) if (owned.has(id) && !saved.has(id)) skipped.add(id);
    }
    const checked = reviewed.get(task.reviewScopeId) ?? new Set();
    for (const id of ids) if (owned.has(id)) checked.add(id);
    reviewed.set(task.reviewScopeId, checked);
  }
  // A text is complete only after all of its overlapping character/term checks are saved.
  const incomplete = new Set(skipped);
  for (const scope of scopes) for (const id of scope.unitIds) if (!reviewed.get(scope.id)?.has(id)) incomplete.add(id);
  return { total: targets.size, reviewed: targets.size - incomplete.size, skipped: skipped.size };
}

export function reviewProgressProjection(round, tasks, units, glossary, selectVoice) {
  let sceneProgress;
  if (round.format) {
    const scene = units || round.legacySceneHumanReviews ? sceneReviewView(round, tasks, units, glossary, selectVoice) : undefined;
    sceneProgress = reviewRoundProgress(scene?.round ?? round, scene?.tasks ?? tasks, 'scene');
    if (scene) {
      sceneProgress.total += scene.historic;
      sceneProgress.reviewed += scene.restored;
    }
  }
  return { sceneProgress, progress: round.stage === 'scene' ? sceneProgress : reviewRoundProgress(round, tasks) };
}

export function isRoundSelfCommit(round, before, unit) {
  const stamp = unit?.review?.selfCommit;
  return Boolean(before && stamp && unit.status === 'proofread' && unit.review.status === 'proofread' && !isAutomationProtected(unit)
    && stamp.roundId === round.id && stamp.sourceRevision === before.revision && stamp.revision === unit.revision
    && unit.sourceHash === before.sourceHash && stamp.result === sha256([unit.translation, unit.notes])
    && identityVersion(before) === identityVersion({ ...unit, revision: before.revision, translation: before.translation, notes: before.notes }));
}

export function matchesRoundSelfResult(round, before, unit, { translation, notes, issues, skipped }) {
  return !skipped && isRoundSelfCommit(round, before, unit) && translation === unit.translation && notes === unit.notes
    && sha256(issues) === sha256(unit.review.issues);
}

/** Native proof of a literal, isolated Cancel action is the only early-finalization rule. */
export function finalizeIndependentReview(store, round, tasks, commitUnit, expectedVersion) {
  if (round.menuReview || !round.units.some(unit => unit.nativeButtonProof)
    || !tasks.some(task => task.reviewPageReceipts?.length)) return expectedVersion;
  const byId = new Map(round.units.map(unit => [unit.id, unit]));
  const pages = currentReviewTasks(round, tasks, 'scene').flatMap(task => {
    if (['stale', 'cancelled'].includes(task.status)) return [];
    const bound = boundReceiptIds(task);
    return (task.candidateRecords ?? []).filter(record => bound.has(record.id)
      && task.reviewedUnitIds?.includes(record.id)).map(record => ({ task, record }));
  }).filter(({ record }) => byId.get(record.id)?.nativeButtonProof);
  if (!pages.length) return expectedVersion;
  const projectId = round.projectId;
  return store.transaction(projectId, () => {
    const project = store.one('projects', projectId);
    if (store.unitVersion(projectId) !== expectedVersion || project?.status !== 'running' || project.textRound?.id !== round.id
      || project.textRound.phase !== 'scene' || project.nameGlossary?.hash !== round.glossary?.hash
      || project.voiceMemory || project.semanticPreparation?.decisions?.some(decision => decision.locked)) return expectedVersion;
    const units = store.units(projectId), live = new Map(units.map(unit => [unit.id, unit]));
    const openIds = new Set(store.all('issues', projectId).filter(issue => !issue.resolvedAt).map(issue => issue.unitId));
    const glossary = scanTerminology(units, round.glossary, round.targetLanguage);
    const entries = [...(round.glossary?.entries ?? []), ...glossary.entries];
    for (const { task, record } of pages) {
      const before = byId.get(record.id), unit = live.get(record.id), binding = task.candidateReadBindings?.[record.requestId];
      if (!unit || unit.status !== 'translated' || identityVersion(unit) !== identityVersion(before)
        || openIds.has(unit.id) || binding?.evidence?.length !== 0 || binding.voiceBinding?.cards.length
        || (task.reviewIssues ?? []).some(issue => issue.unitId === unit.id && issue.resolution !== 'fixed')) continue;
      const notes = record.notes ?? unit.notes, proposal = { ...unit, translation: record.translation, notes };
      if (!safeMenuCaption(unit) || !safeMenuCaption(proposal) || !provenButtonEquivalence(unit, { ...round, glossary })
        || !validMenuTranslation(unit, proposal.translation, { ...round, glossary })
        || (round.story?.scenes ?? []).some(scene => {
          const ids = scene.scope?.unitIds ?? scene.unitIds ?? [];
          return ids.length > 1 && ids.includes(unit.id);
        })
        || units.some(other => other.id !== unit.id && (other.nativeButtonProof?.action === 'cancel'
          || containsTerm(other.source?.toLowerCase(), unit.source.toLowerCase()) || other.context?.file === unit.context?.file))
        || entries.some(entry => entry.unitIds?.includes(unit.id) || containsTerm(unit.source.toLowerCase(), entry.source?.toLowerCase()))
        || lockedNameMismatches([proposal], glossary, round.targetLanguage, round).length) continue;
      const revision = unit.revision + Number(proposal.translation !== unit.translation || notes !== unit.notes);
      commitUnit(projectId, unit, { translation: proposal.translation, notes, status: 'proofread',
        reviewCoverage: reviewCoverageFor(round, { ...unit, revision }, 'reviewed'),
        terminologyReview: { sourceHash: unit.sourceHash, translation: proposal.translation, decisions: [] },
        review: { roundId: round.id, reviewId: `round-${round.id}-${round.revision}`, reviewedAt: new Date().toISOString(),
          status: 'proofread', issues: (task.reviewIssues ?? []).filter(issue => issue.unitId === unit.id), sourceRevision: unit.revision,
          selfCommit: { roundId: round.id, pageKey: task.reviewPageReceipts.find(page => page.requestId === record.requestId).pageKey,
            sourceRevision: unit.revision, revision, result: sha256([proposal.translation, notes]) } } }, unit.revision);
    }
    return store.unitVersion(projectId);
  });
}

export function reviewStageComplete(round, tasks, stage) {
  const selected = currentReviewTasks(round, tasks, stage);
  return reviewScopes(round, stage, tasks).every(scope => selected.some(task => task.reviewScopeId === scope.id && terminal(task)));
}

export function reviewConflicts(round, tasks) {
  return [...taskProposals(currentReviewTasks(round, tasks, 'consistency'), 'consistency')].filter(([, records]) => records.length > 1)
    .map(([id, alternatives]) => ({ id, alternatives }));
}

export function reviewResolutionScopes(round, tasks) {
  const conflicted = reviewConflicts(round, tasks), byId = new Map(round.units.map(unit => [unit.id, unit]));
  const groups = new Map(), targets = new Set(round.targetIds);
  for (const conflict of conflicted) {
    if (isAutomationProtected(byId.get(conflict.id))) continue;
    const group = byId.get(conflict.id)?.context?.syncGroup ?? conflict.id;
    if (groups.has(group)) continue;
    const linked = round.units.filter(unit => unit.id === conflict.id || unit.context?.syncGroup && unit.context.syncGroup === group);
    const unitIds = linked.filter(unit => targets.has(unit.id) && !isAutomationProtected(unit)).map(unit => unit.id);
    groups.set(group, { id: `resolve-${sha256(group).slice(0, 20)}`, kind: 'candidate-conflict', unitIds, readIds: linked.map(unit => unit.id),
      alternatives: Object.fromEntries(conflicted.filter(item => unitIds.includes(item.id)).map(item => [item.id, item.alternatives])) });
  }
  return [...groups.values()];
}

export function reviewOutcome(round, tasks) {
  const scenes = currentReviewTasks(round, tasks, 'scene'), consistency = currentReviewTasks(round, tasks, 'consistency');
  const { units, alternatives } = reviewView(round, tasks, 'resolve');
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const unresolved = [], acceptedResolutions = [];
  for (const scope of reviewResolutionScopes(round, tasks)) {
    const version = reviewScopeVersion(round, scope, tasks, 'resolve');
    const task = tasks.findLast(task => task.reviewRoundId === round.id && task.reviewStage === 'resolve' && task.reviewScopeId === scope.id
      && task.reviewScopeVersion === version && terminal(task));
    if (!task) { unresolved.push(scope); continue; }
    acceptedResolutions.push(task);
    for (const id of scope.unitIds) {
      const record = task.candidateRecords?.find(record => record.id === id);
      if (record) byId.set(id, { ...byId.get(id), translation: record.translation, notes: record.notes });
    }
  }
  const issues = [], reviewed = new Set(), skipped = new Set(), parked = new Set();
  for (const stage of [scenes, consistency, acceptedResolutions]) {
    const checked = new Set(stage.flatMap(task => savedReviewIds(task, new Set(task.unitIds))));
    for (const id of checked) { reviewed.add(id); skipped.delete(id); }
    for (const task of stage) if (task.status === 'skipped') {
      if (task.parkedUnitIds) for (const id of task.parkedUnitIds) parked.add(id);
      else for (const id of task.unitIds) if (!checked.has(id)) skipped.add(id);
    }
    for (let index = issues.length - 1; index >= 0; index--) if (issues[index].resolution === 'open' && checked.has(issues[index].unitId)) issues.splice(index, 1);
    issues.push(...stage.flatMap(task => {
      const saved = new Set(savedReviewIds(task, new Set(task.unitIds)));
      return (task.reviewCandidate?.issues ?? []).filter(issue => saved.has(issue.unitId));
    }));
  }
  for (const id of parked) skipped.add(id);
  const openIds = new Set(issues.filter(issue => issue.resolution === 'open').map(issue => issue.unitId));
  const coverage = {};
  const groupsById = new Map((round.menuReview?.groups ?? []).flatMap(group => group.members.map(({ id }) => [id, group])));
  const menuReceipts = groupsById.size ? menuReviewReceipts([...scenes, ...consistency, ...acceptedResolutions]) : undefined;
  if (round.menuReview) {
    const sceneView = reviewView(round, tasks, 'consistency').units;
    const glossary = scanTerminology(sceneView, round.glossary ?? { entries: [] }, round.targetLanguage);
    const risks = samplingTerminologyRiskIds(sceneView, glossary);
    for (const check of lockedNameMismatches(sceneView, glossary, round.targetLanguage, round)) risks.add(check.unitId);
    Object.assign(coverage, menuCoverage(round, sceneView, scenes, glossary, risks).coverage);
  }
  for (const id of new Set([...reviewed, ...skipped])) {
    const unit = byId.get(id), group = groupsById.get(id);
    if (!unit || isAutomationProtected(unit)) continue;
    if (group && !menuReceipts.has(id)) skipped.add(id);
    const pending = openIds.has(id) || skipped.has(id);
    coverage[id] = reviewCoverageFor(round, unit, pending ? 'needs_evidence' : 'reviewed', { groupKey: group?.groupKey,
      representativeId: group?.representativeId, reason: openIds.has(id) ? '校对仍有疑点待补证' : skipped.has(id) ? '逐处校对未完成' : '已逐处校对' });
  }
  return { units: round.targetIds.map(id => byId.get(id)).filter(Boolean), unresolved, alternatives,
    issues, coverage, skippedIds: [...skipped] };
}

export function changedReviewIds(records, inputUnits) {
  const byId = new Map(inputUnits.map(unit => [unit.id, unit]));
  return records.filter(record => byId.has(record.id) && changed(record, byId.get(record.id))).map(record => record.id);
}
