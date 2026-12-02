import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { ToolLoopAgent } from 'ai';
import { modelConnectionIdentityFields } from '../core/model-reasoning.mjs';
import { adaptationBudgetError, budgetStopResult } from './adaptation/budget-stop.mjs';
import { readAdaptationState, createAdaptationStateWriter } from './adaptation/checkpoint-store.mjs';
import { restoreObservationEvidence, rememberStep, modelContextMessage } from './adaptation/conversation.mjs';
import { ADAPTATION_PROMPT_VERSION, adaptationInstructions } from './adaptation/instructions.mjs';
import { relativeFile, hash, stamp, sanitizeTechnicalData, inputFingerprint, incrementalRecheckContext,
  extractionRepairSatisfied, restoredFinalRecheck, coverageSummary, failureSummary } from './adaptation/task-state.mjs';
import { projectToolResultGroup } from './adaptation/tool-output.mjs';
import { adaptationTools } from './adaptation/tool-session.mjs';
import { inheritAdaptationStates } from './adaptation/transfer-state.mjs';
import { accumulateVerifiedExtractions } from './adaptation/verified-batches.mjs';
import { hasOpenFindings } from './adaptation/work-items.mjs';
import { engineOperations, renderEngineOperations } from './engine-operations.mjs';
import { renderLessons } from './lessons.mjs';
import { createModelPathProjection } from './adaptation/model-paths.mjs';
import { createTechnicalTransport } from './model-transport.mjs';

export { ADAPTATION_PROMPT_VERSION, adaptationInstructions, adaptationTools, createAdaptationStateWriter,
  extractionRepairSatisfied, incrementalRecheckContext, readAdaptationState, restoredFinalRecheck, sanitizeTechnicalData };
export { prepareTrustedToolArgs } from './adaptation/trusted-tool-args.mjs';

function validateAssignment(assignment) {
  if (!assignment) return undefined;
  if (!Array.isArray(assignment.files) || !assignment.files.length) throw new Error('技术资源分工需要明确的文件范围');
  const files = [...new Set(assignment.files.map(relativeFile))];
  if (files.some(file => !file || file.startsWith('/') || file.includes(':') || file.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('技术资源分工包含无效文件路径');
  const priorityFiles = [...new Set((Array.isArray(assignment.priorityFiles) ? assignment.priorityFiles : []).map(relativeFile))].filter(file => files.includes(file));
  return { id: String(assignment.id ?? hash(files).slice(0, 16)), files, summary: String(assignment.summary ?? '').slice(0, 2000),
    ...(priorityFiles.length ? { priorityFiles } : {}) };
}

async function abortable(operation, signal) {
  signal?.throwIfAborted();
  if (!signal) return operation();
  let aborted;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      aborted = () => reject(signal.reason ?? new DOMException('任务已取消', 'AbortError'));
      signal.addEventListener('abort', aborted, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', aborted); }
}

/** Business completion is independent of which runtime manages the model conversation. */
export async function finishAdaptationBusinessResult({ state, session, result, coverage, windowMaterial = 0, continuation,
  persist = async () => {}, onProgress = () => {} }) {
  const budgetError = adaptationBudgetError(result.error);
  if (budgetError && !['verified', 'cancelled'].includes(result.status)) {
    result = { ...result, ...budgetStopResult(budgetError) };
    state.error = result.error;
    continuation = result.continuation;
  }
  state.status = result.status;
  if (result.status === 'verified') delete state.scopeRequest;
  state.stopReason = result.status === 'verified' ? 'verified' : result.stopReason ?? state.stopReason;
  state.stopReasonCode = result.stopReasonCode ?? result.error?.code ?? state.stopReason;
  state.blockedNeeds = result.blockedNeeds ?? [];
  continuation ??= { action: result.status === 'verified' ? 'complete' : 'pause', reasonCode: result.error?.code ?? state.stopReason ?? 'RUNTIME_STOPPED' };
  state.continuation = continuation;
  state.retryable = result.retryable ?? (result.status !== 'verified' && result.status !== 'cancelled' && result.error?.code !== 'TECHNICAL_CONNECTION_REQUIRED');
  state.continuationNeeded = state.retryable && ['continue', 'replan', 'wait'].includes(continuation.action);
  delete state.coordinationPending;
  state.updatedAt = stamp();
  await persist(state);
  await onProgress({ status: state.status, phase: 'finished', attempts: state.attempts, stopReason: state.stopReason,
    stopReasonCode: state.stopReasonCode, blockedNeeds: state.blockedNeeds,
    candidateId: result.candidateId ?? state.candidateId, validationId: result.validationId ?? state.validationId,
    retryable: state.retryable, continuationNeeded: state.continuationNeeded });
  return { ...result, continuation, stopReason: state.stopReason, stopReasonCode: state.stopReasonCode, blockedNeeds: state.blockedNeeds,
    candidateId: result.candidateId ?? state.candidateId, validationId: result.validationId ?? state.validationId,
    retryable: state.retryable, continuationNeeded: state.continuationNeeded,
    progressMade: (state.control?.materialSerial ?? 0) > windowMaterial,
    coverageDecisions: state.coverageDecisions ?? coverage?.coverageDecisions ?? [],
    ...(result.extractions ? { extractions: result.extractions } : result.extraction ? { extractions: [result.extraction] } : {}),
    partialExtractions: result.status === 'verified' ? [] : result.partialExtractions ?? session?.partialExtractions() ?? [], state };
}

export async function runAdaptation({ connection, project, inventory = {}, getExistingUnits, coverage, failure, lab, gameDir = project.sourceDir, readDir = gameDir, readRoots = [], copySourceFiles, workspaceDir, signal, onProgress = () => {}, onLessons = async () => {}, onAcceptedBatch, getLessons = () => [], getSharedEvidence = () => [], statePath, resume = true, retry = false, generate, research, maxAttempts = 6, maxSteps = 100, verifyCoverage, assignment, requestScopeChange, requestTimeoutMs = 300000, maxNoProgressSteps = 12, maxOutputContinuations = 2, planKey = ADAPTATION_PROMPT_VERSION, diagnostics = false, requestContext, controlLimits, inheritStates = [] }) {
  if (!lab || !gameDir || !workspaceDir) throw new Error('技术适配需要游戏副本、工作目录和适配实验室');
  assignment = validateAssignment(assignment);
  const hostLab = lab;
  lab = new Proxy(hostLab, { get(target, name) { const value = target[name]; return typeof value === 'function'
    ? (input = {}, ...args) => value.call(target, { ...input, requestContext }, ...args) : value; } });
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error('技术模型请求超时需要有效的毫秒数');
  if (!Number.isSafeInteger(maxNoProgressSteps) || maxNoProgressSteps < 1 || !Number.isSafeInteger(maxOutputContinuations) || maxOutputContinuations < 0) throw new Error('技术续接需要有效的步骤与输出次数');
  const projectForModel = createModelPathProjection({ gameDir, workspaceDir, readDir, readRoots, project, statePath });
  const clean = value => sanitizeTechnicalData(value, [connection?.apiKey]);
  // Adapter-required candidates sit outside needsAdaptation by design, so a settled ledger can still hide an
  // unresolved expression in the same files. Reuse shortcuts must not report those files as verified.
  const adapterPending = value => (value?.summary?.adapterCandidates ?? 0) > 0;
  const previous = resume ? clean(await readAdaptationState(statePath)) : null;
  const identity = hash([project.id ?? project.name, requestContext?.adaptationRequestId ?? project.adaptationRequest?.id ?? null, gameDir, assignment?.id ?? null]);
  const legacyIdentity = hash([project.id ?? project.name, project.sourceFingerprint ?? null, gameDir, ...(assignment ? [assignment.id, assignment.files] : [])]);
  const state = [identity, legacyIdentity].includes(previous?.identity) ? previous : { format: 'pinhao-adaptation-task-1', id: randomUUID(), identity, createdAt: stamp(), attempts: 0, failures: {}, events: [] };
  state.identity = identity;
  const inherited = inheritStates.length ? await inheritAdaptationStates(state, { projectId: project.id, assignment, transfers: inheritStates }) : null;
  state.executionWindow = (state.executionWindow ?? 0) + 1;
  // A new execution window changes the envelope, not cumulative failures or outcome clocks.
  delete state.windowStop;
  delete state.blocked;
  delete state.blockedReason;
  state.outputContinuations = 0;
  const connectionFingerprint = hash([connection?.baseUrl ?? '', connection?.model ?? '', ...modelConnectionIdentityFields(connection)]);
  const connectionChanged = state.connectionFingerprint && state.connectionFingerprint !== connectionFingerprint;
  // The new model can read the observation receipts for turns tied to the prior model's reasoning.
  if (connectionChanged && state.conversation) {
    state.conversation = state.conversation.filter(group => !group.some(message => message.role === 'assistant'
      && Array.isArray(message.content) && message.content.some(part => part.type === 'reasoning')));
  }
  const currentInputFingerprint = inputFingerprint({ coverage, failure, inventory, planKey });
  const inputChanged = state.inputFingerprint && state.inputFingerprint !== currentInputFingerprint;
  const strategyChanged = state.promptVersion && state.promptVersion !== ADAPTATION_PROMPT_VERSION;
  state.repairWindow ??= 1;
  if (connectionChanged || inputChanged || strategyChanged) {
    delete state.blocked;
    delete state.blockedReason;
    state.outputContinuations = 0;
    state.repairWindow++;
    state.events.push({ at: stamp(), tool: 'repair_window', reason: connectionChanged ? 'connection-changed' : 'input-changed', window: state.repairWindow });
    if (state.events.length > 100) state.events.splice(0, state.events.length - 100);
  }
  state.connectionFingerprint = connectionFingerprint;
  state.inputFingerprint = currentInputFingerprint;
  if (retry) state.resumeRequestedAt = stamp();
  delete state.error;
  state.status = 'running';
  state.promptVersion = ADAPTATION_PROMPT_VERSION;
  state.assignment = assignment;
  state.updatedAt = stamp();
  const writeState = createAdaptationStateWriter(statePath);
  const persist = value => writeState(clean(value));
  const windowMaterial = state.control?.materialSerial ?? 0;
  const windowActivity = state.control?.activity ?? 0;
  const finish = async result => {
    state.status = result.status;
    if (result.status === 'verified') delete state.scopeRequest;
    state.stopReason = result.status === 'verified' ? 'verified' : result.stopReason ?? state.stopReason;
    const continuation = session?.control.decision({ complete: result.status === 'verified', cancelled: result.status === 'cancelled' })
      ?? { action: result.status === 'verified' ? 'complete' : 'pause', reasonCode: result.error?.code ?? 'NO_HOST_CONTINUATION_DECISION' };
    if (result.error && ['TECHNICAL_CONNECTION_REQUIRED', 'TECHNICAL_CONFIGURATION_ERROR'].includes(result.error.code)) continuation.action = 'pause';
    if (result.stopReason === 'model-finished' && continuation.action !== 'pause' && (state.control?.activity ?? 0) === windowActivity && !state.coordinationPending) {
      continuation.action = 'pause'; continuation.reasonCode = result.error?.code ?? 'MODEL_NO_ACTION';
    }
    return finishAdaptationBusinessResult({ state, session, result, coverage, windowMaterial, continuation, persist, onProgress });
  };
  let session, transport;
  let completedSteps = 0;
  try {
    signal?.throwIfAborted();
    await mkdir(workspaceDir, { recursive: true });
    const recipeEngine = /^(?:unknown|识别中|待识别|未知|)$/i.test(project.engine ?? '') ? undefined : project.engine;
    const recheck = incrementalRecheckContext(project.adaptationRequest);
    let restored = [];
    if (verifyCoverage && (coverage?.unknownClusters?.length || coverage?.resources?.some(item => item.reviewKind === 'resource-file')
        || coverage?.classifiedCandidates?.some(item => item.kind === 'script_display_expression_candidate')) && typeof lab.listCoverageDecisions === 'function') {
      const cached = await lab.listCoverageDecisions({ projectId: project.id, workDir: workspaceDir });
      if (cached.length) {
        coverage = await verifyCoverage({ units: [], coverageDecisions: [...cached, ...(state.coverageDecisions ?? [])] });
        state.coverageDecisions = coverage.coverageDecisions ?? [];
        if (!coverage.needsAdaptation && !adapterPending(coverage) && !hasOpenFindings(state.workItems, assignment?.files) && !failure?.repairBundle && !recheck) return finish({ status: 'verified', kind: 'coverage-review', reused: true, extractions: [], units: [], coverage });
      }
    }
    if (state.acceptedBatches?.length) {
      const permitted = new Set((await lab.listRecipes({ engine: recipeEngine, files: assignment?.files })).map(item => item.recipeId));
      for (const batch of state.acceptedBatches) {
        signal?.throwIfAborted();
        if (!permitted.has(batch.recipeId)) continue;
        try {
          const extraction = await lab.extractRecipe({ projectId: project.id, workDir: workspaceDir, recipeId: batch.recipeId, gameDir, workspaceDir: path.join(workspaceDir, 'restored', batch.recipeId), signal });
          restored = accumulateVerifiedExtractions(restored, [extraction]);
        } catch (error) { if (signal?.aborted) throw error; state.events.push({ at: stamp(), tool: 'restore_batch', recipeId: batch.recipeId, error: String(error.message).slice(0, 1000) }); }
      }
    }
    const checkedBatches = async extraction => verifyCoverage({ ...extraction, preview: true, units: accumulateVerifiedExtractions(restored, [extraction]).flatMap(item => item.units), coverageDecisions: state.coverageDecisions });
    if (restored.length && verifyCoverage) {
      coverage = await verifyCoverage({ units: restored.flatMap(item => item.units), coverageDecisions: state.coverageDecisions });
      if (!coverage.needsAdaptation && !adapterPending(coverage) && !hasOpenFindings(state.workItems, assignment?.files) && extractionRepairSatisfied(failure, state, restored) && (!recheck || restoredFinalRecheck(project, state, restored))) return finish({ status: 'verified', reused: true, extractions: restored, ...(restored.length === 1 ? { extraction: restored[0], binding: restored[0].binding } : {}), units: restored.flatMap(item => item.units), coverage });
    }
    const reused = failure?.repairBundle || recheck ? null : await lab.tryRecipes({ projectId: project.id, workDir: workspaceDir, gameDir, workspaceDir: verifyCoverage ? path.join(workspaceDir, 'reused') : workspaceDir, engine: recipeEngine, files: assignment?.files,
      preferredRecipeIds: [state.recipeId, state.partialRecipeId].filter(Boolean), skipRecipeIds: restored.map(item => item.binding?.recipeId), evaluateCoverage: verifyCoverage ? checkedBatches : undefined, signal });
    if (reused) {
      restored = accumulateVerifiedExtractions(restored, [reused]);
      const checkedCoverage = verifyCoverage ? await verifyCoverage({ ...reused, units: restored.flatMap(item => item.units), coverageDecisions: state.coverageDecisions }) : null;
      if (verifyCoverage && (!checkedCoverage || typeof checkedCoverage.needsAdaptation !== 'boolean')) throw new Error('主机覆盖检查需要返回明确的资源处理状态');
      if (!checkedCoverage?.needsAdaptation && !adapterPending(checkedCoverage) && !hasOpenFindings(state.workItems, assignment?.files)) {
        state.recipeId = reused.recipeId ?? reused.binding?.recipeId;
        return finish({ status: 'verified', reused: true, extractions: restored, ...(restored.length === 1 ? { extraction: restored[0], binding: restored[0].binding } : {}), units: restored.flatMap(item => item.units), recipe: { recipeId: state.recipeId }, coverage: checkedCoverage ?? reused.coverage, validation: reused.validation });
      }
      coverage = checkedCoverage;
      state.remainingCoverage = clean(coverageSummary(coverage));
      state.partialRecipeId = reused.recipeId ?? reused.binding?.recipeId;
      state.candidateId = reused.binding?.candidateId ?? state.candidateId;
      state.validationId = reused.binding?.validationId ?? state.validationId;
      state.validation = clean(reused.validation);
    }
    if (restored.length) state.acceptedBatches = restored.map(item => ({ recipeId: item.binding?.recipeId ?? item.recipeId, workspaceDir: item.workspaceDir, unitCount: item.units.length }));
    await persist(state);
    const trustedCatalog = typeof lab.listTools === 'function' ? await lab.listTools() : null;
    session = adaptationTools({ projectForModel, project, inventory, getExistingUnits, coverage, failure, lab, gameDir, readDir, readRoots, copySourceFiles, workspaceDir, state, signal, persist, onProgress, onLessons, onAcceptedBatch, research, maxAttempts, connection, secrets: [connection?.apiKey], verifyCoverage, assignment, initialExtractions: restored, requestScopeChange,
      requestContext, getSharedEvidence, controlLimits: { materialReviewSteps: maxNoProgressSteps, ...controlLimits },
      trustedToolNames: trustedCatalog?.map(tool => tool.name), trustedToolCatalog: trustedCatalog });
    const recovered = await session.control.restore();
    const capabilityRevision = (await lab.describeVerificationCapabilities?.())?.fingerprint;
    const capabilityChanged = Boolean(capabilityRevision && state.verificationCapabilityFingerprint && capabilityRevision !== state.verificationCapabilityFingerprint);
    if (capabilityRevision) state.verificationCapabilityFingerprint = capabilityRevision;
    state.controlEnvironmentRevision = recovered.environmentRevision;
    let restoredDecision = session.control.decision();
    const recoveryKey = requestContext?.controlGrantId ? `grant:${requestContext.controlGrantId}`
      : connectionChanged ? `connection:${connectionFingerprint}`
        : inherited?.transferred ? `scope:${hash(inheritStates.map(item => item.transferId))}`
          : capabilityChanged ? `capability:${capabilityRevision}`
            : recovered.environmentChanged ? `source:${recovered.environmentRevision}` : null;
    if (restoredDecision.action === 'pause' && !['PENDING_RECONCILIATION', 'BUDGET_EXHAUSTED'].includes(restoredDecision.reasonCode)
        && recoveryKey && !state.controlReviewsGranted?.[recoveryKey]) {
      (state.controlReviewsGranted ??= {})[recoveryKey] = true;
      await session.control.review({ action: 'replan', reasonCode: 'VERIFIED_ENVIRONMENT_CHANGE', recoveryAllowanceId: `recovery-${hash(recoveryKey)}` });
      restoredDecision = session.control.decision();
    }
    if (restoredDecision.action === 'pause') return finish({ status: 'needs-review',
      stopReason: restoredDecision.reasonCode, reason: '已恢复调查记录；当前阻碍尚未解除，未重复发送模型请求', coverage });
    await restoreObservationEvidence(state, workspaceDir);
    const prompt = JSON.stringify(clean({ task: '自主修复游戏提取与原生回写适配', ...recheck, project: { name: project.name, engine: project.engine }, assignment, failure: failureSummary(failure), resume: { stateId: state.id, candidateId: state.candidateId, validationId: state.validationId, attempts: state.attempts, stopReason: state.stopReason,
      evidenceFormat: '接续证据只列观察索引。evidenceId读取工具结果，inputEvidenceId读取完整工具参数；archived-observation只代表已存观察。使用read_evidence按字段与游标补读。' } }));
    const history = (state.conversation ?? []).flat();
    await session.prepareModelContext(history);
    const messages = session.modelMessages([{ role: 'user', content: prompt }, ...history]);
    if (messages.length > 1) messages.push({ role: 'user', content: '继续以上已完成工具步骤。本轮复用已读资源与保存候选，从尚未完成的适配、验证和配方提交接续。' });
    // Serialized once per run: every step of every window must send the identical system prefix so
    // the prompt cache prefix stays stable, while each parallel job keeps its own lessons text.
    let instructionsLocal;
    const operationGuide = engineOperations(project.engine, trustedCatalog ?? []);
    const stableInstructions = () => (instructionsLocal ??= `${adaptationInstructions(session.tools, { coverage, failure })}\n\n未交付发现可用manage_work_items保存和找回；read_evidence(action:search)按来源/工具/原文查历史回执。writer可直接调用，或用itemIds复用已保存selection。脚本批量发现可输出format:pinhao-investigation-findings-1的{findings:[{file,locator,selection,claim,sourceEvidenceRefs,consumerEvidenceRefs}]}，再import_artifact；主机核实原文及出处，不信脚本自报passed。普通读取、脚本退出、候选版本变化不是交付成果。\n\n当前引擎专用操作手册（已完整提供，仅此引擎；inspect_context可补读）：\n${renderEngineOperations(operationGuide)}`);
    const onStepStart = async ({ stepNumber = completedSteps } = {}) => {
      signal?.throwIfAborted();
      state.modelStep = { number: stepNumber + 1, phase: 'requesting', startedAt: stamp() };
      await session.event('model_step', { phase: 'requesting', step: stepNumber + 1 });
    };
    const onStepEnd = async step => {
      signal?.throwIfAborted();
      completedSteps++;
      rememberStep(state, step.response?.messages ?? step.responseMessages, clean);
      for (const part of step.content ?? []) if (part.type === 'tool-error') await session.recordModelToolError(part);
      state.modelStep = { ...state.modelStep, phase: 'complete', finishReason: step.finishReason };
      state.finishReason = step.finishReason;
      await session.control.step();
      const decision = session.control.decision({ complete: session.result()?.status === 'verified' });
      state.noProgressSteps = state.control.watch.stepsSinceMaterial;
      if (decision.action === 'replan') {
        state.strategyDirective = decision.reasonCode === 'REPEATED_EXPLORATION'
          ? `主机复盘：已连续 ${state.control.watch.explorationSteps} 个步骤包含工作区脚本探测，且没有产生候选、验证或覆盖进展。停止继续探测；立即依据已保存的读取证据调用 write_text_adapter、write_literal_adapter 或 write_python_adapter，并在保存后调用 validate_adapter；若真实阻碍无法继续，直接说明阻碍和已核对证据。`
          : `主机复盘：${decision.reasonCode}。已有发现及证据保留，先检查可尝试工作项${JSON.stringify(decision.itemIds)}，选择小目标交付或说明真实阻碍；无需重复读取相同资料。`;
        await session.control.review(decision);
      } else if (decision.action === 'pause') state.windowStop = { reason: decision.reasonCode, message: '本轮未形成新的可验证成果，调查及候选已保存，请查看具体阻碍后继续' };
      await session.event('model_step', { phase: 'complete', step: completedSteps, finishReason: step.finishReason, tools: step.toolCalls?.map(call => call.toolName), elapsedMs: step.performance?.stepTimeMs });
    };
    const windowInstructions = `${stableInstructions()}${assignment ? `\n本次负责资源：${JSON.stringify(assignment)}。适配器的 scope.files 使用本分工中的文件。` : ''}`;
    const prepareStep = ({ messages: current }) => {
      current = session.modelMessages(current);
      const groups = [];
      for (const message of current.slice(1)) {
        if (message.role === 'user' && typeof message.content === 'string' && (message.content.startsWith('主机已保存的接续证据：') || message.content.startsWith('本轮指令：') || message.content.startsWith('共享结论：'))) continue;
        if (message.role === 'tool' && groups.length && groups.at(-1)[0].role === 'assistant') groups.at(-1).push(modelContextMessage(message));
        else groups.push([modelContextMessage(message)]);
      }
      const evidence = JSON.stringify(clean({ candidateId: state.candidateId, validationId: state.validationId, acceptedBatches: state.acceptedBatches,
        workItems: session.control.workingSet(), control: { stepsSinceMaterial: state.control.watch.stepsSinceMaterial,
          stepsSinceAcceptedOrResolved: state.control.watch.stepsSinceAcceptedOrResolved },
        observations: session.modelObservationIndex(current) }));
      const shared = renderLessons(getLessons());
      const prefix = [current[0], { role: 'user', content: `主机已保存的接续证据：${evidence}` }, ...(shared ? [{ role: 'user', content: `共享结论：${shared}` }] : []), ...(state.strategyDirective ? [{ role: 'user', content: `本轮指令：${state.strategyDirective}` }] : [])];
      const recent = [];
      let remaining = 200000 - JSON.stringify(prefix).length - windowInstructions.length;
      if (remaining < 0) throw Object.assign(new Error('必要上下文超过当前消息容量，已保留调查成果'), { code: 'CONTEXT_CAPACITY_BLOCKED' });
      for (const group of groups.reverse()) {
        try {
          const projected = projectToolResultGroup(group, { maxCharacters: remaining });
          recent.unshift(...projected); remaining -= JSON.stringify(projected).length;
        } catch (error) { if (recent.length && error.code === 'CONTEXT_CAPACITY_BLOCKED') break; throw error; }
      }
      const messages = [...prefix, ...recent];
      if (JSON.stringify(messages).length + windowInstructions.length > 200000) throw Object.assign(new Error('最终模型消息组超过容量，完整证据已保留'), { code: 'CONTEXT_CAPACITY_BLOCKED' });
      return { instructions: projectForModel(windowInstructions), messages: projectForModel(messages) };
    };
    let generated, generateRound;
    if (generate) generateRound = currentMessages => abortable(() => {
      const prepared = prepareStep({ messages: currentMessages });
      return generate({ tools: session.tools, ...prepared, prepareStep, prompt: projectForModel(prompt), signal, maxSteps: maxSteps - completedSteps, onStepStart, onStepEnd });
    }, signal);
    else {
      if (!connection?.baseUrl || !connection?.model) throw Object.assign(new Error('请配置技术模型后继续适配'), { code: 'TECHNICAL_CONNECTION_REQUIRED' });
      transport = createTechnicalTransport({ projectForModel, directory: path.join(workspaceDir, 'request-artifacts'), contentDirectory: project.workspaceDir ? path.join(project.workspaceDir, 'request-content') : undefined, connection, secrets: [connection.apiKey], signal, requestTimeoutMs, diagnostics,
        requestContext,
        onModelPresented: value => session.control.modelPresented(value),
        onWait: ({ phase, retryAfterMs, until }) => onProgress({ status: state.status, phase,
          tool: phase === 'waiting-provider' ? '等待接口恢复' : 'model_step',
          reason: phase === 'waiting-provider' ? '接口要求稍后继续，当前进度已保留' : undefined, retryAfterMs, until }),
      });
      const provider = createOpenAICompatible({ name: 'technical-adaptation', baseURL: connection.baseUrl.replace(/\/+$/, ''), apiKey: connection.apiKey || undefined, fetch: transport.fetch });
      const agent = new ToolLoopAgent({ model: provider.chatModel(connection.model), tools: session.tools, instructions: windowInstructions, stopWhen: ({ steps }) => completedSteps >= maxSteps || steps.length >= maxSteps || session.done(), maxRetries: 0, toolCallConcurrency: 3,
        prepareStep,
      });
      generateRound = currentMessages => abortable(async () => {
        const response = await agent.stream({ messages: currentMessages, abortSignal: signal, onStepStart, onStepEnd, onError: () => {} });
        let reasoningCharacters = 0, textCharacters = 0, toolCalls = 0;
        for await (const part of response.stream) {
          if (part.type === 'error') throw part.error;
          if (part.type === 'abort') throw signal?.reason ?? transport.failure() ?? new Error('技术模型请求已中断，已保存进度');
          if (part.type === 'start-step') { reasoningCharacters = 0; textCharacters = 0; toolCalls = 0; }
          else if (part.type === 'reasoning-delta') reasoningCharacters += part.text.length;
          else if (part.type === 'text-delta') textCharacters += part.text.length;
          else if (part.type === 'tool-call') toolCalls++;
          else if (part.type === 'finish-step' && part.finishReason !== 'length' && reasoningCharacters && !textCharacters && !toolCalls) {
            throw Object.assign(new Error('技术模型仅返回推理过程，尚未给出工具操作或最终结果，已保存进度'), { code: 'MODEL_REASONING_ONLY' });
          }
        }
        return { finishReason: await response.finishReason };
      }, signal);
    }
    let currentMessages = messages;
    do {
      const beforeSteps = completedSteps;
      generated = await generateRound(currentMessages);
      await session.flush();
      const finishReason = generated?.finishReason ?? state.finishReason;
      if (completedSteps === beforeSteps) await session.control.step();
      if (finishReason !== 'length' || session.done()) break;
      if ((state.outputContinuations ?? 0) >= maxOutputContinuations || completedSteps >= maxSteps) {
        state.windowStop = { reason: 'output-truncated', message: '技术模型连续输出达到长度上限，本轮已停止并保存工具证据，下一轮可继续' };
        break;
      }
      state.outputContinuations = (state.outputContinuations ?? 0) + 1;
      await session.event('output_continuation', { phase: 'continuing', continuation: state.outputContinuations, finishReason });
      currentMessages = [{ role: 'user', content: prompt }, ...(state.conversation ?? []).flat(), { role: 'user', content: '上次输出达到长度上限。接续已保存工具证据，直接执行下一项工具；候选用 inspect_coverage 分页查看，明确显示项用 write_text_adapter 保存。每次输出聚焦一个可执行步骤。' }];
    } while (true);
    await session.flush();
    state.finishReason = generated?.finishReason ?? state.finishReason;
    if (session.result()) return finish(session.result());
    state.stopReason = state.coordinationPending ? 'scope-change' : state.windowStop?.reason ?? (completedSteps >= maxSteps ? 'step-limit' : 'model-finished');
    const reason = state.windowStop?.message ?? (state.stopReason === 'step-limit' ? '本轮技术步骤已完成，已保存工具证据，可接续剩余适配' : '技术模型已结束本轮，工具证据已保存，可接续适配与验证');
    return finish({ status: 'needs-review', reason, stopReason: state.stopReason, finishReason: state.finishReason, coverage: session.coverage() });
  } catch (error) {
    if (error.code === 'CONTEXT_CAPACITY_BLOCKED') await session?.recordContextBlock(error);
    await session?.close();
    if (error.hostFailure) throw error;
    if (signal?.aborted) { state.stopReason = 'cancelled'; return finish({ status: 'cancelled', reason: '技术任务已取消，已保存进度', coverage: session?.coverage() ?? coverage }); }
    const budgetError = adaptationBudgetError(error) ?? adaptationBudgetError(transport?.failure());
    if (budgetError) return finish({ status: 'needs-review', error: clean({ code: budgetError.code, message: budgetError.message }), coverage: session?.coverage() ?? coverage });
    if (transport?.failure()) error = transport.failure();
    const status = error.statusCode ?? error.status;
    let cause = error;
    for (let depth = 0; depth < 8 && cause?.cause; depth++) cause = cause.cause;
    if ([400, 401, 402, 403, 404, 405, 413, 422].includes(status)
        || /bad port|invalid (?:url|api.?key)|unsupported protocol|model.{0,40}(?:not found|does not exist)/i.test(String(error.message ?? ''))) {
      error = Object.assign(new Error(error.message), { code: 'TECHNICAL_CONFIGURATION_ERROR', status });
    }
    await session?.control.modelFailure(clean({ code: error.code ?? cause?.code ?? (status ? `HTTP_${status}` : error.name ?? 'ADAPTATION_FAILED'),
      message: String(error.message ?? error), status, causeCode: cause?.code, phase: state.modelStep?.phase }), connectionFingerprint);
    const failedDecision = session?.control.decision();
    if (failedDecision?.action === 'replan') await session.control.review(failedDecision);
    state.stopReason = error.code === 'TECHNICAL_REQUEST_TIMEOUT' ? 'request-timeout' : 'error';
    state.error = clean({ code: error.code ?? 'ADAPTATION_FAILED', message: String(error.message ?? error).slice(0, 4000) });
    return finish({ status: 'failed', error: state.error, stopReason: state.stopReason, coverage: session?.coverage() ?? coverage });
  } finally {
    if (signal?.aborted) await lab.settleWorkspaceRuns?.({ projectId: project.id, workDir: workspaceDir, cancelled: true });
    if (transport) { state.requestArtifacts = [...(state.requestArtifacts ?? []), ...await transport.flush()]; await persist(state); }
  }
}
