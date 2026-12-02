import { randomUUID } from 'node:crypto';
import { sha256 } from '../../exchange/index.mjs';
import { isTransientRequestFailure } from '../request-recovery.mjs';
import { groupReviewDiagnostics } from '../../technical/review-diagnostics.mjs';
import { modelConnectionIdentityFields } from '../model-reasoning.mjs';
import { now } from './project-state.mjs';

export const textStructureFailure = error => error?.category === 'response_structure' || ['INVALID_RESPONSE', 'INVALID_REVIEW'].includes(error?.code);

export const storageFailure = error => error?.storageFailure || ['ACCEPTANCE_STORAGE_FAILED', 'LOG_WRITE_FAILED', 'DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY'].includes(error?.code)
  || /no space left|not enough (?:disk )?space|disk (?:is )?full|WinError 112/i.test(error?.message ?? '');
export const hostFailure = error => Boolean(error?.hostFailure || storageFailure(error)
  || ['INTEGRATION_PENDING', 'ACCEPTANCE_RECEIPT_CONFLICT'].includes(error?.code));
export const storageFailureMessage = '无法写入工作文件。请检查文件占用、工作磁盘空间和写入权限后继续。';
// 这几类错误重试没有收益：超时要真等满超时，截断要真花掉输出预算。它们的重试上限是 1 次；
// 只有「模型返回了但不合协议」这类很快的失败才值得用完整个窗口。
const fastFailCodes = Object.freeze(['MODEL_OUTPUT_TRUNCATED', 'READ_NO_PROGRESS', 'ETIMEDOUT', 'TECHNICAL_REQUEST_TIMEOUT', 'MODEL_REASONING_ONLY']);
export const stopsTextWindow = error => fastFailCodes.includes(asError(error).code)
  || error?.name === 'TimeoutError' || /timed? ?out|timeout/i.test(error?.message ?? '');
export const isTextRepairFailure = error => textStructureFailure(error) && !asError(error).global && !stopsTextWindow(error);

export const textStopError = (code, message, stopReason) => Object.assign(new Error(message), { code, stopReason });
export const durableTextStop = error => ['TEXT_REQUEST_BUDGET_STOP', 'TEXT_REQUEST_AWAITING', 'TEXT_SEND_NOT_WRITTEN', 'TEXT_READING_STOP', 'TEXT_RECOVERY_STOP'].includes(error?.code);
export const requiresBudgetReconfiguration = reason => ['unbounded-output', 'unverified-input-bound', 'unverified-pricing', 'unverified-transport'].includes(reason);
export const textCapacityFailure = error => {
  if (!['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(error?.code)) return;
  const values = Object.fromEntries(['estimatedInputTokens', 'estimatedOutputTokens', 'estimatedFullOutputTokens', 'reasoningReserve']
    .filter(key => Number.isFinite(error[key]) && error[key] >= 0).map(key => [key, error[key]]));
  const limits = error.capacity ?? error;
  const capacity = Object.fromEntries(['contextWindow', 'maxOutputTokens']
    .filter(key => Number.isSafeInteger(limits[key]) && limits[key] > 0).map(key => [key, limits[key]]));
  const source = limits.source ?? error.capacitySource;
  const capacitySource = source && Object.fromEntries(['contextWindow', 'maxOutputTokens']
    .filter(key => ['configured', 'conservative-default'].includes(source[key])).map(key => [key, source[key]]));
  return { code: error.code, ...values, capacity,
    ...(capacitySource && Object.keys(capacitySource).length ? { capacitySource } : {}),
    reasons: (error.reasons ?? (values.estimatedInputTokens + capacity.maxOutputTokens > capacity.contextWindow ? ['input-context'] : []))
      .filter(reason => ['input-context', 'complete-output'].includes(reason)),
    unitIds: Array.isArray(error.unitIds) ? error.unitIds.filter(id => typeof id === 'string') : [],
    fetchStarted: error.fetchStarted === true,
    transportRequests: Number.isSafeInteger(error.transportRequests) && error.transportRequests >= 0 ? error.transportRequests : 0 };
};

export const asError = (error) => {
  let code = error?.code ?? '';
  let status = error?.statusCode ?? error?.status;
  for (let cause = error?.cause; cause; cause = cause.cause) { status ||= cause.statusCode ?? cause.status; code ||= cause.code ?? ''; }
  const unavailable = ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EACCES', 'ABORT_ERR', 'ERR_MODULE_NOT_FOUND'].includes(code) || /fetch failed|network|timed? ?out|terminated|response stream ended without a finish reason|cannot connect to API|API key is missing|model.*not found/i.test(error?.message ?? '');
  return { status, code, global: isTransientRequestFailure(error) || [401, 402, 403].includes(status) || status >= 500 || unavailable };
};

// Structured evidence lives next to the human string so the UI keeps reading lastError/error unchanged.
export const failureDetails = (error, record = {}) => {
  const info = asError(error);
  const capacityFailure = textCapacityFailure(error);
  const usage = record.usage ? Object.fromEntries(['inputTokens', 'outputTokens', 'totalTokens'].filter((key) => Number.isFinite(record.usage[key])).map((key) => [key, record.usage[key]])) : undefined;
  const category = error?.category ?? record.category ?? (textStructureFailure(error) ? 'response_structure' : record.status === 'cancelled' ? 'cancelled' : undefined);
  return { ...(info.code ? { code: info.code } : {}), ...(info.status ? { httpStatus: info.status } : {}),
    ...(category ? { category } : {}), ...(record.finishReason ? { finishReason: record.finishReason } : {}),
    ...(record.elapsedMs !== undefined ? { elapsedMs: record.elapsedMs } : {}), ...(record.requestId ? { requestId: record.requestId } : {}),
    ...(usage && Object.keys(usage).length ? { usage } : {}),
    ...(capacityFailure ? { capacityFailure } : {}), at: now() };
};

export function createServiceIssues({ projectState, connections, recoveryFor, emit, errorMessage }) {
  const { store, requiredProject, updateProject } = projectState;
  const { getSettings } = connections;

  const addIssue = (projectId, category, message, unitId, severity = 'warning', details) => {
    const existing = store.findIssue(projectId, { category, message, unitId, taskId: details?.taskId });
    if (existing) {
      const refreshCapacity = category === 'text-capacity' && details?.capacityFailure
        && sha256(existing.capacityFailure ?? null) !== sha256(details.capacityFailure);
      if (existing.resolvedAt || refreshCapacity) {
        store.put('issues', { ...existing, ...(refreshCapacity ? { capacityFailure: details.capacityFailure } : {}),
          resolvedAt: undefined, createdAt: now() }, projectId); emit();
      }
      return existing;
    }
    const issue = { id: randomUUID(), category, message, severity, createdAt: now(), ...(unitId ? { unitId } : {}), ...(details ?? {}) };
    store.put('issues', issue, projectId); emit(); return issue;
  };
  const resolveIssues = (projectId, categories, unitIds) => {
    for (const issue of store.openIssuesByCategory(projectId, categories, unitIds)) store.put('issues', { ...issue, resolvedAt: now() }, projectId);
  };
  // Only the failures that belong to the batch which just succeeded become resolved; older evidence stays visible.
  const resolveTaskIssues = (projectId, taskId) => {
    if (!taskId) return;
    for (const issue of store.all('issues', projectId)) if (!issue.resolvedAt && issue.taskId === taskId) store.put('issues', { ...issue, resolvedAt: now() }, projectId);
  };
  // A unit that keeps failing local validation records how often it was skipped for the same revision and role.
  const skipKeyFor = (projectId, unit, role) => {
    const project = requiredProject(projectId);
    const connection = project.status === 'running' ? project.runConfig?.connections?.[role]
      : undefined;
    const connectionRole = role === 'proofreading' ? 'translation' : role;
    const selected = connection ?? (getSettings().roles[connectionRole]?.useShared ? getSettings().connection : getSettings().roles[connectionRole]?.connection);
    return sha256([role ?? '', unit.revision, unit.sourceHash, project.nameGlossary?.hash,
      project.status === 'running' ? project.runConfig?.targetLanguage : getSettings().targetLanguage,
      selected?.baseUrl, selected?.model, selected?.keyCipher, ...modelConnectionIdentityFields(selected)]);
  };
  const skipCycle = (projectId, unit, role) => {
    const key = skipKeyFor(projectId, unit, role);
    return { skipRole: role, skipKey: key, skipCount: unit.skipKey === key ? (unit.skipCount ?? 0) + 1 : 1 };
  };
  const skipRecord = (projectId, unit, role) => ({ status: 'skipped', ...skipCycle(projectId, unit, role) });
  function reviewMessage(diagnostics) {
    const counts = diagnostics.summary, parts = [];
    if (counts.nativeReviewObjects) parts.push(`${counts.nativeReviewResources} 个资源中的 ${counts.nativeReviewObjects} 个原生组件等待检查文字字段，可点击“提取剩余文字”继续`);
    if (diagnostics.extractionIssues.length) parts.push(`${diagnostics.extractionIssues.length} 项资源提取检查等待处理`);
    if (counts.presentationItems) parts.push(`${counts.presentationItems} 项字体或排版记录已保存`);
    return parts.join('；');
  }
  function updateReviewIssue(id, diagnostics) {
    const message = reviewMessage(diagnostics);
    resolveIssues(id, ['technical-review']);
    if (message) addIssue(id, 'technical-review', message, undefined, 'info');
  }
  function reportExtractionIssues(projectId, extraction) {
    updateReviewIssue(projectId, groupReviewDiagnostics(extraction.reviewItems ?? []));
    if (extraction.images?.length) addIssue(projectId, 'image-text', getSettings().processImages ? `记录 ${extraction.images.length} 项图片候选；开始制作后识别界面文字，可重绘区域进入文字工作台。` : `保留 ${extraction.images.length} 项图片候选。`, undefined, 'info');
  }

  function pauseAfterTextResponses(task, error) {
    const state = recoveryFor(task.projectId);
    const info = asError(error);
    let stage = '文字结果需要检查', lastError = errorMessage(error);
    if (durableTextStop(error)) {
      stage = { TEXT_REQUEST_BUDGET_STOP: '文字请求预算已停止', TEXT_REQUEST_AWAITING: '等待核对已发文字请求', TEXT_SEND_NOT_WRITTEN: '请检查网络连接或证书', TEXT_READING_STOP: '补查没有新材料', TEXT_RECOVERY_STOP: '文字任务等待继续' }[error.code];
    } else if (storageFailure(error)) {
      stage = '工作文件或磁盘需要处理'; lastError = storageFailureMessage;
    } else if (hostFailure(error)) {
      stage = '工作记录需要处理';
    } else if (textStructureFailure(error)) {
      stage = '模型回复待修正';
      lastError = '模型回复未通过文字检查。现有成果已保留，未完成文字可继续处理。';
    } else if (['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(info.code)) {
      stage = '模型容量需要调整';
      lastError = '本次文字超出模型可处理容量。现有成果已保留，请检查模型容量设置后继续。';
    } else if (['MODEL_OUTPUT_TRUNCATED', 'MODEL_EMPTY_RESPONSE', 'MODEL_REASONING_ONLY'].includes(info.code)) {
      stage = '模型回复未完成';
      lastError = '模型未返回完整的文字结果。现有成果已保留，未完成文字可继续处理。';
    } else if (info.code === 'MODEL_REFUSAL') {
      stage = '模型未接受本次文字任务';
      lastError = '模型未接受本次文字任务。现有成果已保留，请检查模型后继续。';
    } else if (isTransientRequestFailure(error)) {
      stage = '接口暂未恢复，稍后继续';
    } else if ([401, 402, 403].includes(info.status)) {
      stage = '模型服务需要处理';
      lastError = '模型服务拒绝了请求。请检查密钥、账户额度和模型权限后继续。';
    }
    state.pause ??= { stage, lastError,
      lastFailure: { taskId: task.id, ...failureDetails(error, task.requestHistory?.at(-1)) } };
    // Stop unpaid admission only. Already sent transports retain their original user signal.
    state.controller.abort(Object.assign(new Error('正在保存其余任务结果'), { code: 'TEXT_RECOVERY_DRAIN' }));
    updateProject(task.projectId, { stage: '正在保存其余任务结果', lastError: state.pause.lastError });
  }

  return {
    addIssue, resolveIssues, resolveTaskIssues, skipKeyFor, skipCycle, skipRecord, updateReviewIssue,
    reportExtractionIssues, pauseAfterTextResponses,
  };
}
