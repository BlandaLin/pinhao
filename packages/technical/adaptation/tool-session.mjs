import { matchesAcceptedBatchOwner } from '../../core/accepted-batches.mjs';
import { createAdapterWorkspace, tableWriterTool, adapterReadTools, adapterDevelopmentTools, textWriterTools } from './adapter-tools.mjs';
import { nativeReferenceMessages, observationIndex, inputIndex } from './conversation.mjs';
import { coverageTools, scopeChangeTool } from './coverage-tools.mjs';
import { createEvidenceStore } from './evidence.mjs';
import { inspectionTools } from './inspection-tools.mjs';
import { createNativeCatalog, trustedTool, addNativeReviewTools } from './native-tools.mjs';
import { recipeTools } from './recipe-tools.mjs';
import { createResourceAccess, resourceTools } from './resource-tools.mjs';
import { createSessionControl } from './session-control.mjs';
import { incrementalRecheckContext, relativeFile, candidateFile, displayCandidateView, sanitizeTechnicalData,
  remainingWork } from './task-state.mjs';
import { readTools, createToolExecution } from './tool-execution.mjs';
import { deduplicateToolMessages, supplementalObservations } from './tool-output.mjs';
import { accumulateVerifiedExtractions } from './verified-batches.mjs';
import { workspaceTools } from './workspace-tools.mjs';
import { coverageReceiptKey } from '../coverage-decisions.mjs';
import { engineManualId } from '../engine-operations.mjs';
import { lessonsForSource, distillLessons, mergeLessons } from '../lessons.mjs';

export function adaptationTools({ projectForModel, project, inventory, getExistingUnits, coverage, failure, lab, gameDir, readDir = gameDir, readRoots = [], copySourceFiles, workspaceDir, state, signal, persist = async () => {}, onProgress = () => {}, onLessons = async () => {}, onAcceptedBatch, research = {}, maxAttempts = 6, secrets = [], verifyCoverage, assignment, initialExtractions = [], requestScopeChange, trustedToolNames, trustedToolCatalog, requestContext, controlLimits, connection, getSharedEvidence = () => [], runtimePolicy = 'legacy' }) {
  if (!['legacy', 'external'].includes(runtimePolicy)) throw new Error('Unknown adaptation runtime policy');
  const legacyControl = runtimePolicy === 'legacy';
  // Tool calls and recovered batches publish into the same live session outcome.
  const outcome = { coverage };
  // The host supplies receipt ownership independently of the file write scope.
  const acceptanceAssignment = requestContext?.originOwnerId === undefined ? assignment : { ...assignment,
    id: requestContext.jobId, kind: requestContext.jobKind, ownerId: requestContext.originOwnerId, assignmentRevision: requestContext.assignmentRevision };
  const recheck = incrementalRecheckContext(project.adaptationRequest);
  const batchCompletesTask = (moreBatches, publication) => (!verifyCoverage || !outcome.coverage.needsAdaptation)
    && (!recheck || (!moreBatches && publication?.addedUnits > 0));
  const manual = engineManualId(project.engine);
  const embeddedEnabled = manual === 'rpgmaker-mv' || manual === 'rpgmaker-mz';
  const native = createNativeCatalog({ manual, assignment, recheck, trustedToolNames, trustedToolCatalog, state, getLab: () => lab });
  const { nativeReferences } = native;
  const hostLab = lab;
  lab = new Proxy(hostLab, { get(target, name) { const value = target[name]; return typeof value === 'function' ? (input = {}, ...args) => value.call(target, { workDir: workspaceDir, ...input, projectId: project.id, requestContext }, ...args) : value; } });
  const host = { project, assignment, state, signal, lab, gameDir, readDir, readRoots, workspaceDir, requestContext };

  const evidence = createEvidenceStore(workspaceDir);
  const control = createSessionControl({ state, project, assignment, readDir, readRoots, gameDir, workspaceDir,
    evidence, persist: value => persist(clean(value)), sanitize: value => clean(value), budget: requestContext?.owner, limits: controlLimits,
    isReadOnly: name => readTools.has(name),
    acceptedExtractionForRecipe: recipeId => outcome.accepted.find(item => (item.binding?.recipeId ?? item.recipeId) === recipeId),
    acceptedExtractions: () => outcome.accepted,
    inspectCandidate: typeof hostLab.inspectAdapter === 'function' ? candidateId => lab.inspectAdapter({ candidateId }) : undefined });
  state.repairAttempts ??= 0;
  state.coverageDecisions ??= outcome.coverage?.coverageDecisions ?? [];
  state.investigationReads ??= [];
  const evidenceFingerprint = project.sourceFingerprint ?? outcome.coverage?.sourceContextHash;
  const sharedEvidence = () => evidenceFingerprint ? getSharedEvidence().filter(item => item.referenceOnly === true
    && item.evidenceFingerprint === evidenceFingerprint && item.namespaceId && item.workspaceDir) : [];
  const readableNamespaces = () => ({ ...Object.fromEntries(sharedEvidence().map(item => [item.namespaceId, item])),
    ...state.inheritedNamespaces });
  state.lessons = lessonsForSource(state.lessons, evidenceFingerprint);
  const learn = async input => {
    const facts = distillLessons({ jobId: assignment?.id, ...input }).map(lesson => ({ ...lesson,
      ...(!['tool-arg', 'tool-name'].includes(lesson.kind) && evidenceFingerprint ? { evidenceFingerprint } : {}) }));
    if (!facts.length) return;
    for (const lesson of facts) state.lessons = mergeLessons(state.lessons, lesson).lessons;
    await onLessons(clean(facts));
  };
  const rememberRead = receipt => {
    const sameOrigin = item => (item.sourceIndex ?? 0) === (receipt.sourceIndex ?? 0);
    const previous = state.investigationReads.filter(item => !(item.file === receipt.file && sameOrigin(item) && item.kind === 'missing' && receipt.kind === 'read')
      && !(receipt.kind === 'missing' && item.file === receipt.file && sameOrigin(item)));
    state.investigationReads = [...new Map([...previous, receipt].map(item => [coverageReceiptKey(item), item])).values()];
  };
  const assigned = assignment ? new Set(assignment.files) : null;
  const existingUnits = () => getExistingUnits ? getExistingUnits() : inventory.existingUnits ?? [];
  // Field-use decisions need to discover readers outside the assigned write scope.
  const inScope = file => !assigned || assigned.has(relativeFile(file));
  const displayCandidates = () => (outcome.coverage?.dynamicCandidates ?? []).filter(item => inScope(candidateFile(item))).map(displayCandidateView);
  const expressionCandidates = () => (outcome.coverage?.classifiedCandidates ?? []).filter(item => item.kind === 'script_display_expression_candidate' && item.id && inScope(item.file));
  const scopedUnknownClusters = () => (outcome.coverage?.unknownClusters ?? []).filter(item => inScope(candidateFile(item)));
  const scopedNativeIssues = () => (outcome.coverage?.nativeReviewIssues ?? []).filter(item => inScope(candidateFile(item)));
  const candidates = { assigned, inScope, displayCandidates, expressionCandidates, scopedUnknownClusters, scopedNativeIssues };
  const clean = value => sanitizeTechnicalData(value, secrets);
  outcome.accepted = accumulateVerifiedExtractions([], initialExtractions);
  const currentUnits = () => {
    // Persisted units own equal stable IDs; different IDs retain their source bindings.
    const units = new Map(existingUnits().map(unit => [unit.legacyId ?? unit.id, unit]));
    for (const unit of outcome.accepted.flatMap(item => item.units)) if (!units.has(unit.legacyId ?? unit.id)) units.set(unit.legacyId ?? unit.id, unit);
    return [...units.values()];
  };
  const retainPartial = (extraction, checkedCoverage) => {
    outcome.accepted = accumulateVerifiedExtractions(outcome.accepted, [extraction]);
    state.acceptedBatches = outcome.accepted.map(item => ({ recipeId: item.binding?.recipeId ?? item.recipeId, workspaceDir: item.workspaceDir, unitCount: item.units.length }));
    state.partialExtraction = { unitCount: outcome.accepted.reduce((count, item) => count + item.units.length, 0), remaining: remainingWork(checkedCoverage) };
  };
  const progress = key => {
    state.progressKeys ??= [];
    if (state.progressKeys.includes(key)) return;
    state.progressKeys.push(key);
    if (state.progressKeys.length > 100) state.progressKeys.shift();
    state.progressSerial = (state.progressSerial ?? 0) + 1;
    // Diagnostic compatibility only: automatic continuation uses host receipts and outcome clocks.
  };
  const settleDelivery = async (execution, input, output) => {
    const delivery = await control.prepareDelivery(execution.operation.tool, input, output);
    execution.deliveryEvents = delivery.events;
    return delivery.output;
  };

  const execution = createToolExecution({ host, native, outcome, control, onProgress, legacyControl, clean, projectForModel,
    evidence, learn, maxAttempts, connection, rememberRead });
  const { define, event, checkpoint, recordModelToolError, close, flush } = execution;
  const toolContext = { define, projectForModel, host, outcome, clean, progress, control, recheck };
  const resources = createResourceAccess({ host, candidates, native, outcome, rememberRead });
  const adapters = createAdapterWorkspace({ host, candidates, readableNamespaces, evidence, progress });

  const tools = {
    ...tableWriterTool({ ...toolContext, candidates, adapters, currentUnits }),
    ...inspectionTools({ ...toolContext, candidates, native, resources, readableNamespaces, evidence,
      failure, sharedEvidence, inventory, embeddedEnabled }),
    ...coverageTools({ ...toolContext, candidates, resources, embeddedEnabled, currentUnits,
      verifyCoverage, failure, settleDelivery }),
    ...resourceTools({ ...toolContext, resources, copySourceFiles, rememberRead }),
    ...adapterReadTools({ ...toolContext, adapters }),
    ...workspaceTools({ ...toolContext, research }),
    ...adapterDevelopmentTools({ ...toolContext, adapters }),
    ...scopeChangeTool({ ...toolContext, candidates, requestScopeChange }),
    ...textWriterTools({ ...toolContext, candidates, adapters, currentUnits }),
    ...trustedTool({ ...toolContext, candidates, native, verifyCoverage }),
    ...recipeTools({ ...toolContext, candidates, adapters, verifyCoverage, acceptanceAssignment,
      checkpoint, onAcceptedBatch, retainPartial, batchCompletesTask, settleDelivery }),
  };
  addNativeReviewTools({ host, native, tools });
  if (!embeddedEnabled) delete tools.write_embedded_text_adapter;
  return {
    tools, control,
    result: () => outcome.result,
    partialExtractions: () => outcome.accepted,
    coverage: () => outcome.coverage,
    done: () => Boolean(outcome.result || legacyControl && state.windowStop || state.coordinationPending),
    event, recordModelToolError,
    recoverAcceptedBatch: async (record, extraction, input = {}, terminal) => {
      const recovery = { recovered: true };
      if (record.payload.projectId !== project.id || record.payload.adaptationRequestId !== (requestContext?.adaptationRequestId ?? 'local')
          || !matchesAcceptedBatchOwner(record.payload, acceptanceAssignment, recovery)) throw new Error('接受回执不属于当前技术任务');
      await lab.assertAcceptedFresh?.({ extraction, gameDir, signal });
      if (verifyCoverage) {
        const batches = accumulateVerifiedExtractions(outcome.accepted, [extraction]);
        outcome.coverage = await verifyCoverage({ ...extraction, units: batches.flatMap(item => item.units), coverageDecisions: state.coverageDecisions });
        if (!outcome.coverage || typeof outcome.coverage.needsAdaptation !== 'boolean') throw new Error('主机覆盖检查需要返回明确的资源处理状态');
      }
      retainPartial(extraction, outcome.coverage);
      state.acceptedReceiptRefs = [...new Map([...(state.acceptedReceiptRefs ?? []), record].map(item => [item.id, item])).values()];
      await checkpoint();
      const publication = await onAcceptedBatch?.(record, recovery);
      const delivery = await control.prepareDelivery('submit_recipe', input, { accepted: true,
        taskComplete: batchCompletesTask(input.moreBatches, publication), recipeId: record.payload.recipeId, unitCount: extraction.units.length,
        ...(recheck && publication ? { addedUnits: publication.addedUnits } : {}),
        acceptedBatchId: record.id, recovered: true }, terminal?.operationId === record.payload.operationId
          && input.candidateId === record.payload.candidateId && input.validationId === record.payload.validationId ? terminal : undefined);
      if (delivery.output.taskComplete) {
        delete state.partialRecipeId;
        state.recipeId = record.payload.recipeId;
        state.status = 'verified';
        outcome.result = { status: 'verified', recipe: { recipeId: record.payload.recipeId }, extractions: outcome.accepted,
          units: outcome.accepted.flatMap(item => item.units), coverage: outcome.coverage, validation: state.validation, reused: true };
      } else state.partialRecipeId = record.payload.recipeId;
      return delivery;
    },
    prepareModelContext: async messages => {
      for (const message of messages) for (const part of Array.isArray(message.content) ? message.content : []) {
        const value = part.type === 'tool-result' ? part.output?.value ?? part.output : null;
        if (value?.schema !== 'pinhao-native-field-review-v1') continue;
        const receipt = value.evidenceId ? value : await evidence.save(value, { source: 'archived-native-review' });
        nativeReferences.observe(value, receipt);
      }
    },
    modelMessages: messages => deduplicateToolMessages(nativeReferenceMessages(messages, nativeReferences)),
    recordContextBlock: async error => evidence.save({ code: error.code, details: error.details }, { source: 'context-capacity-block' }),
    modelObservationIndex: messages => supplementalObservations(observationIndex(state.observations, nativeReferences), messages, inputIndex),
    close, flush,
  };
}
