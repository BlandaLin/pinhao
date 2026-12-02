import { createHash } from 'node:crypto';
import { displayCandidateIdentity } from '../coverage-decisions.mjs';

export const stamp = () => new Date().toISOString();
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const relativeFile = value => String(value ?? '').replace(/^res:\/\//, '').replaceAll('\\', '/').replace(/^\.\//, '');
export const candidateFile = item => item.container?.file ?? item.locator?.file ?? item.context?.adaptationLocator?.file ?? item.context?.file ?? item.file;
export const displayCandidateView = item => ({ ...item, file: relativeFile(candidateFile(item)),
  ...(item.container && item.locator?.format === 'table-cell' && { writer: 'write_table_adapter' }),
  id: displayCandidateIdentity(item) });
export const remainingWork = coverage => (coverage?.summary?.unresolvedCandidates ?? coverage?.dynamicCandidates?.length ?? 0)
  + (coverage?.summary?.unreviewedClusters ?? 0)
  + (coverage?.resources?.filter(item => item.kind === 'display-text-candidate').length ?? 0)
  + (coverage?.nativeReviewIssues?.length ?? 0)
  + (coverage?.extractionIssues?.length ?? 0) + (coverage?.structuralRecoveryWarnings ?? 0);
export const inputFingerprint = ({ coverage, failure, inventory, planKey }) => hash({ planKey,
  sourceContextHash: coverage?.sourceContextHash,
  failure: failure ? { code: failure.code, triggers: failure.triggers, repair: failure.repairBundle ? hash(failure.repairBundle) : undefined } : null,
  resources: coverage?.resources?.filter(item => item.kind === 'display-text-candidate').map(item => [relativeFile(item.file ?? item.context?.file), item.kind]),
  candidates: coverage?.dynamicCandidates?.map(item => [relativeFile(item.file ?? item.context?.file), item.source, item.target ?? item.locator ?? item.path, item.classification, ...(item.container ? [item.carrierHash, item.sourceIndex] : [])]),
  issues: coverage?.extractionIssues, nativeReviewIssues: coverage?.nativeReviewIssues, structuralRecoveryWarnings: coverage?.structuralRecoveryWarnings,
  existingUnits: inventory.existingUnits?.map(item => [item.id ?? item.legacyId, item.locator ?? item.context?.adaptationLocator]),
});
export const failureSummary = failure => failure ? { ...failure, ...(failure.repairBundle ? { repairBundle: { available: true, phase: failure.repairBundle.phase, error: failure.repairBundle.error, nextAction: 'read_failure' } } : {}) } : null;

export function incrementalRecheckContext(request) {
  if (request?.kind !== 'incremental-recheck') return;
  return { task: '复查玩家可见文字。按漏句线索逐项检索资源，核对显示来源和 inspect_units 中已有定位，只为尚未接入的句子提交增量配方。assignment.files 已按线索命中资源置顶；先处理这些文件。仍有线索或批次待查时，调用 submit_recipe 带 moreBatches:true；最后一批省略此项。addedUnits 是主机实际新增数。',
    ...(request.missingClues?.length ? { missingClues: request.missingClues } : {}),
    ...(request.missingClueFiles?.length ? { missingClueFiles: request.missingClueFiles } : {}) };
}

// An incremental job sets recipeId only after the host publishes a nonempty final batch.
export function restoredFinalRecheck(project, state, extractions) {
  const requestId = project.adaptationRequest?.id;
  return Boolean(requestId && state.recipeId && state.acceptedReceiptRefs?.some(({ payload }) =>
    payload.projectId === project.id && payload.adaptationRequestId === requestId && payload.recipeId === state.recipeId)
    && extractions.some(item => (item.binding?.recipeId ?? item.recipeId) === state.recipeId));
}

export function extractionRepairSatisfied(failure, state, extractions) {
  if (!failure?.repairBundle) return true;
  const recipeId = state.partialRecipeId ?? state.recipeId;
  return failure.repairBundle.phase === 'extract' && Boolean(recipeId && extractions.some(({ binding, units }) =>
    binding?.recipeId === recipeId && units?.length && state.acceptedReceiptRefs?.some(({ payload }) =>
      payload.recipeId === recipeId && payload.validationId === binding.validationId)));
}

export const coverageSummary = coverage => coverage ? {
  format: coverage.format, summary: coverage.summary, needsAdaptation: Boolean(coverage.needsAdaptation), triggers: coverage.triggers,
  truncated: coverage.truncated, issues: coverage.issues?.slice(0, 40),
  resources: coverage.resources?.filter(item => item.kind === 'display-text-candidate').slice(0, 80),
  dynamicCandidates: coverage.dynamicCandidates?.slice(0, 80).map(displayCandidateView),
  nativeReviewIssues: coverage.nativeReviewIssues?.slice(0, 40),
} : undefined;

export function sanitizeTechnicalData(value, secrets = []) {
  const redact = text => {
    for (const secret of secrets) if (typeof secret === 'string' && secret) text = text.replaceAll(secret, '[redacted]');
    return text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  };
  const serialized = JSON.stringify(value, (key, item) => /apiKey|keyCipher|authorization|accessToken|refreshToken/i.test(key) ? undefined : typeof item === 'string' ? redact(item) : item);
  return serialized === undefined ? null : JSON.parse(serialized);
}
