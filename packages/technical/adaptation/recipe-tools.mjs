import path from 'node:path';
import { persistAcceptedBatch } from '../../core/accepted-batches.mjs';
import { hash, coverageSummary, remainingWork } from './task-state.mjs';
import { schema, string, object } from './tool-schemas.mjs';
import { accumulateVerifiedExtractions } from './verified-batches.mjs';

const failedCheckStatus = status => status === false || ['failed', 'error', 'blocked', 'missing'].includes(status);
const failedCheckMessage = value => {
  const message = value?.message ?? value?.reason ?? value?.detail ?? value?.error?.message;
  return typeof message === 'string' && message ? message.slice(0, 200) : undefined;
};
const failedCheckSummary = checks => {
  const rows = [];
  if (Array.isArray(checks)) {
    for (const [index, value] of checks.entries()) {
      if (!value || typeof value !== 'object') continue;
      const status = value.status ?? value.passed ?? value.result;
      if (!failedCheckStatus(status)) continue;
      const message = failedCheckMessage(value);
      rows.push({ name: String(value.name ?? value.check ?? value.id ?? `check-${index + 1}`),
        status: status === false ? 'failed' : String(status), ...(message ? { message } : {}) });
    }
  } else if (checks && typeof checks === 'object') {
    for (const [name, value] of Object.entries(checks)) {
      const status = value && typeof value === 'object' && !Array.isArray(value) ? value.status ?? value.passed ?? value.result : value;
      if (!failedCheckStatus(status)) continue;
      const message = value && typeof value === 'object' && !Array.isArray(value) ? failedCheckMessage(value) : undefined;
      rows.push({ name, status: status === false ? 'failed' : String(status), ...(message ? { message } : {}) });
    }
  }
  return { total: rows.length, items: rows.slice(0, 20) };
};

export function recipeTools({
  define,
  host: { project, state, signal, lab, gameDir, workspaceDir, requestContext },
  candidates: { assigned },
  adapters: { ownedCandidate },
  clean, progress, recheck, verifyCoverage, outcome, acceptanceAssignment, checkpoint, onAcceptedBatch,
  retainPartial, batchCompletesTask, settleDelivery,
}) {
  return {
    validate_adapter: define('validate_adapter', '运行配方，检查稳定定位、原样往返、控制符、改文小样与独立显示用途。失败逐项证据保存在返回结果中。', schema({ candidateId: string }), async ({ candidateId }) => {
      if (assigned) await ownedCandidate(candidateId);
      const validation = await lab.validateAdapter({ candidateId, gameDir, workspaceDir, signal });
      signal?.throwIfAborted();
      state.candidateId = candidateId;
      state.validationId = validation.validationId ?? null;
      // A failed run keeps the full record on disk but the first tool result must stay
      // small: plans bind every unit and used to cost the model many read_evidence calls.
      const evidence = validation.error?.evidence, located = evidence?.first ?? {};
      const failedChecks = !validation.passed ? failedCheckSummary(validation.checks) : { total: 0, items: [] };
      const baseDiagnostics = validation.diagnostics ?? (!validation.passed ? clean({
        totalFailures: 1,
        first: {
          ...((located.file ?? evidence?.file) ? { file: located.file ?? evidence.file } : {}),
          ...(Number.isSafeInteger(located.byteOffset) ? { byteOffset: located.byteOffset }
            : Number.isSafeInteger(evidence?.byteOffset) ? { byteOffset: evidence.byteOffset } : {}),
          ...(Number.isSafeInteger(located.line) ? { line: located.line } : {}),
          reason: located.reason ?? validation.error?.message ?? '适配器验证未通过',
          context: {
            before: typeof located.context?.before === 'string' ? located.context.before
              : typeof evidence?.before === 'string' ? evidence.before : '',
            after: typeof located.context?.after === 'string' ? located.context.after
              : typeof evidence?.after === 'string' ? evidence.after : '',
          },
        },
      }) : undefined);
      const diagnostics = failedChecks.total
        ? { ...(baseDiagnostics ?? {}), failedCheckCount: failedChecks.total, failedChecks: failedChecks.items }
        : baseDiagnostics;
      state.validation = validation.passed
        ? clean({ validationId: validation.validationId, passed: validation.passed, checks: validation.checks, runtime: validation.runtime, error: validation.error, evidence: validation.evidence, sample: validation.sample, dependencies: validation.dependencies,
          blockedNeeds: validation.blockedNeeds, verificationPlan: validation.verificationPlan, reviewFailure: validation.reviewFailure,
          ...(validation.blockedNeeds ? { nextCall: { tool: 'read_adapter', input: { candidateId, validationId: validation.validationId } } } : {}) })
        : clean({ validationId: validation.validationId, passed: validation.passed, checks: validation.checks, runtime: validation.runtime,
          error: validation.error, diagnostics, blockedNeeds: validation.blockedNeeds, reviewFailure: validation.reviewFailure,
          ...(validation.blockedNeeds ? { nextCall: { tool: 'read_adapter', input: { candidateId, validationId: validation.validationId } } } : {}) });
      progress(`validation:${hash([state.candidateId, validation.passed, validation.checks, validation.runtime, validation.error])}`);
      // A passing validation proves the new strategy works, so the switch instruction is retired.
      if (validation.passed) delete state.strategyDirective;
      return { ...state.validation, ...(validation.passed && validation.validationId ? {
        nextCall: { tool: 'submit_recipe', input: { candidateId, validationId: validation.validationId, metadata: {} } },
      } : {}), extraction: validation.extraction ? { unitCount: validation.extraction.units?.length, coverage: validation.extraction.coverage, sampleUnits: validation.extraction.units?.slice(0, 8) } : null };
    }),
    submit_recipe: define('submit_recipe', '用主程序保存的通过证据提交配方，并重新提取为制作流程的真实输入。', schema({ candidateId: string, validationId: string, metadata: object,
      ...(recheck ? { moreBatches: { type: 'boolean', description: '增量补提还有待调查线索或后续批次时填 true。' } } : {}) }, ['candidateId', 'validationId', 'metadata']), async (input, execution) => {
      if (assigned) await ownedCandidate(input.candidateId);
      const recipe = await lab.submitRecipe(input);
      const extraction = await lab.extractRecipe({ recipeId: recipe.recipeId, gameDir,
        workspaceDir: verifyCoverage || outcome.accepted.length ? path.join(workspaceDir, 'candidates', input.candidateId) : workspaceDir, signal });
      signal?.throwIfAborted();
      state.repairAttempts = 0;
      state.successfulBatches = (state.successfulBatches ?? 0) + 1;
      const deliver = async () => {
        const directory = path.join(project.workspaceDir ?? workspaceDir, 'technical', requestContext?.adaptationRequestId ?? 'local', 'accepted-receipts');
        const acceptanceProof = await lab.assertAcceptedFresh?.({ extraction, gameDir, signal });
        const record = await persistAcceptedBatch({ directory, projectId: project.id,
          adaptationRequestId: requestContext?.adaptationRequestId ?? 'local', assignment: acceptanceAssignment,
          windowId: requestContext?.windowId, operationId: execution.operation?.operationId,
          extraction, candidateId: input.candidateId, validationId: input.validationId, acceptanceProof });
        state.acceptedReceiptRefs = [...new Map([...(state.acceptedReceiptRefs ?? []), record].map(item => [item.id, item])).values()];
        await checkpoint();
        let publication;
        if (onAcceptedBatch) {
          try { publication = await onAcceptedBatch(record); }
          catch (cause) { throw Object.assign(new Error(`已接受成果待主程序接入：${cause.message}`, { cause }),
            { code: cause.code ?? 'INTEGRATION_PENDING', hostFailure: true }); }
        }
        return { acceptedBatchId: record.id, publication };
      };
      if (verifyCoverage) {
        const batches = accumulateVerifiedExtractions(outcome.accepted, [extraction]);
        outcome.coverage = await verifyCoverage({ ...extraction, units: batches.flatMap(item => item.units), coverageDecisions: state.coverageDecisions });
        if (!outcome.coverage || typeof outcome.coverage.needsAdaptation !== 'boolean') throw new Error('主机覆盖检查需要返回明确的资源处理状态');
        state.remainingCoverage = clean(coverageSummary(outcome.coverage));
        progress(`coverage:${hash([recipe.recipeId, remainingWork(outcome.coverage)])}`);
      }
      retainPartial(extraction, outcome.coverage);
      const { acceptedBatchId, publication } = await deliver();
      const added = recheck && publication ? { addedUnits: publication.addedUnits } : {};
      const taskComplete = batchCompletesTask(input.moreBatches, publication);
      const delivery = await settleDelivery(execution, input, { accepted: true, taskComplete, recipeId: recipe.recipeId, acceptedBatchId,
        unitCount: extraction.units?.length ?? 0, ...added, validation: state.validation,
        ...(!taskComplete ? { remainingCoverage: state.remainingCoverage,
          ...(recheck ? { nextAction: '核对本批实际新增条目，继续定位尚未接入的漏句。' } : {}),
          nextCall: { tool: 'inspect_units', input: { file: extraction.units?.[0]?.locator?.file, offset: 0, limit: 12 } } } : {}) });
      if (!delivery.taskComplete) {
        state.partialRecipeId = recipe.recipeId;
        return delivery;
      }
      outcome.result = { status: 'verified', recipe, extractions: outcome.accepted, ...(outcome.accepted.length === 1 ? { extraction: outcome.accepted[0], binding: outcome.accepted[0].binding } : {}), units: outcome.accepted.flatMap(item => item.units), coverage: verifyCoverage ? outcome.coverage : extraction.coverage, validation: state.validation };
      state.recipeId = recipe.recipeId;
      delete state.partialRecipeId;
      state.status = 'verified';
      return delivery;
    }),
  };
}
