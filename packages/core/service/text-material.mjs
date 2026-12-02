import { taskPrompt, PROMPT_VERSION } from '../provider.mjs';
import { sha256, validateTranslation } from '../../exchange/index.mjs';
import { relevantGlossary } from '../glossary.mjs';
import { collectRequestReferences } from '../request-batches.mjs';
import { translationTaskCredit } from '../progress.mjs';
import {
  createReadReceipt, createDependencySnapshot, dependenciesFresh, retainDependencySnapshot, createSemanticContext,
  freshSemanticPreparation, createVoiceBinding, voiceBindingFresh,
} from '../semantic-state.mjs';
import { isAutomationProtected } from '../review-contract.mjs';
import { isReviewCovered } from '../review-round.mjs';
import { groupUnits } from '../unit-grouping.mjs';
import { promptVoiceBinding } from './voice.mjs';

// Local validation asks for one vocabulary edit; three failures mean the text, not the request, must change.
export const skipRetryLimit = 3;

export { validateTranslation as validateTextTranslation };
// Legacy receiving/failed checkpoints predate terminal admission and are not replay evidence.
export const verifiedCandidates = task => (task.candidateRecords ?? []).filter(record => record.terminalValidated
  || task.requestHistory?.some(request => request.id === record.requestId && request.status === 'received'));

export const isTextTask = task => ['translation', 'proofreading'].includes(task.role) && !['glossary', 'glossary-repair'].includes(task.kind);
export const pendingTranslation = unit => unit.status === 'pending' && !isAutomationProtected(unit);
export const automaticReview = mode => !['proofreading', 'review-issues'].includes(mode);
export const isReviewIssue = issue => !issue.resolvedAt && issue.unitId && ['review-evidence', 'text-question'].includes(issue.category);
export const sampledCoverage = stamp => stamp?.kind === 'representative' || stamp?.kind === 'exempt';
export function reviewNeeded(unit, mode, nameIds, issueIds, options) {
  if (isAutomationProtected(unit)) return false;
  if (unit.status === 'proofread') return automaticReview(mode) && nameIds.has(unit.id);
  return unit.status === 'translated' && (nameIds.has(unit.id) || issueIds.has(unit.id) || !isReviewCovered(unit, mode, options));
}
export const acceptedTextIds = (task, candidates) => new Set([...(task.inheritedAcceptedUnitIds ?? []), ...translationTaskCredit(task).unitIds, ...candidates.keys()]);
export const evidenceReceipt = ({ rawEvidence, relationships, blocks, reason, ...answer }) => answer;
export const staleReading = { evidenceReplies: undefined, evidenceReferences: undefined, readingCheckpoint: undefined, pendingEvidencePage: undefined,
  readUnitIds: undefined, readMaterialHashes: undefined, readingNotes: undefined, storyReadingReceipts: undefined, readNoProgress: 0,
  localReadingReceipts: undefined, evidenceReadReceipts: undefined };
export const readingState = task => Object.fromEntries(Object.keys(staleReading).map(key => [key, task[key]]));
export const renewedReadingWindow = (task, selected) => task?.textStop?.code === 'TEXT_READING_STOP'
  && (task.connection?.baseUrl !== selected.baseUrl || task.connection?.model !== selected.model
    || (task.connection?.reasoning ?? 'auto') !== (selected.reasoning ?? 'auto'))
  ? { textStop: undefined, readNoProgress: 0 } : {};
export const combineReceipts = (...lists) => [...new Map(lists.flat().map(receipt => [sha256(receipt), receipt])).values()];

export const modelNotes = (unit, notes) => typeof notes === 'string'
  && (['human', 'external'].includes(unit?.notesOrigin) || notes === '' && unit?.notes)
  ? unit.notes : notes;

// Optional rows can be fitted again after evidence, alias and repair instructions are added.
export function sentReferences(prompt, references) {
  const ids = new Set(prompt.material.referenceIds);
  return references.filter(unit => ids.has(unit.id));
}

export function sentTextDependencies({ prompt, units, pending, references, receipts = [], candidateRecords, unitById, targetLanguage }) {
  const termIds = new Set((prompt.wire.payload.terminologyCandidates ?? []).flatMap(entry =>
    entry.variants.flatMap(variant => variant.evidenceIds ?? [])));
  const termReceipts = [...termIds].map(id => createReadReceipt(unitById(id), { notes: false }));
  return createDependencySnapshot({ units, referenceUnits: sentReferences(prompt, references), candidateRecords,
    receipts: [...receipts, ...termReceipts], modelMaterial: prompt.material, voiceBinding: promptVoiceBinding(prompt, pending),
    promptVersion: PROMPT_VERSION, targetLanguage });
}

export function createTextMaterial({ projectState, connections, voice }) {
  const { store, textSnapshot, requiredProject } = projectState;
  const { getSettings } = connections;
  const { voiceLanguage, voicePromptOptions, voiceSelector } = voice;

  function textDependencies(project, units, allUnits = textSnapshot(project.id).units, references, kind) {
    const snapshot = textSnapshot(project.id);
    references ??= collectRequestReferences(allUnits, groupUnits(units), snapshot.units === allUnits ? snapshot.references : undefined);
    const preparation = freshSemanticPreparation(project.semanticPreparation, { units: allUnits, context: snapshot.context });
    const prompt = taskPrompt(kind ?? 'translation', units, voiceLanguage(project),
      references, relevantGlossary(project.nameGlossary, units), { preparation, ...voicePromptOptions(project, units) });
    return sentTextDependencies({ prompt, units, pending: units, references, unitById: snapshot.context.unitById, targetLanguage: voiceLanguage(project) });
  }
  function taskDependenciesFresh(task) {
    if (task.reviewRoundId) return !['stale', 'cancelled'].includes(store.one('tasks', task.id)?.status);
    if (!task.dependencies) return true;
    const project = requiredProject(task.projectId);
    const { units, context } = textSnapshot(task.projectId);
    const eligible = task.input.filter(input => { const current = context.unitById(input.id); return current?.revision === input.revision && current.sourceHash === input.sourceHash; }).map(input => input.id);
    const snapshot = retainDependencySnapshot(task.dependencies, eligible);
    return dependenciesFresh(snapshot, { units, context, glossary: project.nameGlossary,
      candidateRecords: task.candidateRecords,
      preparation: freshSemanticPreparation(project.semanticPreparation, { units, context }), promptVersion: PROMPT_VERSION,
      selectVoice: voiceSelector(task.projectId, task.targetLanguage), targetLanguage: voiceLanguage(project) });
  }
  // Paid output is unusable only when the batch's own targets, a query answer or the shared material
  // moved on; plain reference reads change whenever a parallel batch commits.
  function taskMaterialFresh(task, { committing = false } = {}) {
    if (!task.dependencies) return true;
    const project = requiredProject(task.projectId);
    const { units, context } = textSnapshot(task.projectId);
    const eligible = task.input.filter(input => { const current = context.unitById(input.id); return current?.revision === input.revision && current.sourceHash === input.sourceHash; }).map(input => input.id);
    // Each surviving candidate has its own sent-page voice receipt. The latest page never
    // decides whether a candidate from a different page can commit.
    const { voice, ...retained } = retainDependencySnapshot(task.dependencies, eligible);
    const targets = new Set(eligible);
    const receipts = retained.receipts.filter(receipt => !committing && receipt.kind === 'query' || targets.has(receipt.id));
    const ids = new Set(receipts.filter(receipt => receipt.kind !== 'query').map(receipt => receipt.id));
    const decisions = retained.decisions.filter(stamp => !stamp.unitIds || stamp.unitIds.some(id => ids.has(id)));
    return dependenciesFresh({ ...retained, receipts, decisions }, { units, context, glossary: project.nameGlossary,
      preparation: freshSemanticPreparation(project.semanticPreparation, { units, context }), promptVersion: PROMPT_VERSION,
      targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? getSettings().targetLanguage, candidateRecords: task.candidateRecords });
  }
  function retainFreshCandidates(task, units, candidates, { changedScope = false, voiceOnly = false } = {}) {
    const context = createSemanticContext(units);
    const selectVoice = voiceSelector(task.projectId, task.targetLanguage), voiceFresh = new Map();
    for (const [id, record] of candidates) {
      const unit = context.unitById(id);
      if (!unit || isAutomationProtected(unit)) { candidates.delete(id); continue; }
      const binding = task.candidateReadBindings?.[record.requestId];
      if (!binding) { if (changedScope) candidates.delete(id); continue; }
      const expected = binding.targets.find(target => target.id === id);
      const voice = binding.voiceBinding ?? createVoiceBinding(binding.targets.map(target => target.id));
      if (!voiceFresh.has(record.requestId)) voiceFresh.set(record.requestId, selectVoice(voice.targetIds, voice.plan));
      if (!voiceOnly && (!expected || expected.sourceHash !== unit.sourceHash || expected.revision !== unit.revision
          || !binding.evidence.every(context.receiptFresh))
          || !voiceBindingFresh(voice, () => voiceFresh.get(record.requestId), [id])) candidates.delete(id);
    }
  }

  return { textDependencies, taskDependenciesFresh, taskMaterialFresh, retainFreshCandidates };
}
