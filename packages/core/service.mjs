import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, stat, readFile, writeFile, readdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { createStore } from './workspace-store.mjs';
import { createAdaptationBudget, recoverAdaptationBudget } from './adaptation-budget.mjs';
import { createAcceptanceLedger, persistAcceptedBatch, readAcceptedBatch, discoverAcceptedBatches } from './accepted-batches.mjs';
import { createLogStorageBudget } from './log-storage-budget.mjs';
import { PROJECT_LAYOUT, createProjectWorkspace, createProductDirectory, releaseProductDirectory, ownsProjectWorkspace } from './project-layout.mjs';
import { taskPrompt, rebindTextPrompt, repairTextPrompt, sdkProvider, receiveTextResponse, PROMPT_VERSION, configureRequestSlots, compactEvidenceHistory, normalizeFragmentTranslation, assertFormatSlotsPreserved, normalizeTextRequestBudget, normalizeVerifiedBilling } from './provider.mjs';
import { createTextWire } from './text-wire.mjs';
import { createPendingReferenceSelector } from './text-references.mjs';
import { sha256, validateTranslation, writePackage, readPackage, threeWay } from '../exchange/index.mjs';
import { activeWolfDecision, bindWolfRejections, wolfFailure } from './wolf-export.mjs';
import { scanTerminology, trackTerminology, terminologyUpdates, terminologyHints, terminologyReviewStamp, relevantGlossary, glossaryConflicts, incrementalTerminologyCandidates,
  lockedNameMismatches, lockedNameReviewStamp, samplingTerminologyRiskIds } from './glossary.mjs';
import { inspectArtifact, removeArtifact, managedBuildOwner } from './artifacts.mjs';
import { createRecollectionManager } from './recollection.mjs';
import { createAdaptiveWorker, createAdaptationSource, registerSupplement, prepareSupplement, readSupplementManifest, applySupplementalText } from './adaptive-worker.mjs';
import { planAdaptationJobs, runAdaptationPool, scopeAdaptationCoverage } from '../technical/adaptation-pool.mjs';
import { resourcePrefilterReason } from '../technical/resource-routing.mjs';
import { findCheckpointFile } from '../technical/adaptation/checkpoint-files.mjs';
import { createCoverageBatcher } from '../technical/coverage-batcher.mjs';
import { readJson as readAdapterRecord, checkedPath as checkedAdapterPath, independentRoot } from '../technical/adaptation/paths.mjs';
import { createDisplaySourceResolver } from '../technical/adaptation/source-origins.mjs';
import { selectSupplementalUnits, adaptationUnitLocationKey } from './adaptation-results.mjs';
import { createNativeTools, nativeWorkbenchIdentity, passedNativeRoundtrip } from './native-tools.mjs';
import { lcfFamily, checkLcfEngine, lcfFields, explicitLcfEngine, matchesLcfMode, frozenLcfMode, hasLcfSupplements } from './lcf-version.mjs';
import { nativeWorkerError, isNativeDependencyFailure, registerNativeFailure } from '../technical/adaptation/native-failure.mjs';
import { createTaskIndex } from './task-index.mjs';
import { packRequestBatches, iterateRequestBatches, preparedRequestBatch, collectRequestReferences, createRequestReferenceSelector, createReviewQuestionReader, requestPromptCharacters, REQUEST_BATCH_LIMITS } from './request-batches.mjs';
import { createRecordCheckpoint } from './request-checkpoint.mjs';
import { reconcileCandidates } from './result-acceptance.mjs';
import { providerFailure, createRequestCooldown, isTransientRequestFailure } from './request-recovery.mjs';
import { outputManifest, verifyOutput } from './output-manifest.mjs';
import { retainBuildArtifacts } from './build-repair.mjs';
import { estimateProgress, progressLine, translationTaskCredit } from './progress.mjs';
import { buildCompletionReport, completionReportText } from './completion-report.mjs';
import { createDependencySnapshot, dependencyHash, dependenciesFresh, retainDependencySnapshot, createSemanticState, createSemanticContext, freshSemanticPreparation, publishSemanticDecisions, createReadReceipt, provenButtonEquivalence, buttonReuseInput, buttonReuseInputMatches } from './semantic-state.mjs';
import { findMissingClueFiles } from './missing-clues.mjs';
import { isAutomationProtected, materializePartialReviewResponse } from './review-contract.mjs';
import { textRequestLimits, assertTextRequestCapacity } from './text-capacity.mjs';
import { prepareEvidencePages, projectEvidenceReplies } from './semantic-tools.mjs';
import { createReviewRound, prepareReviewTransport, refreshReviewRound, reviewScopes, reviewView, reviewScopeVersion, currentReviewTasks,
  reviewStageComplete, reviewRoundProgress, savedSceneReviewUnits, reviewGlossary, reviewResolutionScopes, reviewOutcome, changedReviewIds,
  isReviewCovered } from './review-round.mjs';
import { buildStoryContext, storyMaterialEntrypoints } from '../exchange/story.mjs';
import { createRequestArtifact, readUnfinishedTextArtifact, textRequestBindingHash, loadTextRequestLedger } from './request-artifacts.mjs';
import { REVIEW_DIAGNOSTICS_VERSION, groupReviewDiagnostics, describeRemainingCoverage, markCoverageStale } from '../technical/review-diagnostics.mjs';
import { applyModelReasoning, reasoningPreference } from './model-reasoning.mjs';

const now = () => new Date().toISOString();
const roles = ['technical', 'translation', 'proofreading'];
const defaultConnection = () => ({ baseUrl: 'https://api.openai.com/v1', model: '', hasKey: false });
const connectionCapacity = connection => Object.fromEntries(['contextWindow', 'maxOutputTokens'].flatMap(key => {
  const value = connection?.[key];
  if (value == null || value === '') return [];
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('模型上下文与最大输出需要填写正整数，留空使用程序默认容量');
  return [[key, value]];
}));
// Local validation asks for one vocabulary edit; three failures mean the text, not the request, must change.
const skipRetryLimit = 3;
// Retry format repairs, not another full timeout with identical input.
const textWindowLimit = 3;
const textStructureFailure = error => error?.category === 'response_structure' || ['INVALID_RESPONSE', 'INVALID_REVIEW'].includes(error?.code);
// Fragment boundaries and runtime format slots are part of the native display contract.
const validateTextTranslation = (unit, translation, options) => {
  const normalized = normalizeFragmentTranslation(unit, translation);
  validateTranslation(unit, normalized, options);
  assertFormatSlotsPreserved(unit, normalized);
  return normalized;
};
// Legacy receiving/failed checkpoints predate terminal admission and are not replay evidence.
const verifiedCandidates = task => (task.candidateRecords ?? []).filter(record => record.terminalValidated
  || task.requestHistory?.some(request => request.id === record.requestId && request.status === 'received'));
const storageFailure = error => error?.storageFailure || ['ACCEPTANCE_STORAGE_FAILED', 'LOG_WRITE_FAILED', 'DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY'].includes(error?.code)
  || /no space left|not enough (?:disk )?space|disk (?:is )?full|WinError 112/i.test(error?.message ?? '');
const hostFailure = error => Boolean(error?.hostFailure || storageFailure(error)
  || ['INTEGRATION_PENDING', 'ACCEPTANCE_RECEIPT_CONFLICT'].includes(error?.code));
const storageFailureMessage = '无法写入工作文件。请检查文件占用、工作磁盘空间和写入权限后继续。';
// 这几类错误重试没有收益：超时要真等满超时，截断要真花掉输出预算。它们的重试上限是 1 次；
// 只有「模型返回了但不合协议」这类很快的失败才值得用完整个窗口。
const fastFailCodes = Object.freeze(['MODEL_OUTPUT_TRUNCATED', 'READ_NO_PROGRESS', 'ETIMEDOUT', 'TECHNICAL_REQUEST_TIMEOUT', 'MODEL_REASONING_ONLY']);
const stopsTextWindow = error => fastFailCodes.includes(asError(error).code)
  || error?.name === 'TimeoutError' || /timed? ?out|timeout/i.test(error?.message ?? '');
const windowStopMessage = remaining => `技术适配测试预算已用完，剩余 ${remaining} 项资源未解决。请明确追加测试预算后继续。`;
const menuReviewPercent = value => Number.isInteger(value) && value >= 1 && value <= 100 ? value : 0;
export const defaultSettings = (targetLanguage = 'zh-Hans') => ({ connection: defaultConnection(), roles: Object.fromEntries(roles.map((role) => [role, { useShared: true, connection: defaultConnection() }])), concurrency: 3, pauseOnLocalFailure: false, processImages: false, proofreading: true, lowRiskMenuReviewPercent: 0, targetLanguage, fontPath: '', textRequestBudget: normalizeTextRequestBudget() });
const capabilityFallback = [
  ['mv', 'RPG Maker MV', true], ['mz', 'RPG Maker MZ', true], ['vxace', 'RPG Maker VX Ace', true],
  ['vx', 'RPG Maker VX', true], ['xp', 'RPG Maker XP', true], ['rpg2000', 'RPG Maker 2000/2003', false], ['wolf', 'WOLF RPG Editor', false],
].map(([id, name, supported]) => ({ id, name, extract: supported, build: supported, assist: false, detail: supported ? '原生文本提取与独立副本构建' : '待接入原生适配器' }));
const clone = (value) => structuredClone(value);
const isTextTask = task => ['translation', 'proofreading'].includes(task.role) && !['glossary', 'glossary-repair'].includes(task.kind);
const pendingTranslation = unit => unit.status === 'pending' && !isAutomationProtected(unit);
const automaticReview = mode => !['proofreading', 'review-issues'].includes(mode);
const isReviewIssue = issue => !issue.resolvedAt && issue.unitId && ['review-evidence', 'text-question'].includes(issue.category);
const sampledCoverage = stamp => stamp?.kind === 'representative' || stamp?.kind === 'exempt';
function reviewNeeded(unit, mode, nameIds, issueIds, options) {
  if (isAutomationProtected(unit)) return false;
  if (unit.status === 'proofread') return automaticReview(mode) && nameIds.has(unit.id);
  return unit.status === 'translated' && (nameIds.has(unit.id) || issueIds.has(unit.id) || !isReviewCovered(unit, mode, options));
}
const acceptedTextIds = (task, candidates) => new Set([...(task.inheritedAcceptedUnitIds ?? []), ...translationTaskCredit(task).unitIds, ...candidates.keys()]);
const evidenceReceipt = ({ rawEvidence, relationships, blocks, reason, ...answer }) => answer;
const staleReading = { evidenceReplies: undefined, evidenceReferences: undefined, readingCheckpoint: undefined, pendingEvidencePage: undefined,
  readUnitIds: undefined, readMaterialHashes: undefined, readingNotes: undefined, storyReadingReceipts: undefined, readNoProgress: 0,
  localReadingReceipts: undefined, evidenceReadReceipts: undefined };
const readingState = task => Object.fromEntries(Object.keys(staleReading).map(key => [key, task[key]]));
const renewedReadingWindow = (task, selected) => task?.textStop?.code === 'TEXT_READING_STOP'
  && (task.connection?.baseUrl !== selected.baseUrl || task.connection?.model !== selected.model
    || (task.connection?.reasoning ?? 'auto') !== (selected.reasoning ?? 'auto'))
  ? { textStop: undefined, readNoProgress: 0 } : {};
const combineReceipts = (...lists) => [...new Map(lists.flat().map(receipt => [sha256(receipt), receipt])).values()];
const textStopError = (code, message, stopReason) => Object.assign(new Error(message), { code, stopReason });
const durableTextStop = error => ['TEXT_REQUEST_BUDGET_STOP', 'TEXT_REQUEST_AWAITING', 'TEXT_READING_STOP'].includes(error?.code);
const requiresBudgetReconfiguration = reason => ['unbounded-output', 'unverified-input-bound', 'unverified-pricing', 'unverified-transport'].includes(reason);
const textCapacityFailure = error => {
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
const modelNotes = (unit, notes) => typeof notes === 'string'
  && (['human', 'external'].includes(unit?.notesOrigin) || notes === '' && unit?.notes)
  ? unit.notes : notes;
const assistanceProjection = (project, installation) => {
  const capability = project.inventory?.capabilities;
  if (!installation) return typeof capability?.assist === 'boolean'
    ? { supported: capability.assist, modes: capability.assistModes ?? [], detail: capability.assistDetail } : undefined;
  if (['disabled', 'install_failed'].includes(installation.status) && typeof capability?.assist === 'boolean') {
    return { ...installation, supported: capability.assist, modes: capability.assist ? capability.assistModes ?? [] : [] };
  }
  return installation;
};
const publicSettings = (value) => {
  const settings = clone(value);
  for (const conn of [settings.connection, ...roles.map((r) => settings.roles[r].connection)]) {
    conn.hasKey = Boolean(conn.keyCipher);
    delete conn.keyCipher;
    delete conn.apiKey;
  }
  return settings;
};
const asError = (error) => {
  let code = error?.code ?? '';
  let status = error?.statusCode ?? error?.status;
  for (let cause = error?.cause; cause; cause = cause.cause) { status ||= cause.statusCode ?? cause.status; code ||= cause.code ?? ''; }
  const unavailable = ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EACCES', 'ABORT_ERR', 'ERR_MODULE_NOT_FOUND'].includes(code) || /fetch failed|network|timed? ?out|terminated|response stream ended without a finish reason|cannot connect to API|API key is missing|model.*not found/i.test(error?.message ?? '');
  return { status, code, global: isTransientRequestFailure(error) || [401, 402, 403].includes(status) || status >= 500 || unavailable };
};

function sceneKey(unit) {
  const context = unit.context ?? {};
  return JSON.stringify([context.file ?? context.map ?? '', context.event ?? '', context.page ?? '', context.scene ?? '']);
}

export function groupUnits(units) {
  const groups = new Map();
  for (const unit of units) {
    const c = unit.context ?? {};
    const key = c.syncGroup ? `sync:${c.syncGroup}` : c.file || c.map || c.event !== undefined || c.scene !== undefined || c.page !== undefined
      ? `scene:${sceneKey(unit)}` : `unit:${unit.id}`;
    const group = groups.get(key) ?? []; group.push(unit); groups.set(key, group);
  }
  return [...groups.values()];
}

function truncatedBatchLimit(task, requestedUnits, candidates) {
  const remaining = requestedUnits.filter(unit => !candidates.has(unit.id));
  if (!remaining.length) return;
  const groups = groupUnits(remaining).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
  // Retrying the same indivisible group cannot reduce the output required.
  if (groups.length === 1 && remaining.length === requestedUnits.length) return;
  return Math.max(1, Math.floor(Math.min(task.retryMaxUnits ?? requestedUnits.length, requestedUnits.length) / 2));
}

function retainTaskUnits(task, eligible, allUnits, indexes = {}) {
  const current = indexes.current ?? new Map(allUnits.map(unit => [unit.id, unit]));
  const available = indexes.available ?? new Map(eligible.map(unit => [unit.id, unit]));
  const matches = input => {
    if (indexes.reserved?.has(input.id)) return false;
    const unit = available.get(input.id);
    return unit && unit.revision === input.revision && unit.sourceHash === input.sourceHash;
  };
  const changedGroups = new Set(task.input.filter(input => !matches(input)).map(input => current.get(input.id)?.context?.syncGroup).filter(Boolean));
  return task.input.filter(matches).map(input => available.get(input.id)).filter(unit => !changedGroups.has(unit.context?.syncGroup));
}

function extractedUnit(projectId, raw) {
  const legacyId = raw.legacyId ?? raw.id;
  if (typeof legacyId !== 'string' || typeof raw.source !== 'string') throw new Error('适配器需要稳定 ID 与有效源文');
  return { id: `u-${sha256(`${projectId}:${legacyId}`).slice(0, 24)}`, legacyId, kind: raw.kind ?? 'text', source: raw.source,
    translation: typeof raw.translation === 'string' ? raw.translation : raw.source, notes: typeof raw.notes === 'string' ? raw.notes : '', tokens: raw.tokens ?? [],
    context: { ...(raw.file ? { file: raw.file } : {}), ...raw.context,
      ...(raw.locator ? { adaptationLocator: raw.locator, adaptationSourceHash: sha256(raw.rawSource ?? raw.source) } : {}),
      ...(raw.controls ? { controlFingerprint: sha256(raw.controls) } : {}), protectedControlSyntax: 'rpgmaker-v1' },
    sourceHash: sha256(raw.source), revision: 0, status: 'pending' };
}

function sameButtonProof(left, right) {
  return Boolean(left && right && left.groupKey === right.groupKey && left.evidenceVersion === right.evidenceVersion
    && left.sourceHash === right.sourceHash && sha256(left.locator) === sha256(right.locator));
}

function compactReviewItems(items) {
  const groups = groupReviewDiagnostics(items);
  return [...groups.nativeReviewIssues, ...groups.extractionIssues, ...groups.presentationItems,
    ...groups.nonTextReviewItems, ...groups.informationalItems];
}

const languageReviewStage = '已找到多语言文字表';

function extractionCoverageFailure(coverage, repairBundle) {
  if (!coverage.needsAdaptation && !(coverage.summary?.adapterCandidates > 0)) return;
  return { code: 'EXTRACTION_COVERAGE', message: coverage.needsAdaptation ? '资源覆盖记录发现显示文字缺口' : '资源覆盖记录发现需要外部适配器的显示文字',
    triggers: coverage.triggers, ...(repairBundle ? { repairBundle } : {}) };
}

function normalizeMissingClues(input) {
  if (input === undefined) return;
  const values = Array.isArray(input) ? input : [input];
  if (!values.length || values.length > 16) throw new Error('漏句线索须提供 1 至 16 条');
  const clues = new Set();
  for (const value of values) {
    if (typeof value !== 'string') throw new Error('每条漏句线索须为文字');
    const clue = value.trim();
    if (!clue || clue.length > 512) throw new Error('每条漏句线索去除首尾空白后长度须为 1 至 512');
    clues.add(clue);
  }
  return [...clues];
}

export function createRunScope(scopeUnitIds) {
  const ids = scopeUnitIds ? new Set(scopeUnitIds) : undefined;
  return unit => !ids || ids.has(unit.id);
}

/** Persistent domain service. Filesystem and model transports are injected by the desktop host. */
export async function createService({ dataDir, worker, secrets, provider = sdkProvider, adaptationProvider, adapterLab, displayVerifier, formatCapabilities, coverageScanner, scriptTools, imageTools, recollectionTools, runtimeVerifier, adaptationLimits = {}, defaultFontPath = '', defaultTargetLanguage = 'zh-Hans', deferCatalog = false, compactIssueDetails = false, onChanged = () => {} }) {
  if (!dataDir || typeof worker !== 'function') throw new Error('dataDir 和 worker 为必需参数');
  const technicalLimits = { maxHttpAttempts: adaptationLimits.maxHttpAttempts ?? null, maxWindows: adaptationLimits.maxWindows ?? null };
  for (const value of Object.values(technicalLimits)) if (value !== null && (!Number.isSafeInteger(value) || value < 1)) throw new Error('显式技术测试限额需要正整数');
  const enforceTechnicalLimits = Object.values(technicalLimits).some(value => value !== null);
  const adaptationWindowLimit = technicalLimits.maxWindows;
  await mkdir(dataDir, { recursive: true });
  const workspaceStore = createStore(dataDir);
  // Local writes are synchronous. unitVersion also invalidates views after an external database commit.
  const reviewWrites = new Map();
  let reviewWriteVersion = 0;
  const trackReviewWrite = (projectId, material) => {
    let writes = reviewWrites.get(projectId);
    if (!writes) { writes = new Map(); reviewWrites.set(projectId, writes); }
    writes.set(material, ++reviewWriteVersion);
  };
  const store = { ...workspaceStore,
    put(table, value, projectId) {
      const result = workspaceStore.put(table, value, projectId);
      if (table === 'issues' && projectId) trackReviewWrite(projectId, 'issues');
      return result;
    },
    putTask(projectId, task) {
      const result = workspaceStore.putTask(projectId, task);
      if (task.reviewRoundId && task.reviewStage) trackReviewWrite(projectId, task.reviewStage);
      return result;
    } };
  const diagnostics = await stat(path.join(dataDir, 'diagnostics.on')).then(info => info.isFile(), () => false);
  const projectSnapshots = new Map(), textSnapshots = new Map();
  const storyCache = new Map(), roundCache = new Map(), roundChecks = new Map(), lockedNameScans = new Map(), planning = new Map();
  const reviewViews = new WeakMap();
  const textSnapshot = id => {
    const version = store.unitVersion(id);
    let snapshot = textSnapshots.get(id);
    if (!snapshot || snapshot.version !== version) {
      let units, positions, structureVersion;
      const changed = snapshot && store.unitChangesSince(id, snapshot.version);
      if (changed) {
        positions = snapshot.positions ??= new Map(snapshot.units.map((unit, index) => [unit.id, index]));
        const updates = changed.map(key => [positions.get(key), store.unit(id, key)]);
        if (updates.every(([index, unit]) => index !== undefined && unit)) {
          units = snapshot.units.slice();
          if (updates.every(([index, unit]) => unit.sourceHash === snapshot.units[index].sourceHash && sha256(unit.context) === sha256(snapshot.units[index].context))) structureVersion = snapshot.structureVersion;
          for (const [index, unit] of updates) units[index] = unit;
        }
      }
      if (!units) { units = store.units(id); positions = undefined; }
      structureVersion ??= sha256(units.map(unit => [unit.id, unit.sourceHash, unit.context]));
      snapshot = { version, structureVersion, units, positions,
        get context() { return this.semanticContext ??= createSemanticContext(units); },
        get references() { return this.selector ??= createRequestReferenceSelector(units, { story: projectStory(id, units) }); } };
      textSnapshots.set(id, snapshot);
    }
    return snapshot;
  };
  let settings = store.one('settings', 'global') ?? { id: 'global', ...defaultSettings(defaultTargetLanguage), fontPath: defaultFontPath };
  if (!settings.targetLanguage?.trim()) settings.targetLanguage = defaultTargetLanguage;
  settings.textRequestBudget = normalizeTextRequestBudget(settings.textRequestBudget);
  settings.lowRiskMenuReviewPercent = menuReviewPercent(settings.lowRiskMenuReviewPercent);
  configureRequestSlots(settings.concurrency);
  let closed = false;
  let closing = false;
  let scheduled = false;
  const active = new Map();
  const taskSlotWaiters = new Set();
  const building = new Map();
  const preparing = new Map();
  const buildControllers = new Map();
  const operations = new Map();
  const cleaning = new Set();
  const refusals = new Map();
  const secretValues = new Set();
  const cooldown = createRequestCooldown();
  const textRecovery = new Map();
  const recoveryFor = projectId => {
    if (!textRecovery.has(projectId)) textRecovery.set(projectId, { controller: new AbortController() });
    return textRecovery.get(projectId);
  };
  const textPausePending = projectId => textRecovery.get(projectId)?.pause;
  const connectionKey = connection => sha256([connection.baseUrl, connection.model, connection.apiKey]);
  let engines = capabilityFallback;
  let nativeRevision = 'pinhao-native-pipeline-2';
  let nativeSourceRevision = nativeRevision, catalogAvailable = false;
  const applyNativeCatalog = catalog => {
    catalogAvailable = true;
    if (Array.isArray(catalog?.engines) && catalog.engines.length) engines = catalog.engines;
    if (typeof catalog?.nativeRevision === 'string' && catalog.nativeRevision) nativeSourceRevision = catalog.nativeRevision;
    nativeRevision = catalog?.dependencyHealth?.fingerprint ? sha256([nativeSourceRevision, catalog.dependencyHealth.fingerprint]) : nativeSourceRevision;
  };
  const updateCapability = (engine, capability, detail) => {
    if (!capability) return;
    engines = engines.map((item) => item.name === engine || item.name.endsWith(` ${engine}`) || (engine === 'WOLF' && item.id === 'wolf') ? { ...item, extract: Boolean(capability.extract), build: Boolean(capability.nativeBuild ?? capability.build), detail: detail ?? (capability.extract ? '原生提取、回写与独立成品输出' : '需要安装对应原生适配工具') } : item);
  };
  const nativeTools = createNativeTools({ worker, lcfProjectFor: id => id && requiredProject(id) });
  const reviewProject = ({ projectId, candidate }) => availableProject(projectId ?? candidate.executionContext?.projectId);
  const technicalReadRoots = project => [...new Set([project.imageReadRoot, path.resolve(project.gameDir, project.resourceRoot ?? '.'), ...(project.technicalSourceRoots ?? [])].filter(Boolean))];
  const sourceOriginsFor = async ({ input, roots, project = reviewProject(input) }) => {
    let sourceCopyPath;
    const technical = path.join(project.workspaceDir, 'technical');
    const relative = path.relative(technical, path.resolve(input.gameDir));
    const parts = relative.split(path.sep);
    if (parts.length === 2 && parts[0] !== '..' && parts[1] === 'source' && !path.isAbsolute(relative)) {
      sourceCopyPath = await checkedAdapterPath(technical, parts.join('/'));
    }
    return createDisplaySourceResolver({ projectId: project.id, roots, sourceCopyPath, allowedSourceRoots: technicalReadRoots(project) });
  };
  let lab;
  const getLab = async () => {
    lab ??= adapterLab ?? import('../technical/adaptation/adapter-lab.mjs').then(async module => module.createAdapterLab({
      dataDir: path.join(dataDir, 'technical-recipes'),
      workspaceFor: ({ projectId }) => availableProject(projectId).workspaceDir,
      trustedTools: nativeTools.trustedTools,
      nativeResultResolver: nativeTools.resolveNativeResult,
      nativeReviewResolver: nativeTools.resolveNativeReview,
      archiveResolver: nativeTools,
      formatCapabilities,
      runtimeVerifier,
      representationSourceFor: async input => {
        const project = reviewProject(input), roots = [...new Set([input.gameDir, ...technicalReadRoots(project)])];
        return { root: await (await sourceOriginsFor({ input, roots, project })).resolveRoot({ files: input.files ?? input.candidate.manifest.scope.files }),
          nativeManifestPath: project.inventory?.nativeManifestPath };
      },
      displayVerifier: displayVerifier ?? (await import('../technical/adaptation/display-review.mjs')).createDisplayVerifier({
        projectFor: reviewProject,
        connectionFor: input => connectionFor('technical', reviewProject(input).runConfig?.connections?.technical),
        readRootsFor: input => technicalReadRoots(reviewProject(input)),
        sourceResolverFor: sourceOriginsFor,
      }),
      execution: { ...worker.executionRuntime,
        reserveLogBytes: input => logStorage.reserve(input), settleLogBytes: input => logStorage.settle(input),
        authorize: async ({ projectId }) => Boolean(projectId && requiredProject(projectId).workspaceExecution?.granted) },
    }));
    const pending = lab;
    try { return await pending; }
    catch (error) { if (lab === pending) lab = undefined; throw error; }
  };
  const adaptiveWorker = createAdaptiveWorker({ nativeWorker: worker, getLab });
  const scanResources = coverageScanner ?? (async args => {
    const adapter = await getLab();
    const saved = await adapter.listCoverageDecisions?.({ projectId: args.projectId }) ?? [];
    const { workspaceDir: workspace, engine } = availableProject(args.projectId);
    // Scans enrich candidates with coordinates in their own read view. Keep the extractor's inventory reusable.
    const inventory = { ...args.inventory, dynamicCandidates: args.inventory?.dynamicCandidates?.map(item => ({ ...item })) };
    return (await import('../technical/coverage.mjs')).scanCoverage({ ...args, engine, inventory,
      readZipJsonMembers: input => nativeTools.readZipJsonMembers({ ...input, workDir: path.join(workspace, 'archive-discovery') }),
      scanCacheFile: args.scanCache === false ? undefined : path.join(workspace, 'coverage-index.json'),
      decisions: [...saved, ...(args.decisions ?? [])] });
  });
  const adaptResources = adaptationProvider ?? (async () => {
    throw Object.assign(new Error('技术运行环境未接入，请检查当前程序的 DSH 运行文件'), { code: 'DSH_RUNTIME_NOT_CONFIGURED' });
  });
  let scripts;
  const loadScripts = async () => {
    if (scriptTools === null) return null;
    scripts ??= scriptTools ?? await import('../technical/scripts.mjs');
    return scripts;
  };
  let images;
  const loadImages = async () => {
    if (imageTools === null) return null;
    images ??= imageTools ?? await import('../images/index.mjs');
    return images;
  };
  const emit = () => { if (!closed) onChanged(); };
  const requiredProject = id => {
    const version = store.rowVersion('projects', id);
    let snapshot = projectSnapshots.get(id);
    if (!snapshot || snapshot.version !== version) {
      const project = store.one('projects', id);
      if (!project) { projectSnapshots.delete(id); throw new Error('请从项目列表重新选择项目'); }
      snapshot = { version, project }; projectSnapshots.set(id, snapshot);
    }
    return snapshot.project;
  };
  const availableProject = id => {
    const project = requiredProject(id);
    if (project.unavailable) throw Object.assign(new Error(project.lastError), { code: 'PROJECT_LOCATION_UNAVAILABLE' });
    return project;
  };
  const projects = () => store.ids('projects').map(requiredProject);
  const updateProject = (id, patch) => {
    const changes = { ...patch, updatedAt: now() };
    if (changes.adaptationRequest?.id) {
      const previous = requiredProject(id).adaptationRequest;
      changes.adaptationRequest = { ...changes.adaptationRequest,
        ...(previous?.id !== changes.adaptationRequest.id ? { accountingVersion: 1 }
          : previous.accountingVersion ? { accountingVersion: previous.accountingVersion } : {}) };
    }
    const p = { ...requiredProject(id), ...changes };
    store.patchProject(id, changes); projectSnapshots.set(id, { version: store.rowVersion('projects', id), project: p });
    if (['paused', 'completed', 'failed', 'cancelled'].includes(patch.status)) textSnapshots.delete(id);
    emit(); return p;
  };
  const adaptationBudget = createAdaptationBudget({ readProject: requiredProject, patchProject: updateProject,
    transaction: (id, action) => store.transaction(id, action) });
  const logStorage = createLogStorageBudget({ readProject: requiredProject, patchProject: updateProject,
    transaction: (id, action) => store.transaction(id, action), maxRequestBytes: adaptationLimits.maxLogBytes ?? 512 * 1024 * 1024 });
  const budgetFor = project => adaptationBudget.forRequest(project.id, project.adaptationRequest.id,
    { limits: technicalLimits, enforceLimits: enforceTechnicalLimits,
      historyCoverage: project.adaptationRequest.accountingVersion === 1 ? 'complete' : 'partial' });
  const assertAdaptationAllowance = project => {
    if (!project.adaptationRequest || project.status === 'running') return;
    const accounting = budgetFor(project).snapshot();
    const carriedWindow = store.tasks(project.id).some(task => task.kind === 'adaptation' && task.admissionWindowId
      && project.adaptationAccounting?.[project.adaptationRequest.id]?.windows?.includes(task.admissionWindowId));
    if ((!accounting.canOpenWindow && !carriedWindow) || !accounting.canReserveHttp) throw Object.assign(new Error(
      '技术适配累计预算已用完，制作保持暂停；请明确追加预算后再继续'), { code: 'ADAPTATION_BUDGET_EXHAUSTED' });
  };
  const adaptationRetryContext = project => {
    const selected = settings.roles.technical.useShared ? settings.connection : settings.roles.technical.connection;
    return sha256(['adaptation-flow-4', nativeRevision, project.sourceFingerprint, project.verificationCapabilityFingerprint,
      selected.baseUrl, selected.model, selected.keyCipher, selected.contextWindow, selected.maxOutputTokens,
      ...Object.values(reasoningPreference(selected))]);
  };
  const refreshVerificationCapabilities = async project => {
    if (!project.adaptationRequest) return project;
    const descriptor = await (await getLab()).describeVerificationCapabilities?.();
    return descriptor?.fingerprint && descriptor.fingerprint !== project.verificationCapabilityFingerprint
      ? updateProject(project.id, { verificationCapabilityFingerprint: descriptor.fingerprint }) : project;
  };
  const errorMessage = (error) => {
    let message = error instanceof Error ? error.message : String(error);
    // Provider exceptions can echo request headers. A log never becomes a secret store.
    message = message.replace(/(?:Bearer\s+|sk-)[a-z0-9._-]+/ig, '[redacted]').replace(/(["']?(?:api.?key|authorization)["']?\s*[:=]\s*)[^,\n]+/ig, '$1[redacted]');
    for (const key of secretValues) if (key) message = message.split(key).join('[redacted]');
    return message.slice(0, 1800);
  };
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
  const discardArtifact = async (projectId, directory, owner) => {
    try {
      const result = await removeArtifact(directory, owner);
      if (!result.removed) addIssue(projectId, 'cache-cleanup', '临时目录含有链接，已保留，可在工作目录中查看。');
      return result;
    } catch (error) {
      addIssue(projectId, 'cache-cleanup', `临时目录暂时保留：${errorMessage(error)}`);
      return { removed: false, bytes: 0 };
    }
  };
  const pruneOldBuilds = async projectId => {
    const project = requiredProject(projectId), builds = store.all('builds', projectId);
    const result = { removed: 0, retained: 0, freedBytes: 0 };
    for (const build of builds.slice(0, -1)) {
      const owner = managedBuildOwner(project, build), relative = path.relative(project.gameDir, build.path);
      if (!owner || build.outputModified || !build.outputManifest?.hash
          || relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) { result.retained++; continue; }
      try {
        const protection = { protectSaves: true };
        if (!(await inspectArtifact(build.path, owner, protection)).eligible) { result.retained++; continue; }
        const proof = await verifyOutput(build.path, build.outputManifest);
        if (!proof.valid) { result.retained++; continue; }
        // A game can create a save while verification is reading the output.
        const cleaned = await removeArtifact(build.path, owner, protection);
        if (cleaned.removed) { store.removeBuild(projectId, build.id); result.removed++; result.freedBytes += cleaned.bytes; }
        else result.retained++;
      } catch { result.retained++; }
    }
    return result;
  };
  const resolveIssues = (projectId, categories, unitIds) => {
    for (const issue of store.openIssuesByCategory(projectId, categories, unitIds)) store.put('issues', { ...issue, resolvedAt: now() }, projectId);
  };
  // Only the failures that belong to the batch which just succeeded become resolved; older evidence stays visible.
  const resolveTaskIssues = (projectId, taskId) => {
    if (!taskId) return;
    for (const issue of store.all('issues', projectId)) if (!issue.resolvedAt && issue.taskId === taskId) store.put('issues', { ...issue, resolvedAt: now() }, projectId);
  };
  // Structured evidence lives next to the human string so the UI keeps reading lastError/error unchanged.
  const failureDetails = (error, record = {}) => {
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
  // A unit that keeps failing local validation records how often it was skipped for the same revision and role.
  const skipKeyFor = (projectId, unit, role) => {
    const project = requiredProject(projectId);
    const connection = project.status === 'running' ? project.runConfig?.connections?.[role]
      : undefined;
    const connectionRole = role === 'proofreading' ? 'translation' : role;
    const selected = connection ?? (settings.roles[connectionRole]?.useShared ? settings.connection : settings.roles[connectionRole]?.connection);
    return sha256([role ?? '', unit.revision, unit.sourceHash, project.nameGlossary?.hash,
      project.status === 'running' ? project.runConfig?.targetLanguage : settings.targetLanguage,
      selected?.baseUrl, selected?.model, selected?.keyCipher, ...Object.values(reasoningPreference(selected))]);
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
    if (extraction.images?.length) addIssue(projectId, 'image-text', settings.processImages ? `记录 ${extraction.images.length} 项图片候选；开始制作后识别界面文字，可重绘区域进入文字工作台。` : `保留 ${extraction.images.length} 项图片候选。`, undefined, 'info');
  }
  const summary = (project) => {
    const counts = store.counts(project.id);
    // "Handled" means the unit was processed, not that it was reviewed. `translated` and `proofread`
    // are mutually exclusive statuses (store.counts sums each separately), so adding them never
    // double counts. The old formula counted only proofread whenever the proofreading switch was on,
    // which reported 0 handled for a fully translated project whose review never committed.
    return { id: project.id, name: project.name, gameDir: project.gameDir, workspaceDir: project.workspaceDir, engine: project.engine,
      ...(project.engine === lcfFamily ? lcfFields(project) : {}),
      ...(project.rgssArchiveVersion === 3 ? { rgssArchiveVersion: 3 } : {}),
      status: project.status, stage: project.stage, runMode: project.runConfig?.mode ?? 'all', textVersion: store.unitVersion(project.id), total: counts.total, done: counts.translated + counts.proofread, translated: counts.translated, proofread: counts.proofread, needsEvidence: counts.needsEvidence ?? 0, pending: counts.total - counts.translated - counts.proofread - counts.skipped, skipped: counts.skipped, createdAt: project.createdAt, updatedAt: project.updatedAt, ...(project.lastError ? { lastError: project.lastError } : {}) };
  };
  const projectContext = id => {
    const project = requiredProject(id);
    return { ...summary(project), assistEnabled: project.assistEnabled !== false, builds: store.buildSummaries(id) };
  };
  const progressSnapshots = new Map();
  // 进度只接收 id 与有效显示状态；待核对不冒充已校对，调度仍使用原始终态。
  // 与 textSnapshot 同样按 unitVersion 做增量快照，只有真的动过的单元才用单行查询补齐。
  const progressUnits = id => {
    const version = store.unitVersion(id);
    const cached = progressSnapshots.get(id);
    if (cached?.version === version) return cached.units;
    let units, positions;
    const changed = cached ? store.unitChangesSince(id, cached.version) : null;
    if (changed) {
      units = cached.units.slice(); positions = cached.positions;
      for (const key of changed) {
        const position = positions.get(key), unit = position === undefined ? undefined : store.unitProgress(id, key);
        if (!unit) { units = undefined; break; }
        units[position] = { id: key, status: unit.status };
      }
    }
    if (!units) { units = store.unitProgress(id); positions = new Map(units.map((unit, position) => [unit.id, position])); }
    progressSnapshots.set(id, { version, units, positions });
    return units;
  };
  // skipped 在两个模块里口径相反（progress 算进 done，完整清单单列），模块本身不改，只在文本层补一句说明。
  const progressText = progress => {
    const line = progressLine(progress), skipped = progress?.phases?.skipped ?? 0;
    return skipped ? `${line} · 其中 ${skipped} 条已跳过` : line;
  };
  const progressFor = (id, tasks, { summaryOnly = false } = {}) => {
    const project = requiredProject(id);
    const estimated = estimateProgress(progressUnits(id), tasks, { taskStats: store.taskStats(id),
      phase: project.textRound?.phase, projectStatus: project.status, runMode: project.runConfig?.mode,
      proofreadingEnabled: project.runConfig?.proofreading ?? settings.proofreading });
    return { ...estimated, partial: false, line: progressText(estimated) };
  };
  // 完整清单要遍历全部单元与译文做术语检索（21k 单元实测 42 ms），只随构建返回，不进 detail()。
  const completionFor = (projectId, { units, glossary, builds }) => buildCompletionReport(units, {
    glossary: glossary?.entries ?? [], issues: store.all('issues', projectId), builds,
    targetLanguage: requiredProject(projectId).runConfig?.targetLanguage ?? requiredProject(projectId).targetLanguage ?? settings.targetLanguage });
  // 运行态投影：技术适配作业与翻译/校对任务合并成同一个形状，界面只读这一份，不再各自拼装。
  const runtimeFor = (project, tasks, { summaryOnly = false } = {}) => {
    const list = tasks ?? [];
    const { counts } = store.taskStats(project.id);
    const runtime = { active: active.size, limit: settings.concurrency,
      queued: counts.queued ?? 0, running: counts.running ?? 0, jobs: [] };
    if (summaryOnly) return runtime;
    const adaptation = (project.adaptationProgress?.jobs ?? [])
      .filter(job => job.status === 'running')
      .map(job => ({ id: job.id, role: 'technical', kind: 'adaptation',
        label: job.tool ?? '准备资源任务',
        resource: job.resource ?? job.files?.join('、') ?? undefined, phase: job.phase }));
    const text = list
      .filter(task => task.status === 'running' && task.role !== 'technical')
      .map(task => ({ id: task.id, role: task.role, kind: task.kind ?? 'text',
        label: `${task.role === 'proofreading' ? '校对' : '翻译'} · ${(task.input ?? task.unitIds ?? []).length} 条`,
        resource: undefined, phase: task.phase }));
    return { ...runtime, jobs: [...adaptation, ...text] };
  };
  const detail = (id, { summaryOnly = false } = {}) => {
    const project = requiredProject(id);
    const capability = project.inventory?.capabilities;
    const { total: issueCount, ...issueSummary } = store.issueSummary(id);
    const builds = (summaryOnly ? store.buildSummaries(id) : store.all('builds', id)).map(build => build.assistance
      ? { ...build, assistance: assistanceProjection(project, build.assistance) } : build);
    // 全量任务记录只读一次：进度的吞吐/ETA 与返回的 tasks 投影共用同一份，不再二次查库。
    const taskRecords = summaryOnly ? undefined : store.all('tasks', id);
    const taskView = summaryOnly ? store.taskSummaries(id) : undefined;
    const laneCounts = store.taskStats(id).lanes;
    const progress = progressFor(id, taskView?.tasks ?? taskRecords, { summaryOnly });
    const assistance = assistanceProjection(project, builds.at(-1)?.assistance);
    const adaptation = project.adaptationProgress?.blocked && project.adaptationRequest?.retryContext !== adaptationRetryContext(project)
      ? { ...project.adaptationProgress, blocked: false, retryable: true, retryContextChanged: true } : project.adaptationProgress;
    return { ...summary(project), assistEnabled: project.assistEnabled !== false, runtime: runtimeFor(project, taskView?.tasks ?? taskRecords, { summaryOnly }),
      reviewCoverage: store.counts(id, { reviewCoverage: true }).reviewCoverage,
      ...(project.wolfNative ? { sourceFingerprint: project.sourceFingerprint } : {}),
      ...(project.engine === lcfFamily ? { lcfSelectionRequired: Boolean(project.lcfSelectionRequired || project.lcfWorkbenchError),
        lcfNeedsNewProject: Boolean(project.lcfWorkbenchError) || hasLcfSupplements(project) } : {}),
      publication: { generation: project.publication?.generation ?? 0, ...(project.acceptance ?? {}),
        status: project.acceptance?.pendingIntegration ? 'pending-integration' : 'published',
        materialReady: Boolean(project.prepared && project.workbenchDir && !project.roundtripError && !project.acceptance?.pendingIntegration) },
      lanes: { adaptation: { status: laneCounts.adaptation.running ? 'running'
          : project.adaptationRequest && !project.adaptationDeferred ? project.status === 'running' ? 'queued'
            : project.status === 'ready' && project.stage === languageReviewStage ? 'ready' : 'paused' : 'idle' },
        text: { status: laneCounts.text.running ? 'running' : laneCounts.text.queued ? 'queued' : 'idle' },
        build: { status: building.has(id) ? 'running' : 'idle' } },
      adaptationPending: Boolean(project.adaptationRequest && !project.adaptationDeferred),
      workspaceExecution: project.workspaceExecution ?? { granted: false, mode: 'current-user' },
      reviewRound: project.textRound ? { id: project.textRound.id, stage: project.textRound.phase,
        total: project.textRound.targetCount, candidates: project.textRound.candidates ?? 0, progress: project.textRound.progress,
        ...(project.textRound.committedAt ? { committedAt: project.textRound.committedAt } : {}) } : undefined,
      adaptationAvailable: Boolean(project.adaptationRequest), adaptationDeferred: Boolean(project.adaptationDeferred),
      canContinueAvailableText: Boolean((project.prepared || project.nativePrepared) && store.hasUnits(id)),
      extractedTotal: project.nativeStage?.unitCount,
      ...(project.nativeDependencyFailure ? { nativeDependencyFailure: {
        code: project.nativeDependencyFailure.code, message: project.nativeDependencyFailure.message,
        ...(project.nativeDependencyFailure.diagnostic ? { diagnostic: project.nativeDependencyFailure.diagnostic } : {}),
        ...(project.nativeDependencyFailure.attemptId ? { attemptId: project.nativeDependencyFailure.attemptId } : {}),
      } } : {}),
      coverage: project.coverage ? summaryOnly
        ? Object.fromEntries(['format', 'summary', 'unitCount', 'sampledResources', 'truncated', 'needsAdaptation', 'triggers', 'completeness', 'runtime', 'structuralRecoveryWarnings', 'scannedAt', 'stale', 'addedUnitsSinceScan'].map(key => [key, project.coverage[key]]))
        : { ...project.coverage, resources: undefined, reviewItems: undefined, dynamicCandidates: undefined, imageCandidates: undefined }
        : undefined, adaptation, glossaryProgress: project.nameGlossary ? { total: project.nameGlossary.entries.length,
          completed: project.nameGlossary.entries.filter(entry => entry.status === 'confirmed').length,
          conflicts: project.nameGlossary.entries.filter(entry => entry.needsReview).length } : undefined,
      issueCount, issueSummary, issueVersion: store.issueVersion(id),
      ...(!summaryOnly && !compactIssueDetails ? { issues: store.all('issues', id) } : {}), builds, progress,
      ...(assistance ? { assistance } : {}),
      ...(taskView ? { taskTotal: taskView.total } : {}),
      tasks: taskView?.tasks ?? taskRecords.map(({ id, role, kind, status, unitIds, input, attempts, error, requestHistory, candidateRecords }) => ({ id, role, kind, status, unitIds, attempts,
        ...(['running', 'paused'].includes(status) && requestHistory?.length ? { progress: { receivedCharacters: requestHistory.at(-1).receivedCharacters ?? 0,
          textCharacters: requestHistory.at(-1).textCharacters, reasoningCharacters: requestHistory.at(-1).reasoningCharacters,
          checkpointed: candidateRecords?.length ?? 0, requested: unitIds.length || input.length } } : {}), ...(error ? { error } : {}) })) };
  };
  const commitUnit = (projectId, unit, patch, expectedRevision, { semanticIntent = false } = {}) => {
    const current = store.unit(projectId, unit.id);
    if (!current || current.revision !== expectedRevision) { const error = new Error(`文字已更新，请重新载入：${unit.id}`); error.code = 'REVISION_CONFLICT'; throw error; }
    const changed = semanticIntent || (patch.translation ?? current.translation) !== current.translation || (patch.notes ?? current.notes) !== current.notes;
    const next = Object.fromEntries(Object.entries({ ...current, ...patch, revision: current.revision + (changed ? 1 : 0) }).filter(([, value]) => value !== undefined));
    if (current.translationLanguage && patch.translation !== undefined && (semanticIntent || patch.translation !== current.translation)) {
      delete next.translationLanguage;
    }
    if (patch.translation !== undefined && patch.translation !== current.translation) {
      if (!Object.hasOwn(patch, 'termChoices')) delete next.termChoices;
      if (!Object.hasOwn(patch, 'terminologyNormalization')) delete next.terminologyNormalization;
      if (!Object.hasOwn(patch, 'terminologyReview')) delete next.terminologyReview;
    }
    store.putUnit(projectId, next);
    if (changed) store.addRevision(projectId, next);
    return next;
  };
  const configuredConnection = role => {
    const connectionRole = role === 'proofreading' ? 'translation' : role;
    return settings.roles[connectionRole].useShared ? settings.connection : settings.roles[connectionRole].connection;
  };
  const connectionFor = async (role, fixed) => {
    const selected = fixed ?? configuredConnection(role);
    const connection = { baseUrl: selected.baseUrl, model: selected.model, ...reasoningPreference(selected), ...connectionCapacity(selected),
      verifiedBilling: normalizeVerifiedBilling(selected) };
    if (!connection.model.trim()) throw new Error(role === 'technical' ? '请在模型设置中填写技术模型名称，或为技术 Agent 选择已配置的共享连接' : '请在设置中填写模型名称');
    const url = new URL(connection.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址需要 HTTP 或 HTTPS');
    if (selected.keyCipher) {
      if (!secrets?.decrypt) throw new Error('请重启工作台，恢复密钥保护服务后重试');
      connection.apiKey = await secrets.decrypt(selected.keyCipher);
      secretValues.add(connection.apiKey);
    }
    return connection;
  };
  const workerCall = async (command, args, signal) => {
    signal?.throwIfAborted();
    if (args.projectId && args.workspaceDir && args.compositeManifestRef === undefined && ['roundtrip', 'build', 'assemble'].includes(command)) {
      const current = requiredProject(args.projectId);
      if (current.workbenchDir === args.workspaceDir && current.publication?.compositeManifestRef) args = { ...args, compositeManifestRef: current.publication.compositeManifestRef };
    }
    const result = await adaptiveWorker(command, args, { signal });
    signal?.throwIfAborted();
    if (result?.ok === false) throw nativeWorkerError(result.error);
    const value = result?.ok === true && Object.hasOwn(result, 'result') ? result.result : result;
    if (command === 'roundtrip' && !passedNativeRoundtrip(value)
        || command === 'validate' && (value?.valid === false || value?.passed === false || value?.byteIdentical === false)) throw new Error(value.error?.message ?? '文字结构与原样回写检查待通过');
    return value;
  };
  const recollection = createRecollectionManager({ projectFor: projectContext, worker: workerCall, connectionFor: () => connectionFor('technical'), onChanged: emit, tools: recollectionTools, diagnostics });
  const buttonOptions = project => ({ projectId: project.id, sourceLanguage: project.sourceLanguage,
    targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage,
    glossary: project.nameGlossary, runId: project.runConfig?.runId, inScope: createRunScope(project.runConfig?.scopeUnitIds),
    preparation: project.semanticPreparation?.decisions.some(decision => decision.locked)
      ? freshSemanticPreparation(project.semanticPreparation, textSnapshot(project.id)) : undefined });
  function translationOwners(projectId, tasks, targetLanguage) {
    const owners = new Set();
    for (const task of tasks) {
      if (task.role !== 'translation' || task.kind || task.targetLanguage !== targetLanguage) continue;
      for (const input of task.input) {
        const current = store.unit(projectId, input.id);
        if (current?.status === 'pending' && current.revision === input.revision && current.sourceHash === input.sourceHash) owners.add(input.id);
      }
    }
    return owners;
  }
  const activeTranslations = projectId => store.tasks(projectId, { statuses: ['queued', 'running', 'paused'] });
  const buttonReuseReleased = (unit, options) => options.runId && unit?.buttonReuseFallback === options.runId;
  function releaseButtonTarget(projectId, unit, options, owners) {
    if (options.runId && unit && pendingTranslation(unit) && options.inScope(unit) && !owners.has(unit.id) && !buttonReuseReleased(unit, options)) {
      store.putUnit(projectId, { ...unit, buttonReuseFallback: options.runId });
    }
  }
  function freshButtonTarget(unit, input, sourceProof, options, owners) {
    const { proof: expectedProof, ...baseline } = input;
    if (isAutomationProtected(unit) || owners.has(input.id) || !options.inScope(input) || buttonReuseReleased(unit, options) || !buttonReuseInputMatches(unit, baseline)) return;
    const proof = provenButtonEquivalence(unit, options);
    if (sameButtonProof(proof, expectedProof) && proof.groupKey === sourceProof.groupKey && proof.locator.file !== sourceProof.locator.file) return proof;
  }
  function refreshButtonReservations(task, pending) {
    if (!task.buttonReuse) return task;
    const { projectId } = task, options = buttonOptions(requiredProject(projectId));
    const buttonReuse = { ...task.buttonReuse };
    store.transaction(projectId, () => {
      const owners = translationOwners(projectId, activeTranslations(projectId), options.targetLanguage);
      for (const input of pending) {
        const reservation = buttonReuse[input.id];
        if (!reservation) continue;
        const current = store.unit(projectId, input.id);
        const proof = provenButtonEquivalence(current, options);
        const eligible = sameButtonProof(proof, reservation.proof) && buttonReuseInputMatches(current, buttonReuseInput(input));
        const targets = reservation.targets.filter(target => {
          const unit = store.unit(projectId, target.id);
          if (eligible && freshButtonTarget(unit, target, proof, options, owners)) return true;
          releaseButtonTarget(projectId, unit, options, owners);
          return false;
        });
        if (eligible) buttonReuse[input.id] = { ...reservation, targets };
        else delete buttonReuse[input.id];
      }
    });
    return { ...task, buttonReuse };
  }
  const buttonTarget = (unit, proof) => ({ ...buttonReuseInput(unit), proof });
  function frozenButtonResult(projectId, unit, options) {
    const membership = unit.buttonEquivalence, receipt = membership?.sourceResult;
    if (!receipt || receipt.unitId !== unit.id || membership.invalidated || !['translated', 'proofread'].includes(unit.status)) return;
    const proof = provenButtonEquivalence(unit, options);
    if (!sameButtonProof(proof, receipt)) return;
    const revision = store.revision(projectId, receipt.unitId, receipt.revision);
    if (!revision || revision.sourceHash !== receipt.sourceHash || sha256(revision.translation) !== receipt.translationHash
        || sha256(revision.notes) !== receipt.notesHash || glossaryConflicts(unit, revision.translation, options.glossary).length) return;
    return { receipt, revision };
  }
  // The caller holds the project transaction. Each destination has its own compare-and-write
  // baseline and receives the source revision receipt even when that source is later edited.
  function distributeButtonResult(projectId, source, inputs, options, owners) {
    let committed = 0;
    for (const input of inputs) {
      const target = store.unit(projectId, input.id);
      const proof = freshButtonTarget(target, input, source.receipt, options, owners);
      if (!proof) { releaseButtonTarget(projectId, target, options, owners); continue; }
      const candidate = { id: target.id, translation: source.revision.translation };
      const candidates = new Map([[target.id, candidate]]);
      if (!reconcileCandidates({ units: [target], candidates, normalize: normalizeFragmentTranslation,
        validate: (unit, translation) => validateTextTranslation(unit, translation, { submitted: true, targetLanguage: options.targetLanguage }),
      }).accepted.length || glossaryConflicts(target, candidate.translation, options.glossary).length) {
        releaseButtonTarget(projectId, target, options, owners); continue;
      }
      commitUnit(projectId, target, { translation: candidate.translation, notes: target.notes, status: 'translated', skipRole: undefined,
        buttonReuseFallback: undefined,
        buttonEquivalence: { ...proof, representativeId: source.receipt.unitId, sourceResult: source.receipt },
      }, input.revision, { semanticIntent: true });
      committed++;
    }
    return committed;
  }
  function planButtonReuse(project, units, selected, tasks) {
    const options = buttonOptions(project), reservations = new Map(), held = new Set(), groups = new Map();
    for (const unit of selected) {
      const proof = provenButtonEquivalence(unit, options);
      if (!proof || buttonReuseReleased(unit, options) || !buttonReuseInputMatches(unit, buttonReuseInput(unit))) continue;
      const group = groups.get(proof.groupKey) ?? [];
      group.push(buttonTarget(unit, proof)); groups.set(proof.groupKey, group);
    }
    if (!groups.size) return { reservations, held, reused: 0 };
    const owners = translationOwners(project.id, tasks, options.targetLanguage), sources = new Map();
    for (const unit of units) {
      if (!groups.has(unit.buttonEquivalence?.groupKey)) continue;
      const source = frozenButtonResult(project.id, unit, options);
      if (!source) continue;
      const group = sources.get(source.receipt.groupKey) ?? [];
      group.push(source); sources.set(source.receipt.groupKey, group);
    }
    const distribution = new Map();
    for (const [key, group] of groups) {
      const available = group.filter(input => {
        const source = !owners.has(input.id) && sources.get(key)?.find(({ receipt }) => receipt.locator.file !== input.proof.locator.file);
        if (!source) return true;
        const targets = distribution.get(source) ?? [];
        targets.push(input); distribution.set(source, targets);
        return false;
      });
      const representative = available.find(input => owners.has(input.id)) ?? available[0];
      for (const input of available) reservations.set(input.id, { proof: input.proof, targets: [] });
      for (const target of available) {
        if (target === representative || owners.has(target.id) || target.proof.locator.file === representative.proof.locator.file) continue;
        reservations.get(representative.id).targets.push(target); held.add(target.id);
      }
    }
    const reused = distribution.size ? store.transaction(project.id, () => {
      const currentOptions = buttonOptions(requiredProject(project.id));
      const currentOwners = translationOwners(project.id, activeTranslations(project.id), currentOptions.targetLanguage);
      let committed = 0;
      for (const [source, targets] of distribution) {
        const representative = store.unit(project.id, source.receipt.unitId);
        const current = representative && frozenButtonResult(project.id, representative, currentOptions);
        if (current) committed += distributeButtonResult(project.id, current, targets, currentOptions, currentOwners);
      }
      return committed;
    }) : 0;
    return { reservations, held, reused };
  }

  function acceptedButtonResult(unit, record, notes, reservation, options) {
    if (!reservation || !record.terminalValidated || !record.requestId || !buttonReuseInputMatches(unit, buttonReuseInput(unit))) return;
    const proof = provenButtonEquivalence(unit, options);
    if (!sameButtonProof(proof, reservation.proof)
        || glossaryConflicts({ ...unit, termChoices: record.termChoices ?? unit.termChoices }, record.translation, options.glossary).length) return;
    return { ...proof, unitId: unit.id, revision: unit.revision + 1, requestId: record.requestId,
      translationHash: sha256(record.translation), notesHash: sha256(notes) };
  }
  async function withControlEvidence(units, workbenchDir, scriptBinding, engine) {
    let nativeUnits = {};
    if (workbenchDir) {
      try { nativeUnits = JSON.parse(await readFile(path.join(workbenchDir, 'manifest.json'), 'utf8')).units ?? {}; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const overlappingTargets = new Set();
    const spanKey = (file, target) => JSON.stringify([file, target.start, target.end]);
    if (engine === 'Godot' && Object.values(nativeUnits).some(unit => unit.button_equivalence_proof)) {
      const files = new Map();
      for (const unit of Object.values(nativeUnits)) for (const target of unit.targets ?? []) {
        if (!Number.isSafeInteger(target?.start) || !Number.isSafeInteger(target?.end)) continue;
        const spans = files.get(unit.file) ?? [];
        spans.push(target); files.set(unit.file, spans);
      }
      for (const [file, spans] of files) {
        let longest;
        for (const target of spans.sort((left, right) => left.start - right.start || right.end - left.end)) {
          if (longest?.end > target.start) {
            overlappingTargets.add(spanKey(file, longest)); overlappingTargets.add(spanKey(file, target));
          }
          if (!longest || target.end > longest.end) longest = target;
        }
      }
    }
    const scriptControls = new Map((scriptBinding?.files ?? []).flatMap((file) => file.candidates.map((candidate) => [candidate.id, candidate.controls])));
    return units.map((unit) => {
      const nativeUnit = nativeUnits[unit.legacyId ?? unit.id];
      const controls = scriptControls.get(unit.legacyId ?? unit.id) ?? nativeUnit?.controls;
      const fingerprint = controls && typeof controls === 'object' ? sha256(Object.fromEntries(Object.entries(controls).sort(([a], [b]) => a.localeCompare(b)))) : unit.context?.controlFingerprint ?? ((unit.tokens?.length ?? 0) ? undefined : sha256({}));
      const proof = engine === 'Godot' ? nativeUnit?.button_equivalence_proof : undefined;
      const target = proof && nativeUnit.targets?.[0];
      const verifiedButton = proof?.locator && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind
        && nativeUnit.file === proof.locator.file && nativeUnit.file === unit.context?.file
        && !nativeUnit.sync_group && !nativeUnit.shared_value && nativeUnit.targets?.length === 1
        && target?.render === 'quoted' && sha256(target) === sha256(proof.locator.target) && !overlappingTargets.has(spanKey(nativeUnit.file, target));
      return { ...unit, ...(verifiedButton ? { nativeButtonProof: proof } : {}),
        context: { ...unit.context, ...(fingerprint ? { controlFingerprint: fingerprint } : {}), ...(controls ? { controlBindings: controls } : {}), ...(nativeUnit?.sync_group ? { syncGroup: nativeUnit.sync_group } : {}) } };
    });
  }

  // Running requests are uncertain after process termination; accepted revisions remain authoritative.
  function pauseInterruptedWork(projectId) {
    for (const task of store.tasks(projectId)) if (isTextTask(task) && !task.logicalStepId) {
      store.putTask(task.projectId, { readNoProgress: 0, ...task, logicalStepId: task.id });
    }
    for (const task of store.tasks(projectId, { statuses: ['running', 'queued'] })) store.putTask(task.projectId, { ...task, status: 'paused', error: task.status === 'running' ? '上次进程已结束；可从已提交批次继续' : undefined });
    for (const project of projectId ? [requiredProject(projectId)] : projects()) if (project.status === 'running' || project.status === 'preparing') store.put('projects', { ...project, status: 'paused', stage: '等待继续', updatedAt: now() });
  }
  async function backfillTextEvidence(project) {
    if (project.unavailable || !project.workspaceDir) return;
    const history = await loadTextRequestLedger(path.join(project.workspaceDir, 'requests'), { projectId: project.id });
    store.backfillTextRequests(project.id, history);
  }
  pauseInterruptedWork();
  const catalogController = new AbortController();
  const catalogReady = (async () => {
    try {
      const catalog = await workerCall('catalog', {}, catalogController.signal);
      if (closing || closed) return;
      applyNativeCatalog(catalog);
    } catch { /* Older adapters declare their capability on probe. */ }
    if (closing || closed) return;
    for (const project of projects()) updateCapability(project.engine, project.inventory?.capabilities);
    if (deferCatalog) emit();
  })();
  if (!deferCatalog) await catalogReady;

  function queue(project, index, role, units, kind, allUnits, predecessor, buttonReservations) {
    const projectId = project.id;
    const selected = project.runConfig?.connections[role] ?? (settings.roles[role].useShared ? settings.connection : settings.roles[role].connection);
    const targetLanguage = project.runConfig?.targetLanguage ?? settings.targetLanguage;
    const dependencies = units.length ? textDependencies(project, units, allUnits, undefined, kind) : undefined;
    const depsHash = dependencies ? dependencyHash(dependencies) : undefined;
    const fingerprint = sha256({ role, kind, adaptation: kind === 'adaptation' ? project.adaptationRequest?.id : undefined, prompt: PROMPT_VERSION, source: project.sourceFingerprint, targetLanguage, endpoint: selected.baseUrl, model: selected.model, dependencyHash: depsHash, units: units.map((u) => [u.id, u.revision, u.sourceHash, u.translation, u.notes]) });
    const input = units.map(u => ({ id: u.id, revision: u.revision, sourceHash: u.sourceHash }));
    const match = index.find({ fingerprint, role, kind, targetLanguage, input, dependencyHash: depsHash, promptVersion: PROMPT_VERSION }) ?? index.byFingerprint(fingerprint);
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
        const replaying = existing.requestHistory?.at(-1)?.status === 'receiving';
        const nextDependencies = replaying ? existing.dependencies
          : preserveEvidence ? retainDependencySnapshot(existing.dependencies, units.map(unit => unit.id)) : dependencies;
        const next = { ...existing, buttonReuse, dependencies: nextDependencies, dependencyHash: nextDependencies ? dependencyHash(nextDependencies) : depsHash,
          ...(hasEvidence && !preserveEvidence ? { ...staleReading, ...(existing.textStop?.code === 'TEXT_READING_STOP' ? { textStop: undefined } : {}) } : {}),
          ...renewedReadingWindow(existing, selected),
          status: 'queued', connection: clone(selected), targetLanguage, promptVersion: PROMPT_VERSION, attempts: existing.attempts, windowAttempts: 0, transportWindowAttempts: 0, error: undefined };
        store.putTask(projectId, next); index.set(next);
        return next;
      }
      return existing;
    }
    const id = randomUUID(), unitIds = units.map(unit => unit.id);
    const next = { id, projectId, role, ...(kind ? { kind } : {}), ...(buttonReuse && Object.keys(buttonReuse).length ? { buttonReuse } : {}), status: 'queued', fingerprint: splitFingerprint ?? fingerprint, dependencies, dependencyHash: depsHash, connection: clone(selected), targetLanguage, unitIds, input, attempts: 0, promptVersion: PROMPT_VERSION, createdAt: now(),
      ...(role !== 'technical' ? { logicalStepId: predecessor?.logicalStepId ?? predecessor?.id ?? id, readNoProgress: 0 } : {}) };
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
  function textDependencies(project, units, allUnits = textSnapshot(project.id).units, references, kind) {
    const snapshot = textSnapshot(project.id);
    references ??= collectRequestReferences(allUnits, groupUnits(units), snapshot.units === allUnits ? snapshot.references : undefined);
    const preparation = freshSemanticPreparation(project.semanticPreparation, { units: allUnits, context: snapshot.context });
    const material = taskPrompt(kind ?? 'translation', units, project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage,
      references, relevantGlossary(project.nameGlossary, units), { preparation }).material;
    return createDependencySnapshot({ units, referenceUnits: references, glossary: project.nameGlossary,
      preparation, modelMaterial: material, promptVersion: PROMPT_VERSION,
      targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage });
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
      targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage });
  }
  // Paid output is unusable only when the batch's own targets, a query answer or the shared material
  // moved on; plain reference reads change whenever a parallel batch commits.
  function taskMaterialFresh(task, { committing = false } = {}) {
    if (!task.dependencies) return true;
    const project = requiredProject(task.projectId);
    const { units, context } = textSnapshot(task.projectId);
    const eligible = task.input.filter(input => { const current = context.unitById(input.id); return current?.revision === input.revision && current.sourceHash === input.sourceHash; }).map(input => input.id);
    const retained = retainDependencySnapshot(task.dependencies, eligible);
    const targets = new Set(eligible);
    const receipts = retained.receipts.filter(receipt => !committing && receipt.kind === 'query' || targets.has(receipt.id));
    const ids = new Set(receipts.filter(receipt => receipt.kind !== 'query').map(receipt => receipt.id));
    const decisions = retained.decisions.filter(stamp => !stamp.unitIds || stamp.unitIds.some(id => ids.has(id)));
    return dependenciesFresh({ ...retained, receipts, decisions }, { units, context, glossary: project.nameGlossary,
      preparation: freshSemanticPreparation(project.semanticPreparation, { units, context }), promptVersion: PROMPT_VERSION,
      targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage, candidateRecords: task.candidateRecords });
  }
  function retainFreshCandidates(task, units, candidates, { changedScope = false } = {}) {
    const context = createSemanticContext(units);
    for (const [id, record] of candidates) {
      const unit = context.unitById(id);
      if (!unit || isAutomationProtected(unit)) { candidates.delete(id); continue; }
      const binding = task.candidateReadBindings?.[record.requestId];
      if (!binding) { if (changedScope) candidates.delete(id); continue; }
      const expected = binding.targets.find(target => target.id === id);
      if (!expected || expected.sourceHash !== unit.sourceHash || expected.revision !== unit.revision
          || !binding.evidence.every(context.receiptFresh)) candidates.delete(id);
    }
  }

  function evidencePage(requests, task, pending, allUnits, requestContext, connection, accepted, readingNotes) {
    const base = taskPrompt(requestContext.role, pending, task.targetLanguage, [], requestContext.glossary,
      { ...requestContext.promptOptions, wireState: task.textWireState, evidenceResults: [], evidenceHistory: compactEvidenceHistory(task.evidenceReplies ?? []), readingNotes });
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
    return page;
  }
  function currentEvidenceUnits(task, allUnits) {
    const snapshot = textSnapshot(task.projectId);
    if (!task.reviewRoundId) return snapshot.units;
    const frozen = new Map(allUnits.map(unit => [unit.id, unit]));
    return snapshot.units.map(current => {
      const unit = frozen.get(current.id);
      return unit?.revision === current.revision && unit.sourceHash === current.sourceHash ? unit : current;
    });
  }
  function queueImages(projectId) {
    const project = requiredProject(projectId);
    const offset = project.imageOffset ?? 0;
    const connection = project.runConfig?.connections.technical ?? (settings.roles.technical.useShared ? settings.connection : settings.roles.technical.connection);
    const fingerprint = sha256({ kind: 'image-ocr', source: project.imageSourceBase ?? project.sourceFingerprint, offset, model: connection.model, endpoint: connection.baseUrl });
    const existing = store.taskByFingerprint(projectId, fingerprint);
    if (existing) {
      if (['paused', 'stale', 'queued'].includes(existing.status)) store.putTask(projectId, { ...existing, status: 'queued', connection: clone(connection), attempts: existing.status === 'stale' ? 0 : existing.attempts, error: undefined });
      return;
    }
    store.putTask(projectId, { id: randomUUID(), projectId, role: 'technical', kind: 'image-ocr', status: 'queued', fingerprint, connection: clone(connection), offset, unitIds: [], input: [], attempts: 0, createdAt: now() });
  }
  function projectStory(projectId, units = textSnapshot(projectId).units) {
    const project = requiredProject(projectId);
    const snapshot = textSnapshot(projectId);
    const key = sha256([project.sourceFingerprint, snapshot.units === units ? snapshot.structureVersion : units.map(unit => [unit.id, unit.sourceHash])]);
    let entry = storyCache.get(projectId);
    if (entry?.key !== key) { entry = { key, story: buildStoryContext(units, { sourceRevision: project.sourceFingerprint }) }; storyCache.set(projectId, entry); }
    return entry.story;
  }
  async function persistRound(projectId, round) {
    const project = requiredProject(projectId), directory = path.join(project.workspaceDir, 'rounds', round.id);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${round.revision ?? 0}.json`), temporary = `${file}.${randomUUID()}.tmp`;
    const cached = roundCache.get(projectId);
    const sameMaterial = cached?.path === file && cached.round.format === round.format && cached.round.revision === round.revision;
    if (!sameMaterial) { await writeFile(temporary, JSON.stringify(round), 'utf8'); await rename(temporary, file); }
    roundCache.set(projectId, { path: file, round });
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    updateProject(projectId, { textRound: { id: round.id, path: file, phase: round.stage ?? 'translation',
      targetCount: round.targetIds.length, ...(round.committedAt ? { committedAt: round.committedAt } : {}),
      candidates: tasks.filter(task => task.status === 'succeeded').length, progress: reviewRoundProgress(round, tasks) } });
    if (round.stage === 'committed') { roundCache.delete(projectId); roundChecks.delete(projectId); }
    return round;
  }
  function saveReviewProgress(projectId, round) {
    const pointer = requiredProject(projectId).textRound;
    if (pointer?.id !== round.id || pointer.phase !== round.stage) return;
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    updateProject(projectId, { textRound: { ...pointer, progress: reviewRoundProgress(round, tasks),
      candidates: tasks.filter(task => task.status === 'succeeded').length } });
  }
  async function loadRound(projectId) {
    const pointer = requiredProject(projectId).textRound;
    if (!pointer) return undefined;
    const cached = roundCache.get(projectId);
    if (cached?.path === pointer.path && cached.round.stage === pointer.phase) return cached.round;
    const round = JSON.parse(await readFile(pointer.path, 'utf8'));
    if (round.projectId !== projectId || round.id !== pointer.id) throw new Error('校对轮次与项目不匹配，请保留工作目录并检查轮次材料');
    const latest = requiredProject(projectId).textRound;
    if (latest?.path !== pointer.path || latest.phase !== pointer.phase) return loadRound(projectId);
    const loaded = roundCache.get(projectId);
    if (loaded?.path === pointer.path && loaded.round.stage === pointer.phase) return loaded.round;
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

  function currentNameChecks(project, units, glossary) {
    const version = store.unitVersion(project.id);
    const language = project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage;
    const { sourceLanguage } = project;
    const previous = lockedNameScans.get(project.id);
    if (previous?.version === version && previous.glossary === glossary?.hash && previous.language === language
        && previous.sourceLanguage === sourceLanguage) return previous.checks;
    const checks = lockedNameMismatches(units, glossary, language, { sourceLanguage });
    lockedNameScans.set(project.id, { version, glossary: glossary?.hash, language, sourceLanguage, checks });
    return checks;
  }

  function discloseProtectedNames(projectId, units, checks) {
    const protectedIds = new Set(units.filter(isAutomationProtected).map(unit => unit.id));
    const affected = new Set(checks.filter(check => protectedIds.has(check.unitId)).map(check => check.unitId));
    const cleared = store.all('issues', projectId).filter(issue => issue.category === 'locked-name-protected' && !issue.resolvedAt && !affected.has(issue.unitId));
    if (cleared.length) resolveIssues(projectId, ['locked-name-protected'], cleared.map(issue => issue.unitId));
    for (const id of affected) addIssue(projectId, 'locked-name-protected', '此处人名可能与锁定译名不一致，已保留受保护的译文。', id);
  }

  const openUnitIssues = projectId => store.all('issues', projectId).filter(issue => !issue.resolvedAt && issue.unitId);
  const issueUnitIds = issues => [...new Set(issues.map(issue => issue.unitId))].sort();
  function reviewConcernIds(units, glossary, issues) {
    const sampled = units.filter(unit => unit.status === 'translated' && sampledCoverage(unit.reviewCoverage));
    return new Set([...issueUnitIds(issues), ...samplingTerminologyRiskIds(sampled, glossary)]);
  }

  async function planReview(projectId, round) {
    const project = requiredProject(projectId), runId = project.runConfig.runId;
    if (!round.scopeTransport) round = await persistRound(projectId,
      prepareReviewTransport(round, store.tasks(projectId, { reviewRoundId: round.id })));
    const current = textSnapshot(projectId).units;
    const glossary = project.nameGlossary;
    const issueIds = round.menuReview ? issueUnitIds(openUnitIssues(projectId)) : undefined;
    const options = round.menuReview ? buttonOptions(project) : undefined;
    const buttonBasis = value => sha256([value.sourceLanguage, value.runConfig?.targetLanguage, value.semanticPreparation?.decisions.filter(decision => decision.locked)]);
    const basis = round.menuReview ? buttonBasis(project) : undefined;
    const check = { id: round.id, version: store.unitVersion(projectId), glossaryHash: glossary?.hash, issues: issueIds?.join(','), basis };
    const previousCheck = roundChecks.get(projectId);
    const refreshed = previousCheck?.id === check.id && previousCheck.version === check.version && previousCheck.glossaryHash === check.glossaryHash
      && previousCheck.issues === check.issues && previousCheck.basis === check.basis
      ? { round, changedIds: [] } : refreshReviewRound(round, current, undefined, glossary, { reviewIssueUnitIds: issueIds, buttonOptions: options });
    if (refreshed.round !== round) {
      round = refreshed.round;
      const affected = new Set(refreshed.changedIds);
      for (const task of store.tasks(projectId, { reviewRoundId: round.id })) {
        if (task.reviewReadIds?.some(id => affected.has(id))) {
          active.get(task.id)?.controller.abort(); store.putTask(projectId, { ...task, status: 'stale' });
        }
      }
      await persistRound(projectId, round);
    }
    roundChecks.set(projectId, check);
    let tasks = store.tasks(projectId, { reviewRoundId: round.id });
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
      return !closing && !closed && latest.status === 'running' && !textPausePending(projectId)
        && store.unitVersion(projectId) === check.version && latest.runConfig.runId === runId
        && latest.nameGlossary?.hash === check.glossaryHash
        && (!round.menuReview || buttonBasis(latest) === check.basis && issueUnitIds(openUnitIssues(projectId)).join(',') === check.issues);
    };
    let capacity = Math.max(0, settings.concurrency * 2 - tasks.filter(task => ['running', 'queued'].includes(task.status)).length);
    for (const scope of scopes) {
      if (!capacity) break;
      if (!currentPlanning()) { wake(); return; }
      const version = reviewScopeVersion(round, scope, tasks, round.stage, byId);
      const existing = tasks.findLast(task => task.reviewStage === round.stage && task.reviewScopeId === scope.id && task.reviewScopeVersion === version);
      if (existing && ['queued', 'running', 'succeeded', 'skipped'].includes(existing.status)) continue;
      const id = existing?.id ?? randomUUID();
      const prior = existing ?? tasks.findLast(task => task.reviewStage === round.stage && task.reviewScopeId === scope.id);
      let carried;
      if (prior && !existing) {
        const targets = new Set(scope.unitIds);
        const reviewed = new Set(prior.reviewedUnitIds ?? prior.reviewCandidate?.reviewedIds ?? []);
        const candidates = new Map(verifiedCandidates(prior).filter(record => targets.has(record.id) && reviewed.has(record.id)).map(record => [record.id, record]));
        retainFreshCandidates(prior, view.units, candidates, { changedScope: true });
        for (const [id, record] of candidates) {
          const required = (scope.lockedNameChecks ?? []).filter(check => check.unitId === id).map(check => check.stamp).sort();
          const saved = (record.lockedNameReviews ?? []).map(({ check }) => check.stamp).sort();
          if (JSON.stringify(required) !== JSON.stringify(saved)) candidates.delete(id);
        }
        carried = { candidateReadBindings: prior.candidateReadBindings, candidateRecords: [...candidates.values()], reviewedUnitIds: [...candidates.keys()],
          reviewIssues: (prior.reviewIssues ?? []).filter(issue => candidates.has(issue.unitId)),
          reviewChangedIds: changedReviewIds([...candidates.values()], scope.unitIds.map(id => byId.get(id)).filter(Boolean)) };
      }
      const task = { readNoProgress: 0, ...carried, ...existing, ...renewedReadingWindow(existing, selected),
        id, logicalStepId: prior?.logicalStepId ?? prior?.id ?? id, projectId, role: 'proofreading', kind: `review-${round.stage}`,
        reviewRoundId: round.id, reviewStage: round.stage, reviewScopeId: scope.id, reviewScopeVersion: version,
        fingerprint: sha256([round.id, round.stage, scope.id, version]), promptVersion: PROMPT_VERSION,
        reviewReadIds: scope.readIds, unitIds: scope.unitIds, input: scope.unitIds.map(id => byId.get(id)).filter(Boolean).map(({ id, revision, sourceHash }) => ({ id, revision, sourceHash })),
        status: 'queued', connection: clone(selected), targetLanguage: requiredProject(projectId).runConfig.targetLanguage,
        attempts: existing?.attempts ?? 0, ...(existing?.status === 'stale' ? { windowAttempts: 0, transportWindowAttempts: 0, error: undefined } : {}), createdAt: existing?.createdAt ?? now() };
      store.putTask(projectId, task); tasks.push(task); capacity--;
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
    const committed = store.transaction(projectId, () => {
      const entries = outcome.units.map(proposal => [proposal, store.unit(projectId, proposal.id)]);
      if (entries.some(([proposal, unit]) => {
        const original = baseline.get(proposal.id);
        return !unit || unit.revision !== original.revision || unit.sourceHash !== original.sourceHash
          || isAutomationProtected(unit) !== isAutomationProtected(original);
      })) return false;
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
        const revision = unit.revision + Number(translation !== unit.translation || notes !== unit.notes);
        const directed = nameDecisions.get(unit.id);
        const stamps = new Map((unit.lockedNameReviews ?? []).map(receipt => [receipt.stamp, receipt]));
        if (!skipped && directed?.translation === translation) for (const { check, outcome, reason } of directed.lockedNameReviews) {
          const receipt = { outcome, reason };
          stamps.set(check.stamp, { stamp: check.stamp, ...receipt });
          const finalStamp = lockedNameReviewStamp({ ...unit, translation }, check);
          stamps.set(finalStamp, { stamp: finalStamp, ...receipt });
        }
        commitUnit(projectId, unit, { translation, notes,
          reviewCoverage: coverage && { ...coverage, revision },
          ...(stamps.size ? { lockedNameReviews: [...stamps.values()] } : {}),
          ...(!skipped && !open ? { terminologyNormalization: undefined, terminologyReview: {
            sourceHash: unit.sourceHash, translation, decisions: decisionsById.get(unit.id) ?? [],
          } } : {}), ...(skipped ? skipRecord(projectId, unit, 'proofreading') : { status: 'proofread' }), review: skipped
            ? unit.review
            : { roundId: round.id, reviewedAt: now(),
            reviewId: `round-${round.id}-${round.revision}`, status: open ? 'needs_evidence' : 'proofread',
            issues, sourceRevision: unit.revision } }, unit.revision);
      }
      return true;
    });
    if (!committed) { wake(); return; }
    const resolvedIds = reviewed.filter(unit => !skippedIds.has(unit.id)
      && !issuesById.get(unit.id)?.some(issue => issue.resolution === 'open')).map(unit => unit.id);
    resolveIssues(projectId, ['review-evidence', 'text-question'], resolvedIds);
    for (const issue of outcome.issues.filter(issue => issue.resolution === 'open')) addIssue(projectId, 'review-evidence', issue.message, issue.unitId);
    await persistRound(projectId, { ...round, stage: 'committed', committedAt: now() });
    updateProject(projectId, { nameGlossary: scanTerminology(textSnapshot(projectId).units,
      requiredProject(projectId).nameGlossary, requiredProject(projectId).runConfig?.targetLanguage) });
    wake();
  }
  function plan(projectId) {
    if (planning.has(projectId)) return planning.get(projectId);
    const promise = planProject(projectId).finally(() => planning.delete(projectId));
    planning.set(projectId, promise); return promise;
  }
  async function planProject(projectId) {
    if (closing || textPausePending(projectId)) return;
    let project = requiredProject(projectId);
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
    const queueWindow = settings.concurrency * 2;
    let planningUnits, buttonReservations;
    const enqueue = (role, units, kind, predecessor) => queue(project, index, role, units, kind, planningUnits, predecessor, buttonReservations);
    const adapting = project.adaptationRequest && !project.adaptationDeferred;
    if (adapting) {
      enqueue('technical', [], 'adaptation');
      if (!project.prepared || !project.workbenchDir || project.roundtripError || project.acceptance?.pendingIntegration) return;
    }
    if (project.runConfig?.extractionOnly) {
      if (!adapting && project.status === 'running') updateProject(projectId, { status: 'ready', stage: '文字工作台就绪', runConfig: undefined });
      return;
    }
    if (['all', 'translation'].includes(project.runConfig?.mode ?? 'all') && (project.runConfig?.processImages ?? settings.processImages) && !project.imagesPrepared) { queueImages(projectId); return; }
    let round = project.textRound?.phase === 'committed' ? { id: project.textRound.id, stage: 'committed' } : await loadRound(projectId);
    if (round?.format && round.stage !== 'committed') { await planReview(projectId, round); return; }
    let units = planningUnits = textSnapshot(projectId).units;
    let glossary = project.nameGlossary ?? scanTerminology([], undefined, project.runConfig?.targetLanguage ?? settings.targetLanguage);
    const mode = project.runConfig?.mode;
    const coverageOptions = buttonOptions(project);
    const needsReview = project.runConfig?.proofreading ?? settings.proofreading;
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
      const current = () => !closing && !closed && requiredProject(projectId).status === 'running'
        && !textPausePending(projectId) && requiredProject(projectId).runConfig.runId === runId
        && store.unitVersion(projectId) === version && requiredProject(projectId).nameGlossary?.hash === glossaryHash
        && requiredProject(projectId).semanticPreparation?.revision === preparationRevision;
      const releasePlanningTurn = async () => {
        dispatchQueued(projectId);
        await new Promise(resolve => setImmediate(resolve));
        if (current()) return true;
        if (!closing && !closed && requiredProject(projectId).status === 'running' && !textPausePending(projectId)) wake();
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
      for (const task of tasks.filter(task => task.role === role && task.kind === kind && task.status === 'paused' && task.targetLanguage === (project.runConfig?.targetLanguage ?? settings.targetLanguage))) {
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
      try { for (const group of iterateRequestBatches(groups, { role: kind ?? role, targetLanguage: project.runConfig?.targetLanguage ?? settings.targetLanguage,
        maxBatches: capacity, connection: project.runConfig?.connections?.[role],
        allUnits: units, referenceSelector: textSnapshot(projectId).references, glossaryForUnits: batch => relevantGlossary(glossary, batch),
        story: projectStory(projectId, units),
        promptOptions: batch => ({ reviewProtocol: role === 'proofreading', preparation,
          terminologyCandidates: incrementalTerminologyCandidates(units, batch, glossary, project.runConfig?.targetLanguage ?? settings.targetLanguage) }) })) {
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
      if (sample) await enqueueText('translation', sample);
      return;
    }
    await enqueueText('translation', readyGroups.flat());
    if (closing || closed || requiredProject(projectId).status !== 'running' || textPausePending(projectId)) return;
    const proofreading = requiredProject(projectId).runConfig?.proofreading ?? settings.proofreading;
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
  function wake() {
    if (scheduled || closing || closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      // Normal queued tasks retain admission priority; technical children fill only the spare slots.
      void pump().finally(() => { for (const attempt of [...taskSlotWaiters]) attempt(); });
    });
  }
  function pauseAfterTextResponses(task, error) {
    const state = recoveryFor(task.projectId);
    const info = asError(error);
    let stage = '文字结果需要检查', lastError = errorMessage(error);
    if (durableTextStop(error)) {
      stage = { TEXT_REQUEST_BUDGET_STOP: '文字请求预算已停止', TEXT_REQUEST_AWAITING: '等待核对已发文字请求', TEXT_READING_STOP: '补查没有新材料' }[error.code];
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
  // A project that still owns an adaptation request but no runnable task retries on a bounded
  // backoff; the previous self-immediate retry burned CPU for hours without changing state.
  const adaptationWakes = new Map(), adaptationDelays = new Map();
  const clearAdaptationWake = projectId => {
    const timer = adaptationWakes.get(projectId);
    if (timer) clearTimeout(timer);
    adaptationWakes.delete(projectId);
  };
  const clearAdaptationWakes = () => {
    for (const timer of adaptationWakes.values()) clearTimeout(timer);
    adaptationWakes.clear(); adaptationDelays.clear();
  };
  function scheduleAdaptationWake(projectId) {
    if (closed || closing || adaptationWakes.has(projectId)) return;
    const delay = adaptationDelays.get(projectId) ?? 2000;
    const timer = setTimeout(() => {
      adaptationWakes.delete(projectId);
      adaptationDelays.set(projectId, Math.min(30000, delay * 2));
      if (closed || closing || requiredProject(projectId).status !== 'running') { adaptationDelays.delete(projectId); return; }
      wake();
    }, delay);
    timer.unref?.();
    adaptationWakes.set(projectId, timer);
  }
  function dispatchQueued(projectId) {
    if (closing || closed) return [];
    const project = requiredProject(projectId);
    if (project.status !== 'running' || textPausePending(projectId)) return [];
    const queued = store.tasks(projectId, { statuses: ['queued'] });
    const tasks = project.runConfig?.extractionOnly ? queued.filter(task => task.kind === 'adaptation') : queued;
    const lastLane = project.executionLanes?.lastServed;
    tasks.sort((left, right) => Number((left.kind === 'adaptation' ? 'technical' : 'text') === lastLane)
      - Number((right.kind === 'adaptation' ? 'technical' : 'text') === lastLane));
    if (tasks.length) adaptationDelays.delete(projectId);
    for (const task of tasks) {
      if (active.has(task.id)) continue;
      if (active.size >= settings.concurrency) break;
      const controller = new AbortController();
      active.set(task.id, { controller, projectId });
      updateProject(projectId, { executionLanes: { ...requiredProject(projectId).executionLanes, lastServed: task.kind === 'adaptation' ? 'technical' : 'text' } });
      if (closing || closed || controller.signal.aborted || requiredProject(projectId).status !== 'running' || textPausePending(projectId)) {
        active.delete(task.id); break;
      }
      void executeTask(task, controller.signal).catch((error) => {
        if (!closed) {
          const current = store.one('tasks', task.id) ?? task;
          store.putTask(projectId, { ...current, status: 'paused', error: errorMessage(error) });
          addIssue(projectId, 'execution', errorMessage(error), undefined, 'error'); updateProject(projectId, { status: 'paused', stage: '等待继续', lastError: errorMessage(error) });
        }
      }).finally(() => { active.delete(task.id); wake(); });
    }
    return tasks;
  }
  async function pump() {
    if (closing || closed) return;
    for (const project of projects().filter((p) => p.status === 'running')) {
      const pendingPause = textPausePending(project.id);
      if (pendingPause) {
        if (![...active.values()].some(job => job.projectId === project.id)) {
          textRecovery.delete(project.id);
          updateProject(project.id, { status: 'paused', ...pendingPause });
        }
        continue;
      }
      try { await plan(project.id); }
      catch (error) {
        if (closing || closed) return;
        updateProject(project.id, { status: 'paused', stage: '制作进度已保存', lastError: errorMessage(error) });
        addIssue(project.id, 'planning', errorMessage(error), undefined, 'error');
        for (const job of active.values()) if (job.projectId === project.id) job.controller.abort();
        continue;
      }
      if (closing || requiredProject(project.id).status !== 'running' || textPausePending(project.id)) continue;
      const tasks = dispatchQueued(project.id);
      if (active.size >= settings.concurrency) return;
      if (!tasks.length && ![...active.values()].some((job) => job.projectId === project.id) && !building.has(project.id)) {
        const current = requiredProject(project.id);
        if (current.adaptationRequest && !current.adaptationDeferred) { scheduleAdaptationWake(project.id); continue; }
        if (active.size >= settings.concurrency) return;
        const mode = current.runConfig?.mode, inScope = createRunScope(current.runConfig?.scopeUnitIds);
        const proofreading = current.runConfig?.proofreading ?? settings.proofreading;
        const units = textSnapshot(project.id).units;
        const names = proofreading ? new Set(currentNameChecks(current, units, current.nameGlossary).map(check => check.unitId)) : new Set();
        const issues = proofreading ? reviewConcernIds(units, current.nameGlossary, openUnitIssues(project.id)) : new Set();
        const coverageOptions = proofreading ? buttonOptions(current) : undefined;
        const unfinished = units.some(unit => inScope(unit) && (automaticReview(mode) && pendingTranslation(unit)
          || proofreading && reviewNeeded(unit, mode, names, issues, coverageOptions)));
        if (!unfinished) {
          const counts = store.counts(project.id);
          if (counts.total && counts.skipped === counts.total) {
            updateProject(project.id, { status: 'paused', stage: '文字任务待处理', lastError: '本轮文字任务均未取得有效返回。已保留基线，请检查模型后继续，或导出文字工作包。' });
            continue;
          }
          const taskId = `build:${project.id}`;
          const controller = new AbortController();
          active.set(taskId, { controller, projectId: project.id });
          void api.buildProject({ projectId: project.id, signal: controller.signal }).catch((error) => {
            if (!closed && !/^WOLF_/.test(error.code)) { addIssue(project.id, 'build', errorMessage(error), undefined, 'error'); updateProject(project.id, { status: error.repairQueued ? 'running' : 'paused', stage: error.repairQueued ? '技术 Agent 正在修复构建' : '构建待处理', lastError: errorMessage(error) }); }
          }).finally(() => { active.delete(taskId); wake(); });
        }
      }
    }
  }
  async function requestRecords({ task, pending, candidates, validate, connection, prompt, signal, onTask, allUnits = pending, semanticReceipts = [], requestContext }) {
    const lockedNameChecks = requestContext?.promptOptions?.reviewScope?.lockedNameChecks ?? [];
    const readOnlyUnitIds = requestContext?.readOnlyUnitIds;
    const assertTargetsFresh = () => {
      requestContext?.assertFresh?.();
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
    const budget = normalizeTextRequestBudget(requiredProject(task.projectId).runConfig?.textRequestBudget ?? settings.textRequestBudget);
    const budgetBinding = sha256([budget, connectionKey(connection), connection.maxOutputTokens, connection.verifiedBilling]);
    if (requiresBudgetReconfiguration(task.textStop?.reason) && task.textStop.budgetBinding === budgetBinding) {
      throw textStopError(task.textStop.code, task.textStop.message, task.textStop.reason);
    }
    const accepted = acceptedTextIds(task, candidates);
    for (const unit of pending) accepted.delete(unit.id);
    const last = task.requestHistory?.at(-1);
    let staged = task.pendingEvidencePage;
    const currentUnits = currentEvidenceUnits(task, allUnits);
    const previousTranslations = new Set(currentUnits.filter(unit => accepted.has(unit.id) && unit.translation !== unit.source)
      .map(unit => candidates.get(unit.id)?.translation ?? unit.translation).filter(Boolean));
    let readingNotes = task.readingNotes && ![...previousTranslations].some(value => task.readingNotes.includes(value))
      ? task.readingNotes : undefined;
    const evidenceIsFresh = createSemanticContext(currentUnits).receiptFresh;
    const outdatedHistory = (task.evidenceReadReceipts ?? []).some(receipt => !evidenceIsFresh(receipt));
    if (outdatedHistory || staged?.receipts?.some(receipt => !evidenceIsFresh(receipt))) {
      const requests = staged?.requests;
      readingNotes = undefined;
      semanticReceipts = semanticReceipts.filter(receipt => receipt.kind !== 'query' || evidenceIsFresh(receipt));
      task = { ...task, ...(outdatedHistory ? staleReading : {}), pendingEvidencePage: undefined, readingNotes };
      if (requests?.length) {
        const resolved = evidencePage(requests, task, pending, currentUnits, requestContext, connection, accepted, readingNotes);
        const { answers, units, storyReceipts, checkpoint, readMaterialHashes, receipts, localReceipts } = resolved;
        staged = answers.length ? { answers, units, storyReceipts, checkpoint, readMaterialHashes, receipts, requests, localReceipts } : undefined;
        task.pendingEvidencePage = staged;
        if (staged) semanticReceipts = combineReceipts(semanticReceipts, staged.receipts);
      } else staged = undefined;
      if (task.dependencies) {
        const dependencies = { ...task.dependencies, receipts: combineReceipts(
          task.dependencies.receipts.filter(receipt => receipt.purpose !== 'evidence'),
          (staged?.receipts ?? []).map(receipt => ({ ...receipt, purpose: 'evidence' }))) };
        task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) };
      }
      store.putTask(task.projectId, task); onTask(task);
      if (!staged) prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, requestContext.references, requestContext.glossary,
        { ...requestContext.promptOptions, evidenceResults: [], evidenceHistory: [], readingNotes: undefined });
    }
    const previousReplies = task.evidenceReplies ?? [];
    if (staged) {
      const alreadyRead = new Set(previousReplies.flatMap(answer => answer.returnedIds ?? []));
      const references = [...new Map([...staged.units, ...requestContext.references.filter(unit => !alreadyRead.has(unit.id))].filter(unit => !accepted.has(unit.id)
        && !pending.some(target => target.id === unit.id)).map(unit => [unit.id, unit])).values()];
      const visible = [...staged.answers, ...(staged.localReceipts ?? []).slice(0, Math.max(0, 2 - staged.answers.length))];
      const promptOptions = { ...requestContext.promptOptions, wireState: task.textWireState, evidenceResults: projectEvidenceReplies(visible, accepted),
        evidenceHistory: compactEvidenceHistory(previousReplies), readingNotes };
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, references, requestContext.glossary, promptOptions);
    } else if (!outdatedHistory && prompt.wire?.payload.readingNotes && !readingNotes) {
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, requestContext.references, requestContext.glossary,
        { ...requestContext.promptOptions, readingNotes });
    }
    prompt = rebindTextPrompt(prompt, task.textWireState);
    const nativeRepair = task.nativeRepair?.unitIds.some(id => pending.some(unit => unit.id === id)) ? task.nativeRepair.message : undefined;
    const feedback = { ...task.lastFailure, message: nativeRepair ?? task.error };
    if (feedback.message && task.requestHistory?.at(-1)?.status !== 'cancelled' && (!feedback.category || feedback.category === 'response_structure')
        && !asError(feedback).global && !stopsTextWindow(feedback)) prompt = repairTextPrompt(prompt, feedback.message, {
      missingIds: pending.map(unit => unit.id), code: feedback.code,
      rejectedEntries: (task.requestHistory?.at(-1)?.rejectedEntries ?? []).filter(entry => pending.some(unit => unit.id === entry.unitId)),
    });
    const recoveryBinding = { taskId: task.id, projectId: task.projectId, role: task.role,
      targets: pending.map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision })), wire: prompt.wire?.state,
      dependencyHash: task.dependencyHash, reviewScopeVersion: task.reviewScopeVersion,
      targetLanguage: task.targetLanguage, promptVersion: PROMPT_VERSION, connection: { baseUrl: connection.baseUrl, model: connection.model, reasoning: connection.reasoning },
      system: sha256(prompt.system), prompt: sha256(prompt.prompt) };
    const logicalStepId = task.logicalStepId ?? task.id;
    const stage = task.reviewStage ?? task.role;
    const requestMaterial = { system: prompt.system, prompt: prompt.prompt, role: task.role, model: connection.model, baseUrl: connection.baseUrl,
      recoveryBinding, projectId: task.projectId, taskId: task.id, logicalStepId, stage, evidenceContinuation: Boolean(staged), targetUnitIds: pending.map(unit => unit.id),
      requestContext: { projectId: task.projectId, taskId: task.id, purpose: task.role } };
    const bindingHash = textRequestBindingHash(requestMaterial);
    const requestsDirectory = path.join(requiredProject(task.projectId).workspaceDir, 'requests');
    let replay;
    if (last?.status === 'receiving' && !last.replayConsumed && last.recoveryBindingHash === bindingHash
        && last.artifact?.directory === path.join(requestsDirectory, last.id) && taskDependenciesFresh(task)) {
      replay = await readUnfinishedTextArtifact({ directory: last.artifact.directory, expectedRequestHash: bindingHash });
    }
    const awaiting = store.textRequestAwaiting(task.projectId, logicalStepId).filter(record => !record.targetUnitIds?.length
      || pending.some(unit => record.targetUnitIds.includes(unit.id)));
    if (awaiting.some(record => !replay || record.requestId !== last.id)) {
      throw textStopError('TEXT_REQUEST_AWAITING', '上次发送缺少可核对的回执，已保留账目与未完成目标。', 'unconfirmed-send');
    }
    const started = Date.now();
    let lastProgress = started;
    const request = replay ? { ...last, replayConsumed: true } : { id: randomUUID(), startedAt: now(), requested: pending.length, recoveryBindingHash: bindingHash,
      inputCharacters: requestPromptCharacters(prompt), status: 'receiving',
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
      task = { ...task, ...patch, requestHistory: [...previous, { ...request }] };
      store.putTask(task.projectId, task); onTask(task);
      if (!quiet) emit();
    };
    if (!replay) save({ requestCount: (task.requestCount ?? 0) + 1, ...(prompt.wire ? { textWireState: prompt.wire.state } : {}) });
    else save({});
    let simulatedReservation, managedTransport = false;
    const reserveSend = ({ index, reservation }) => {
      assertTargetsFresh();
      managedTransport = true;
      if (index === 1 && simulatedReservation) return simulatedReservation;
      return store.reserveTextSend(task.projectId, { ...ledgerBinding, index, budget, reservation });
    };
    const onDispatched = ({ index }) => observeLedger({ index, dispatched: true });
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
    const candidateBindings = () => pending.some(unit => candidates.get(unit.id)?.requestId === request.id) ? {
      candidateReadBindings: { ...task.candidateReadBindings, [request.id]: {
        targets: recoveryBinding.targets, evidence: staged?.receipts ?? task.evidenceReadReceipts ?? [],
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
        response = { ...receiveTextResponse(replay.text, { wire: prompt.wire, finishReason: replay.finishReason ?? 'interrupted' }),
          finishReason: replay.finishReason ?? 'interrupted' };
      } else {
        await artifact.observe({ type: 'cooldown' });
        await cooldown.wait(connectionKey(connection), queueSignal);
        queueSignal.throwIfAborted();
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
        const capacity = assertTextRequestCapacity({ connection, system: prompt.system, prompt: prompt.prompt, unitIds: pending.map(unit => unit.id) });
        request.capacity = { estimatedInputTokens: capacity.estimatedInputTokens, contextWindow: capacity.contextWindow,
          maxOutputTokens: capacity.maxOutputTokens, capacitySource: capacity.capacitySource, overLimit: false };
        save({});
        if (provider !== sdkProvider && budget.maxTokens == null && budget.maxCost == null) {
          simulatedReservation = store.reserveTextSend(task.projectId, { ...ledgerBinding, index: 1, budget });
          if (!simulatedReservation.ok) throw textStopError('TEXT_REQUEST_BUDGET_STOP', '文字请求预算已停止，已保存当前材料与进度。', simulatedReservation.reason);
        }
        if (provider !== sdkProvider && !simulatedReservation) {
          throw textStopError('TEXT_REQUEST_BUDGET_STOP', '当前文字提供方无法核验硬预算。', 'unverified-transport');
        }
        try { response = await provider({ role: task.role, connection, ...prompt, signal, queueSignal, textRequestBudget: budget, reserveSend, onDispatched,
          onTransport: observeTransport,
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
      // A paid response keeps its accounting even when the host rejects its text afterwards.
      Object.assign(request, providerFailure(response));
      task = { ...task, ...deliverStaged() };
      if (response?.evidenceRequests?.length && requestContext) {
        // A request for more evidence is provisional; earlier independent candidates stay saved.
        for (const unit of pending) candidates.delete(unit.id);
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now(), evidenceQuery: true });
        const actualUnits = currentEvidenceUnits(task, allUnits);
        const resolved = evidencePage(response.evidenceRequests, task, pending, actualUnits, requestContext, connection, accepted,
          response.readingNotes ?? task.readingNotes);
        const counts = { evidenceRounds: 1, evidenceQueries: response.evidenceRequests.length, localPages: resolved.pageReads, pageHits: resolved.pageHits };
        const readNoProgress = resolved.progress ? 0 : (task.readNoProgress ?? 0) + 1;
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
          observeLedger({ ...counts, locallyResolved: true });
          save({ dependencies, dependencyHash: dependencyHash(dependencies),
            ...(resolved.progress ? { windowAttempts: 0 } : {}),
            evidenceRounds: (task.evidenceRounds ?? 0) + 1, readNoProgress,
            ...(typeof response.readingNotes === 'string' && response.readingNotes.trim() ? { readingNotes: response.readingNotes } : {}),
            ...(answers.length ? { pendingEvidencePage: { answers, units, storyReceipts, checkpoint: readingCheckpoint, readMaterialHashes, localReceipts,
              requests: clone(response.evidenceRequests), receipts: combineReceipts(task.evidenceReadReceipts ?? [], resolved.receipts) } }
              : { readingCheckpoint }),
            ...(localReceipts.length ? { localReadingReceipts: [...(task.localReadingReceipts ?? []), ...localReceipts] } : {}),
            ...(localStop ? { textStop: { code: localStop.code, message: localStop.message, reason: localStop.stopReason } } : {}),
            candidateRecords: [...candidates.values()] }, true);
          if (localStop) addIssue(task.projectId, 'semantic-evidence', errorMessage(localStop), undefined, 'warning', { code: localStop.code });
        });
        emit();
        await artifact.observe({ type: 'locally-resolved' });
        await artifact.observe({ type: 'evidence-processed', ...counts });
        request.artifact = await artifact.finish(response);
        save({});
        // An evidence round is only usable while every read stays valid: a query answer can change when
        // new project material appears, so this check stays project-wide.
        if (!task.reviewRoundId && !taskMaterialFresh(task)) throw Object.assign(new Error('补查期间文字资料已有更新，正在按最新资料重新安排'), { code: 'REVISION_CONFLICT' });
        allUnits = actualUnits;
        semanticReceipts = [...semanticReceipts, ...resolved.receipts];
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
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now() });
        const semanticCandidate = response.semanticDecisions?.length ? { requestId: request.id,
          decisions: clone(response.semanticDecisions), receipts: clone(semanticReceipts),
          inputRevisions: pending.map(unit => ({ id: unit.id, revision: unit.revision, sourceHash: unit.sourceHash })) } : undefined;
        store.transaction(task.projectId, () => {
          observeLedger({ locallyResolved: true });
          save({ candidateRecords: [...candidates.values()], ...candidateBindings(), textStop: undefined,
            responseSummary: { requested: pending.length, returned: request.returned, accepted: candidates.size, finishReason: response.finishReason },
            ...(request.newValidIds?.length ? { windowAttempts: 0, readNoProgress: 0 } : {}),
            ...(review ? { reviewCandidate: review, reviewedUnitIds: [...new Set([...(task.reviewedUnitIds ?? []),
              ...review.reviewedIds.filter(id => candidates.has(id))])] } : {}),
            ...(semanticCandidate ? { semanticCandidates: [...(task.semanticCandidates ?? []), semanticCandidate] } : {}) }, true);
        });
        emit();
        await artifact.observe({ type: 'locally-resolved' });
        request.artifact = await artifact.finish(response);
        save({});
        return [...checkpoint.errors, ...(review?.errors ?? []).map(error => error.message)];
      }
    } catch (error) {
      if (error.completedRecords?.length) {
        admitTerminal(error.completedRecords);
        bindNameReviews(undefined, false);
      }
      const info = asError(error);
      const capacityFailure = textCapacityFailure(error);
      const invalidated = new Set((error.invalidatedIds ?? []).filter(id => pending.some(unit => unit.id === id)));
      for (const id of invalidated) if (!rejectedEntries.has(id)) rejectedEntries.set(id, { unitId: id, message: errorMessage(error) });
      request.rejectedEntries = [...rejectedEntries.values()];
      const invalidGroups = new Set(pending.filter(unit => invalidated.has(unit.id)).map(unit => unit.context?.syncGroup).filter(Boolean));
      for (const unit of pending) if (invalidated.has(unit.id) || invalidGroups.has(unit.context?.syncGroup)) candidates.delete(unit.id);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      if (task.reviewRoundId && error.partialReview) {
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
        const saved = new Set([...(task.reviewedUnitIds ?? []), ...partial.reviewedIds].filter(id => candidates.has(id)));
        save({ reviewedUnitIds: [...saved], reviewCandidate: partial,
          reviewIssues: [...(task.reviewIssues ?? []), ...partial.issues], candidateRecords: [...candidates.values()], ...candidateBindings() });
      }
      Object.assign(request, { status: signal.aborted || textPausePending(task.projectId) ? 'cancelled' : 'failed', elapsedMs: Date.now() - started,
        finishedAt: now(), error: errorMessage(error), ...(info.code ? { code: info.code } : {}), ...(info.status ? { httpStatus: info.status } : {}),
        ...providerFailure(error), ...(capacityFailure ? { capacityFailure } : {}) });
      if (isTransientRequestFailure(error)) cooldown.defer(connectionKey(connection), error, task.transportWindowAttempts ?? 0);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      save({ ...(textStructureFailure(error) && !durableTextStop(error) ? deliverStaged() : {}),
        candidateRecords: [...candidates.values()], ...candidateBindings(), error: errorMessage(error), lastFailure: failureDetails(error, request),
        ...(durableTextStop(error) ? { textStop: { code: error.code, message: errorMessage(error), reason: error.stopReason,
          ...(requiresBudgetReconfiguration(error.stopReason) ? { budgetBinding } : {}) } } : {}) });
      if (signal.aborted && (error === signal.reason || error?.name === 'AbortError' || error?.category === 'cancelled')) {
        // An explicit local pause ends this receive window. The send and its unknown fee stay charged
        // to the task, and only the still-unaccepted targets can be resumed by the user.
        await artifact.observe({ type: 'locally-resolved' });
      }
      request.artifact = await artifact.fail(error, response);
      save({});
      if (error.code === 'READ_NO_PROGRESS') addIssue(task.projectId, 'semantic-evidence', errorMessage(error));
      if (textStructureFailure(error) && request.newValidIds?.length) save({ windowAttempts: 0 });
      throw error;
    }
    if (localStop) throw localStop;
    return requestRecords({ task, pending, candidates, validate, connection, prompt, signal, onTask, allUnits, semanticReceipts, requestContext });
  }
  function reviewCandidateVersion(projectId, stage) {
    // Only earlier stages overlay translations. This stage's accepted targets are filtered per page.
    if (stage === 'scene') return 0;
    const writes = reviewWrites.get(projectId), scene = writes?.get('scene') ?? 0;
    return stage === 'consistency' ? scene : Math.max(scene, writes?.get('consistency') ?? 0);
  }

  async function executeReviewTask(initial, signal) {
    const projectId = initial.projectId;
    let task = { ...initial, status: 'running' };
    const round = await loadRound(projectId);
    if (!round || round.id !== task.reviewRoundId || round.stage !== task.reviewStage) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const { stage, story } = round;
    const unitVersion = store.unitVersion(projectId), candidateVersion = reviewCandidateVersion(projectId, stage);
    const viewIsCurrent = () => {
      const pointer = requiredProject(projectId).textRound, checked = roundChecks.get(projectId), cached = roundCache.get(projectId);
      return pointer?.id === round.id && pointer.phase === stage && cached?.path === pointer.path && cached.round === round
        && checked?.id === round.id && checked.version === unitVersion && store.unitVersion(projectId) === unitVersion
        && reviewCandidateVersion(projectId, stage) === candidateVersion;
    };
    if (!viewIsCurrent()) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const tasks = store.tasks(projectId, { reviewRoundId: round.id });
    const scope = (stage === 'resolve' ? reviewResolutionScopes(round, tasks) : reviewScopes(round, stage, tasks)).find(item => item.id === task.reviewScopeId);
    if (!scope) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    let snapshot = reviewViews.get(round);
    if (snapshot?.stage !== stage || snapshot.unitVersion !== unitVersion || snapshot.candidateVersion !== candidateVersion) {
      const view = reviewView(round, tasks, stage);
      snapshot = { stage, unitVersion, candidateVersion, view, byId: new Map(view.units.map(unit => [unit.id, unit])),
        get selectReferences() { return this.selector ??= createRequestReferenceSelector(view.units, { story }); } };
      reviewViews.set(round, snapshot);
    }
    const { view, byId } = snapshot;
    if (reviewScopeVersion(round, scope, tasks, stage, byId) !== task.reviewScopeVersion) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const reviewTerms = task.reviewStage === 'scene' ? round.glossary : reviewGlossary(round, tasks);
    const scopeUnits = task.unitIds.map(id => byId.get(id)).filter(Boolean), targets = new Set(task.unitIds);
    const linkedGroups = new Set(scopeUnits.map(unit => unit.context?.syncGroup).filter(Boolean));
    const linkedReferences = linkedGroups.size ? view.units.filter(unit => !targets.has(unit.id) && linkedGroups.has(unit.context?.syncGroup)) : [];
    const readOnlyPeers = requiredProject(projectId).runConfig.mode === 'review-issues' || scope.lockedNameChecks?.length;
    const readOnlyUnitIds = new Set(linkedReferences.filter(unit => readOnlyPeers || isAutomationProtected(unit)).map(unit => unit.id));
    const references = [...new Set([...readOnlyUnitIds, ...scope.readIds])].filter(id => !targets.has(id)).slice(0, 32).map(id => byId.get(id)).filter(Boolean);
    const reviewedUnitIds = new Set(task.reviewedUnitIds ?? task.reviewCandidate?.reviewedIds ?? []);
    const candidates = new Map(verifiedCandidates(task).filter(record => reviewedUnitIds.has(record.id)).map(record => [record.id, record]));
    retainFreshCandidates(task, view.units, candidates);
    for (const id of reviewedUnitIds) if (!candidates.has(id)) reviewedUnitIds.delete(id);
    const connection = await connectionFor('proofreading', task.connection);
    const validate = (unit, translation) => validateTextTranslation(unit, translation, { submitted: translation !== unit.translation, targetLanguage: task.targetLanguage });
    function saveReviewPage(complete) {
      const issues = [...new Map([...(task.reviewIssues ?? []), ...(task.reviewCandidate?.issues ?? [])]
        .filter(issue => candidates.has(issue.unitId)).map(issue => [sha256([issue.unitId, issue.kind, issue.message]), issue])).values()];
      const records = [...candidates.values()];
      store.putTask(projectId, { ...task, status: complete ? 'succeeded' : 'queued', candidateRecords: records,
        reviewedUnitIds: [...reviewedUnitIds], reviewIssues: issues, reviewCandidate: { ...task.reviewCandidate, issues },
        windowAttempts: 0, transportWindowAttempts: 0, reviewChangedIds: changedReviewIds(records, scopeUnits),
        ...(complete ? { finishedAt: now() } : {}), acceptedAt: undefined });
      saveReviewProgress(projectId, round); emit();
    }
    while ((task.windowAttempts ?? 0) < textWindowLimit) {
      const attempt = task.windowAttempts ?? 0;
      if (signal.aborted || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, windowAttempts: attempt + 1, startedAt: now() }; store.putTask(projectId, task);
      let requestedUnits = [];
      try {
        const remaining = scopeUnits.filter(unit => !candidates.has(unit.id));
        const groups = groupUnits(remaining).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
        // Estimate and send with the identical options. Estimating with a thin option set let the
        // real request carry reviewer scope, story material and notes on top — 90,948 characters
        // against a 14,000 budget, which timed out the first wave and stalled the whole round.
        const accepted = acceptedTextIds(task, candidates);
        const limits = textRequestLimits(connection);
        const issueVersion = reviewWrites.get(projectId)?.get('issues');
        const assertFresh = () => {
          if (!viewIsCurrent() || reviewWrites.get(projectId)?.get('issues') !== issueVersion) {
            throw Object.assign(new Error('校对参考或历史疑点在发送前已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
          }
        };
        assertFresh();
        const referencesForUnits = batch => {
          const ids = new Set(batch.map(unit => unit.id));
          return [...new Map([...snapshot.selectReferences([batch]), ...references].map(unit => [unit.id, unit])).values()]
            .filter(unit => !ids.has(unit.id) && !accepted.has(unit.id));
        };
        const priorQuestions = createReviewQuestionReader(() => store.all('issues', projectId));
        const optionsForUnits = batch => {
          const reason = [scope.reason, ...priorQuestions(batch)].filter(Boolean).join('；');
          return { reviewProtocol: true, maxCharacters: limits.maxCharacters,
            reviewScope: { id: scope.id, stage, version: task.reviewScopeVersion, title: scope.title,
              readCount: scope.readIds.length, ...(reason ? { reason } : {}),
              alternatives: Object.fromEntries(Object.entries(scope.alternatives ?? view.alternatives ?? {}).filter(([id]) => !accepted.has(id))),
              ...(scope.lockedNameChecks?.length ? { lockedNameChecks: scope.lockedNameChecks.filter(check => batch.some(unit => unit.id === check.unitId)) } : {}) },
            story: storyMaterialEntrypoints(story, batch.map(unit => unit.id)),
            terminologyHints: terminologyHints(reviewTerms, batch),
            evidenceResults: projectEvidenceReplies(task.evidenceReplies ?? [], accepted), readingNotes: task.readingNotes };
        };
        const units = packRequestBatches(groups, { role: 'proofreading', targetLanguage: task.targetLanguage, allUnits: view.units,
          story, connection, maxUnits: task.retryMaxUnits ?? limits.maxUnits,
          referenceSelector: groups => referencesForUnits(groups.flat()), glossaryForUnits: batch => relevantGlossary(reviewTerms, batch),
          promptOptions: optionsForUnits, maxBatches: 1 })[0] ?? [];
        if (!units.length) { saveReviewPage(true); return; }
        const { prompt, promptOptions, glossary, references: pageReferences } = preparedRequestBatch(units);
        requestedUnits = units;
        const invalid = await requestRecords({ task, pending: units, candidates, validate, connection, prompt, signal, allUnits: view.units,
          requestContext: { role: 'proofreading', references: pageReferences, glossary, promptOptions, story, readOnlyUnitIds, assertFresh },
          onTask: next => { task = next; } });
        if (signal.aborted || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        retainFreshCandidates(task, currentEvidenceUnits(task, view.units), candidates);
        const pageCandidates = new Map(units.filter(unit => candidates.has(unit.id)).map(unit => [unit.id, candidates.get(unit.id)]));
        const reconciled = reconcileCandidates({ units, allUnits: view.units, candidates: pageCandidates, validate, normalize: normalizeFragmentTranslation });
        for (const unit of units) if (!pageCandidates.has(unit.id)) candidates.delete(unit.id);
        const acceptedIds = new Set(reconciled.accepted.map(unit => unit.id));
        for (const id of task.reviewCandidate?.reviewedIds ?? []) if (acceptedIds.has(id)) reviewedUnitIds.add(id);
        task = { ...task, reviewedUnitIds: [...reviewedUnitIds], candidateRecords: [...candidates.values()] };
        store.putTask(projectId, task);
        if (!acceptedIds.size && (reconciled.remaining.length || invalid.length)) throw Object.assign(new Error([...invalid, ...reconciled.errors, '校对结果尚未覆盖本页目标'].join('；')), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        if (store.one('tasks', task.id)?.status === 'stale') return;
        saveReviewPage(scopeUnits.every(unit => candidates.has(unit.id))); return;
      } catch (error) {
        if (store.one('tasks', task.id)?.status === 'stale') return;
        if (error.code === 'PRESEND_STALE') { store.putTask(projectId, { ...task, status: 'stale' }); return; }
        for (const id of task.reviewedUnitIds ?? []) if (candidates.has(id)) reviewedUnitIds.add(id);
        for (const id of candidates.keys()) if (!reviewedUnitIds.has(id)) candidates.delete(id);
        task = { ...task, error: errorMessage(error), candidateRecords: [...candidates.values()], reviewedUnitIds: [...reviewedUnitIds],
          reviewChangedIds: changedReviewIds([...candidates.values()], scopeUnits),
          reviewIssues: (task.reviewIssues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)),
          ...(task.reviewCandidate ? { reviewCandidate: { ...task.reviewCandidate,
            reviewedIds: [...reviewedUnitIds], issues: (task.reviewCandidate.issues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)) } } : {}) };
        if (signal.aborted || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        const info = asError(error);
        if (durableTextStop(error)) {
          task = { ...task, status: 'paused', textStop: task.textStop?.code === error.code ? task.textStop
            : { code: error.code, message: errorMessage(error), reason: error.stopReason } };
          store.putTask(projectId, task);
          pauseAfterTextResponses(task, error); saveReviewProgress(projectId, round); return;
        }
        if (hostFailure(error)) {
          store.putTask(projectId, { ...task, status: 'paused' });
          pauseAfterTextResponses(task, error); saveReviewProgress(projectId, round); return;
        }
        if (isTransientRequestFailure(error)) {
          task = { ...task, windowAttempts: attempt, transportWindowAttempts: (task.transportWindowAttempts ?? 0) + 1 };
          store.putTask(projectId, task);
          if (task.transportWindowAttempts < textWindowLimit) continue;
          store.putTask(projectId, { ...task, status: 'paused' });
          pauseAfterTextResponses(task, error); saveReviewProgress(projectId, round); return;
        }
        if (!info.global && (task.windowAttempts ?? attempt + 1) < textWindowLimit && !stopsTextWindow(error)
            && !['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(error.code)) { store.putTask(projectId, task); continue; }
        if (error.code === 'MODEL_OUTPUT_TRUNCATED' && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) {
          task = { ...task, windowAttempts: 0, transportWindowAttempts: 0 };
          store.putTask(projectId, task); continue;
        }
        const smallerBatch = error.code === 'MODEL_OUTPUT_TRUNCATED' ? truncatedBatchLimit(task, requestedUnits, candidates) : undefined;
        if (smallerBatch !== undefined && attempt + 1 < textWindowLimit) {
          task = { ...task, retryMaxUnits: smallerBatch };
          store.putTask(projectId, task); continue;
        }
        if (textStructureFailure(error) && error.code !== 'READ_NO_PROGRESS' && !settings.pauseOnLocalFailure
            && [...reviewedUnitIds].some(id => candidates.has(id))) {
          store.putTask(projectId, { ...task, status: 'skipped', finishedAt: now(), candidateRecords: [...candidates.values()],
            reviewedUnitIds: [...reviewedUnitIds], lastFailure: failureDetails(error, task.requestHistory?.at(-1)) });
          for (const unit of scopeUnits) if (!reviewedUnitIds.has(unit.id) || !candidates.has(unit.id))
            addIssue(projectId, 'local-skip', '此条校对未完成，已保留当前译文，可在问题文字中重试。', unit.id, 'warning', failureDetails(error));
          saveReviewProgress(projectId, round); emit(); return;
        }
        if (textStructureFailure(error) || info.global || settings.pauseOnLocalFailure || stopsTextWindow(error) || ['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(error.code)) {
          store.putTask(projectId, { ...task, status: 'paused' });
          pauseAfterTextResponses(task, error);
        } else {
          store.putTask(projectId, { ...task, status: 'skipped', finishedAt: now() });
          for (const unit of scopeUnits) if (!reviewedUnitIds.has(unit.id)) addIssue(projectId, 'review-evidence', task.error, unit.id);
        }
        saveReviewProgress(projectId, round);
        return;
      }
    }
  }
  async function executeTask(initial, signal) {
    const projectId = initial.projectId;
    const material = requiredProject(projectId);
    let task = { ...initial, status: 'running', productionInput: initial.productionInput ?? {
      generation: material.publication?.generation ?? 0, workbenchDir: material.workbenchDir,
      compositeManifestRef: material.publication?.compositeManifestRef } };
    store.putTask(projectId, task); emit();
    if (task.kind === 'image-ocr') return executeImages(task, signal);
    if (task.role === 'technical') return executeTechnical(task, signal);
    if (task.reviewRoundId) return executeReviewTask(task, signal);
    const initialSnapshot = textSnapshot(projectId), allUnits = initialSnapshot.units;
    const inputs = task.input.map(input => initialSnapshot.context.unitById(input.id)).filter(Boolean);
    const eligible = inputs.filter(unit => unit.status === (task.role === 'proofreading' ? 'translated' : 'pending') && !isAutomationProtected(unit));
    let units = retainTaskUnits(task, eligible, allUnits, { current: { get: initialSnapshot.context.unitById } });
    if (!units.length) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const connection = await connectionFor(task.role, task.connection);
    const candidates = new Map(verifiedCandidates(task).map((record) => [record.id, record]));
    const refreshUnits = () => {
      const current = task.input.map(input => store.unit(projectId, input.id)).filter(Boolean);
      units = retainTaskUnits(task, current.filter(unit => unit.status === (task.role === 'proofreading' ? 'translated' : 'pending') && !isAutomationProtected(unit)), current);
    };
    const validateRecord = (unit, translation) => {
      validateTextTranslation(unit, translation, { submitted: task.role === 'translation' || translation !== unit.translation,
        targetLanguage: task.targetLanguage ?? settings.targetLanguage });
    };
    const refreshCandidates = (requireComplete = false) => reconcileCandidates({ units, allUnits: textSnapshot(projectId).units, candidates, validate: validateRecord, normalize: normalizeFragmentTranslation, requireComplete });
    retainFreshCandidates(task, allUnits, candidates, { changedScope: !taskDependenciesFresh(task) });
    refreshCandidates();
    const pauseSample = (error) => {
      const message = errorMessage(error);
      store.putTask(projectId, { ...task, status: 'paused', error: message });
      updateProject(projectId, { status: 'paused', stage: '首批原生回写待处理', lastError: message });
      addIssue(projectId, 'native-sample', message, undefined, 'error');
      for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
    };
    const commitCandidates = async (message, retainMissing = false) => {
      const currentCandidates = () => {
        refreshUnits();
        // Paid tokens stay usable as long as the shared material is unchanged; per-unit CAS and the
        // glossary validator still decide what may be committed.
        if (!taskMaterialFresh(task, { committing: true })) {
          candidates.clear();
          throw Object.assign(new Error('共享资料已更新，正在按最新资料重新安排本批文字'), { code: 'REVISION_CONFLICT' });
        }
        const ready = units.filter(unit => candidates.has(unit.id));
        retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
        if (ready.some(unit => !candidates.has(unit.id))) {
          // Evidence changed after receipt. Keep the unfinished targets available for a fresh request.
          task = { ...task, status: 'queued', candidateRecords: [...candidates.values()], windowAttempts: 0, transportWindowAttempts: 0 };
          store.putTask(projectId, task);
          return;
        }
        return refreshCandidates(true);
      };
      let current = currentCandidates();
      if (!current) return;
      let sampleValidation;
      const project = requiredProject(projectId);
      if (current.accepted.length && task.role === 'translation' && !project.sampleValidation) {
        const { accepted } = current;
        updateProject(projectId, { stage: '首批原生回写小样' });
        const sampleDir = path.join(project.workspaceDir, 'samples', randomUUID(), 'data');
        const translations = accepted.filter((u) => !u.legacyId.startsWith('script:') && !u.legacyId.startsWith('image:')).map((u) => ({ id: u.legacyId, legacyId: u.legacyId, translation: candidates.get(u.id).translation, notes: candidates.get(u.id).notes ?? u.notes }));
        let sample;
        const sampleInput = task.productionInput ?? { workbenchDir: project.workbenchDir, ...project.publication };
        try { sample = await workerCall('build', { projectId, workspaceDir: sampleInput.workbenchDir, compositeManifestRef: sampleInput.compositeManifestRef,
          ...(project.wolfNative ? { gameDir: project.gameDir } : {}),
          outputDir: sampleDir, translations, fontPath: settings.fontPath || undefined }, signal); }
        catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          failure.stage = 'native-sample';
          const rejected = failure.rejectedTranslations;
          const submitted = new Map(accepted.filter(unit => !unit.legacyId.startsWith('script:') && !unit.legacyId.startsWith('image:')).map(unit => [unit.legacyId, unit]));
          const wolfRows = failure.code === 'WOLF_TEXT_ENCODING' && project.wolfNative
            ? await bindWolfRejections(failure, sampleInput.workbenchDir, accepted) : undefined;
          if ((wolfRows?.length || failure.code === 'NATIVE_TEXT_REJECTED' && Array.isArray(rejected) && rejected.length && rejected.length <= 256)
              && rejected.every(row => submitted.has(row.legacyId) && typeof row.reason === 'string' && row.reason.length)) {
            const rejectedIds = new Set(rejected.map(row => submitted.get(row.legacyId).id));
            const groups = new Set(accepted.filter(unit => rejectedIds.has(unit.id)).map(unit => unit.context?.syncGroup).filter(Boolean));
            const retryIds = new Set(units.filter(unit => rejectedIds.has(unit.id) || groups.has(unit.context?.syncGroup)).map(unit => unit.id));
            const evidence = rejected.map(row => { const unit = submitted.get(row.legacyId), record = candidates.get(unit.id); return {
              unitId: unit.id, legacyId: row.legacyId, reason: row.reason.slice(0, 1024),
              translationHash: sha256(record.translation), ...(record.requestId ? { requestId: record.requestId } : {}), at: now() }; });
            for (const id of retryIds) candidates.delete(id);
            const dependencies = task.dependencies ? { ...task.dependencies,
              receipts: task.dependencies.receipts.filter(receipt => receipt.kind !== 'candidate' || !retryIds.has(receipt.id)) } : undefined;
            const message = `原生文字校验拒绝了以下译文，请按原生原因修正，不得新增引擎语法：${rejected.map(row => `${row.legacyId}：${row.reason}`).join('；')}`.slice(0, 4096);
            task = { ...task, candidateRecords: [...candidates.values()], dependencies,
              dependencyHash: dependencies ? dependencyHash(dependencies) : undefined,
              nativeRejections: [...(task.nativeRejections ?? []), ...evidence].slice(-768),
              nativeRepair: { unitIds: [...retryIds], message }, error: message,
              lastFailure: { code: failure.code, category: 'response_structure', at: now() } };
            store.putTask(projectId, task);
            failure.nativeTextRetryable = true;
          }
          throw failure;
        }
        if (signal.aborted) throw new Error('小样验证已暂停');
        sampleValidation = { path: sample.buildDir ?? sampleDir, unitIds: accepted.map((u) => u.id), productionInput: sampleInput, inputHash: sha256([...candidates.values()]), validatedAt: now(), nativeStructure: 'passed', runtime: 'pending' };
        current = currentCandidates();
        if (!current) return;
      }
      const { accepted, remaining } = current;
      store.transaction(projectId, () => {
        const buttonProofs = task.buttonReuse && buttonOptions(requiredProject(projectId));
        const owners = buttonProofs && translationOwners(projectId, activeTranslations(projectId), buttonProofs.targetLanguage);
        const committed = new Map();
        for (const unit of accepted) {
          if (isAutomationProtected(store.unit(projectId, unit.id))) continue;
          const record = candidates.get(unit.id);
          validateRecord(unit, record.translation);
          const notes = modelNotes(unit, record.notes) ?? unit.notes;
          const reservation = task.buttonReuse?.[unit.id];
          const current = reservation && store.unit(projectId, unit.id);
          const sourceResult = current && buttonReuseInputMatches(current, buttonReuseInput(unit))
            && acceptedButtonResult(current, record, notes, reservation, buttonProofs);
          const next = commitUnit(projectId, unit, { translation: record.translation, notes,
            ...(task.role === 'translation' ? { buttonReuseFallback: undefined } : {}),
            ...(sourceResult ? { buttonEquivalence: { ...reservation.proof, representativeId: unit.id, sourceResult } } : {}),
            ...(record.termChoices ? { termChoices: record.termChoices } : {}), status: task.role === 'proofreading' ? 'proofread' : 'translated', skipRole: undefined,
            // A paid answer replaces a fanned-out one, so the provenance marker must not outlive it.
            ...(unit.context?.translationSource ? { context: { ...unit.context, translationSource: undefined, translationSourceUnitId: undefined, fannedOutAt: undefined } } : {}),
            ...(task.reviewCandidate ? { review: { reviewId: task.reviewCandidate.reviewId, reviewedAt: now(),
              status: task.reviewCandidate.states.find(state => state.id === unit.id)?.status ?? 'proofread',
              issues: task.reviewCandidate.issues.filter(issue => issue.unitId === unit.id || issue.unitIds?.includes(unit.id)) } } : {}) }, unit.revision, { semanticIntent: Boolean(sourceResult) });
          committed.set(unit.id, next.revision);
          if (reservation?.targets.length) {
            if (sourceResult) {
              const revision = store.revision(projectId, unit.id, sourceResult.revision);
              distributeButtonResult(projectId, { receipt: sourceResult, revision }, reservation.targets, buttonProofs, owners);
            } else {
              for (const target of reservation.targets) releaseButtonTarget(projectId, store.unit(projectId, target.id), buttonProofs, owners);
            }
          }
        }
        if (task.reviewCandidate) resolveIssues(projectId, ['review-evidence'], accepted.map(unit => unit.id));
        if (task.reviewCandidate) for (const issue of task.reviewCandidate.issues) {
          const ids = issue.unitIds ?? [issue.unitId ?? issue.id].filter(Boolean);
          for (const id of ids.filter(id => accepted.some(unit => unit.id === id))) {
            if (!issue.resolved && !['resolved', 'retained_ambiguity'].includes(issue.status)) addIssue(projectId, 'review-evidence', issue.message ?? issue.description ?? '此处含义已保留，补充上下文后可继续核对', id);
          }
        }
        if (task.semanticCandidates?.length) {
          const current = requiredProject(projectId);
          const { units: actualUnits, context } = textSnapshot(projectId);
          const actualById = new Map(actualUnits.map(unit => [unit.id, unit]));
          let preparation = createSemanticState(current.semanticPreparation);
          for (const batch of task.semanticCandidates) try {
            const used = new Set(batch.decisions.flatMap(decision => [...(decision.scope?.unitIds ?? []), ...(decision.evidenceIds ?? [])]));
            for (const input of batch.inputRevisions.filter(input => used.has(input.id))) {
              const actual = actualById.get(input.id);
              if (!actual || actual.revision !== (committed.get(input.id) ?? input.revision) || actual.sourceHash !== input.sourceHash) {
                throw new Error('语义资料中的文字已由用户更新，已保留当前文字和最新修改。');
              }
            }
            preparation = publishSemanticDecisions(preparation, batch.decisions, { ...buttonOptions(current), units: actualUnits, context, receipts: batch.receipts, actor: 'agent' });
          } catch (error) { addIssue(projectId, 'semantic-evidence', errorMessage(error)); }
          updateProject(projectId, { semanticPreparation: preparation });
        }
        if (!retainMissing && !settings.pauseOnLocalFailure) for (const unit of remaining) {
          const latest = store.unit(projectId, unit.id);
          if (latest.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipRecord(projectId, latest, task.role) });
        }
        const priorCredit = translationTaskCredit(store.one('tasks', task.id) ?? task);
        task = { ...task, candidateRecords: undefined, commitSummary: { committed: accepted.length, remaining: remaining.length, committedAt: now(),
          unitIds: [...new Set([...priorCredit.unitIds, ...accepted.map(unit => unit.id)])], ...(priorCredit.incomplete ? { creditIncomplete: true } : {}) },
          status: remaining.length ? (retainMissing || settings.pauseOnLocalFailure ? 'paused' : 'skipped') : 'succeeded', finishedAt: now(), error: remaining.length ? message : undefined };
        store.putTask(projectId, task);
        if (sampleValidation) updateProject(projectId, { sampleValidation });
      });
      if (sampleValidation) { resolveIssues(projectId, ['native-sample']); addIssue(projectId, 'native-sample', '首批文字已通过原生回写与结构验证；继续处理其余场景。实机游玩验收另行记录。', undefined, 'info'); }
      if (accepted.length) {
        refusals.set(projectId, 0);
        resolveIssues(projectId, ['local-skip'], accepted.map(unit => unit.id));
        // Only this batch's own provider/execution evidence is closed; earlier failures stay in the list.
        resolveTaskIssues(projectId, task.id);
      }
      for (const unit of remaining) addIssue(projectId, 'local-skip', message, unit.id);
      if (remaining.length && settings.pauseOnLocalFailure && !retainMissing) {
        updateProject(projectId, { status: 'paused', stage: '等待重试', lastError: message });
        for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
      } else if (requiredProject(projectId).status === 'running') updateProject(projectId, { stage: task.role === 'translation' ? '翻译' : '校对', lastError: undefined });
    };
    // `attempts` stays cumulative for diagnosis; the paid retry loop runs on a per-continuation window.
    while ((task.windowAttempts ?? 0) < textWindowLimit) {
      const attempt = task.windowAttempts ?? 0;
      if (signal.aborted || closed || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, windowAttempts: attempt + 1, startedAt: now() };
      store.putTask(projectId, task); emit();
      let requestedUnits = [];
      try {
        refreshUnits();
        if (!units.length) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
        retainFreshCandidates(task, textSnapshot(projectId).units, candidates, { changedScope: !taskDependenciesFresh(task) });
        refreshCandidates();
        const remainingUnits = units.filter((unit) => !candidates.has(unit.id));
        const accepted = acceptedTextIds(task, candidates);
        const limits = textRequestLimits(connection);
        const remainingGroups = groupUnits(remainingUnits).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
        const selectReferences = createPendingReferenceSelector(textSnapshot(projectId).units, { story: projectStory(projectId) });
        const referencesForPending = groups => selectReferences(groups).filter(unit => !accepted.has(unit.id));
        const sharedGlossary = relevantGlossary(requiredProject(projectId).nameGlossary, units);
        const optionsForUnits = batch => ({ reviewProtocol: task.role === 'proofreading', maxCharacters: limits.maxCharacters,
          story: storyMaterialEntrypoints(projectStory(projectId), batch.map(unit => unit.id)),
          preparation: freshSemanticPreparation(requiredProject(projectId).semanticPreparation, textSnapshot(projectId)),
          terminologyCandidates: incrementalTerminologyCandidates(textSnapshot(projectId).units, batch, requiredProject(projectId).nameGlossary, task.targetLanguage),
          evidenceResults: projectEvidenceReplies(task.evidenceReplies ?? [], accepted), readingNotes: task.readingNotes });
        const pending = remainingUnits.length ? packRequestBatches(remainingGroups, { connection, role: task.role,
          targetLanguage: task.targetLanguage ?? settings.targetLanguage, allUnits: textSnapshot(projectId).units,
          maxUnits: task.retryMaxUnits ?? limits.maxUnits, maxBatches: 1,
          referenceSelector: referencesForPending, glossaryForUnits: () => sharedGlossary, promptOptions: optionsForUnits })[0] : [];
        const prepared = preparedRequestBatch(pending);
        const context = prepared?.references ?? referencesForPending([pending]);
        const semanticReceipts = [...pending.map(unit => createReadReceipt(unit, { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) })),
          ...context.map(unit => {
            const candidate = candidates.get(unit.id), original = units.find(original => original.id === unit.id);
            const changed = candidate && original && (unit.translation !== original.translation || unit.notes !== original.notes);
            return createReadReceipt(changed ? { ...unit, revision: original.revision + 1 } : unit,
              { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) });
          }), ...(task.dependencies?.receipts ?? []).filter(receipt => receipt.kind === 'query')];
        const promptOptions = prepared?.promptOptions ?? optionsForUnits(pending);
        const promptRole = task.role;
        const prompt = prepared?.prompt ?? taskPrompt(promptRole, pending, task.targetLanguage ?? settings.targetLanguage, context, sharedGlossary, promptOptions);
        const dependencies = task.requestHistory?.at(-1)?.status === 'receiving' && taskDependenciesFresh(task) ? task.dependencies
          : createDependencySnapshot({ units, referenceUnits: context, candidateRecords: [...candidates.values()], glossary: requiredProject(projectId).nameGlossary,
          receipts: task.pendingEvidencePage?.receipts ?? task.evidenceReadReceipts ?? [],
          preparation: promptOptions.preparation, modelMaterial: prompt.material, promptVersion: PROMPT_VERSION, targetLanguage: task.targetLanguage });
        task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) }; store.putTask(projectId, task);
        requestedUnits = pending;
        const invalid = pending.length ? await requestRecords({ task, pending, candidates, validate: validateRecord, connection,
          prompt, signal, allUnits: textSnapshot(projectId).units, semanticReceipts,
          requestContext: { role: promptRole, references: context, glossary: sharedGlossary, promptOptions }, onTask: next => { task = next; } }) : [];
        if (signal.aborted || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        refreshUnits(); invalid.push(...refreshCandidates().errors);
        task = { ...task, candidateRecords: [...candidates.values()] };
        store.putTask(projectId, task);
        const missing = units.filter((unit) => !candidates.has(unit.id));
        const message = missing.length ? `本批还需补齐 ${missing.length} 个 ID：${missing.map((u) => u.id).join('、')}${invalid.length ? `。待修正条目：${invalid.join('；')}` : ''}` : undefined;
        if (missing.length && pending.length < remainingUnits.length && pending.every(unit => candidates.has(unit.id))) {
          task = { ...task, windowAttempts: 0, transportWindowAttempts: 0 }; store.putTask(projectId, task); continue;
        }
        if (missing.length) throw Object.assign(new Error(message), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        await commitCandidates(message);
        return;
      } catch (error) {
        if (signal.aborted || closed || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused', error: '任务已暂停' }); return; }
        if (error.code === 'PRESEND_STALE' && attempt + 1 < textWindowLimit) {
          // Nothing was sent: replan this batch against the state that changed and try again.
          retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
          task = { ...task, dependencies: undefined, candidateRecords: [...candidates.values()], error: undefined };
          store.putTask(projectId, task); continue;
        }
        if (error.code === 'REVISION_CONFLICT' || error.code === 'PRESEND_STALE') {
          store.putTask(projectId, { ...task, status: 'stale', error: errorMessage(error) });
          return;
        }
        if (error.stage === 'native-sample') {
          // Receiving the same text again is not progress when the native writer still rejects it.
          if (error.nativeTextRetryable) { task = { ...task, windowAttempts: attempt + 1 }; store.putTask(projectId, task); }
          if (error.nativeTextRetryable && attempt + 1 < textWindowLimit) continue;
          pauseSample(error);
          return;
        }
        const info = asError(error);
        const message = errorMessage(error);
        task = { ...task, error: message }; store.putTask(projectId, task);
        if (durableTextStop(error)) {
          task = { ...task, textStop: task.textStop?.code === error.code ? task.textStop : { code: error.code, message, reason: error.stopReason } };
          if (candidates.size) {
            try { await commitCandidates(message, true); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (task.status === 'succeeded') return;
          }
          store.putTask(projectId, { ...task, status: 'paused' });
          pauseAfterTextResponses(task, error); return;
        }
        if (hostFailure(error)) {
          store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (error.code === 'MODEL_OUTPUT_TRUNCATED') {
          const remainingCount = units.filter(unit => !candidates.has(unit.id)).length;
          if (remainingCount && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) {
            task = { ...task, windowAttempts: 0, transportWindowAttempts: 0 };
            store.putTask(projectId, task); continue;
          }
          const smallerBatch = truncatedBatchLimit(task, requestedUnits, candidates);
          if (remainingCount && smallerBatch !== undefined && attempt + 1 < textWindowLimit) {
            task = { ...task, truncatedPending: remainingCount,
              retryMaxUnits: smallerBatch }; store.putTask(projectId, task); continue;
          }
          if (candidates.size) {
            try { await commitCandidates(message); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (store.one('tasks', task.id)?.status === 'succeeded') return;
          }
          store.putTask(projectId, { ...(store.one('tasks', task.id) ?? task), status: 'paused', error: message, candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (isTransientRequestFailure(error)) {
          task = { ...task, windowAttempts: attempt, transportWindowAttempts: (task.transportWindowAttempts ?? 0) + 1 };
          store.putTask(projectId, task);
          if (task.transportWindowAttempts < textWindowLimit) continue;
          store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (textStructureFailure(error)) {
          refreshCandidates();
          if (units.every(unit => candidates.has(unit.id))) { await commitCandidates(); return; }
          if (error.code !== 'READ_NO_PROGRESS' && (task.windowAttempts ?? attempt + 1) < textWindowLimit) continue;
          if (error.code !== 'READ_NO_PROGRESS' && !settings.pauseOnLocalFailure
              && (candidates.size || translationTaskCredit(task).unitIds.length)) {
            try { await commitCandidates(message); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            return;
          }
          if (candidates.size) {
            try { await commitCandidates(message, true); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (task.status === 'succeeded') return;
          } else store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [] });
          pauseAfterTextResponses(task, error); return;
        }
        const refused = info.code === 'MODEL_REFUSAL';
        const refusalCount = refused && attempt >= 2 ? (refusals.get(projectId) ?? 0) + 1 : 0;
        if (refused && attempt >= 2) refusals.set(projectId, refusalCount);
        const allTasksRefused = refused && !store.units(projectId).some((unit) => !task.unitIds.includes(unit.id) && (unit.status === 'pending' || (task.role === 'proofreading' && unit.status === 'translated')));
        if (info.global || ['TEXT_GROUP_CAPACITY_EXCEEDED', 'TEXT_REQUEST_CAPACITY_EXCEEDED'].includes(error.code) || (stopsTextWindow(error) && info.code !== 'READ_NO_PROGRESS') || (refused && attempt >= 2 && (refusalCount >= 3 || allTasksRefused))) {
          const failure = { taskId: task.id, ...failureDetails(error, task.requestHistory?.at(-1)) };
          // Provider and refusal pauses are environmental, not textual: the next continue may retry them.
          store.putTask(projectId, { ...task, status: 'paused', error: message, lastFailure: failure });
          addIssue(projectId, info.code === 'MODEL_REFUSAL' ? 'model-refusal' : 'provider', message, undefined, 'error', failure);
          pauseAfterTextResponses(task, error);
          return;
        }
        task = { ...task, error: message };
        store.putTask(projectId, task);
        if (attempt + 1 < textWindowLimit && info.code !== 'READ_NO_PROGRESS') continue;
        if (candidates.size) {
          try { await commitCandidates(message); }
          catch (failure) { if (failure.stage === 'native-sample') pauseSample(failure); else throw failure; }
          return;
        }
        if (settings.pauseOnLocalFailure) {
          // The unit stays pending for retry, but the failed cycle is counted so that repeated
          // continuations cannot bill the same unchanged text without bound.
          store.transaction(projectId, () => {
            for (const unit of units) { const latest = store.unit(projectId, unit.id); if (latest?.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipCycle(projectId, latest, task.role) }); }
            store.putTask(projectId, { ...task, status: 'paused', error: message, lastFailure: failureDetails(error, task.requestHistory?.at(-1)) });
          });
          updateProject(projectId, { status: 'paused', stage: '等待重试', lastError: message });
          for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
        } else {
          store.transaction(projectId, () => {
            for (const unit of units) { const latest = store.unit(projectId, unit.id); if (latest.revision === unit.revision && !isAutomationProtected(latest)) store.putUnit(projectId, { ...latest, ...skipRecord(projectId, latest, task.role) }); }
            store.putTask(projectId, { ...task, status: 'skipped', error: message, finishedAt: now() });
          });
        }
        for (const unit of units) addIssue(projectId, 'local-skip', message, unit.id, 'warning', failureDetails(error, task.requestHistory?.at(-1)));
        return;
      }
    }
  }


  async function deferRemainingAdaptation(projectId, signal) {
    const project = requiredProject(projectId);
    if (!(project.prepared || project.nativePrepared) || !store.counts(projectId).total) throw new Error('请先完成可用文字的提取与原样回写检查');
    try { await workerCall('roundtrip', { projectId, workspaceDir: project.workbenchDir }, signal); }
    catch (error) {
      if (!signal?.aborted) updateProject(projectId, { roundtripError: errorMessage(error) });
      throw error;
    }
    updateProject(projectId, { prepared: true, adaptationDeferred: true, roundtripError: undefined,
      technicalPlan: project.technicalPlan ?? { decision: 'verified-partial', summary: '已验证文字继续制作，剩余资源保留原文', selectedCandidateIds: [] },
      stage: '使用已验证文字继续制作', lastError: undefined });
    addIssue(projectId, 'coverage-deferred', `已验证文字继续制作；${describeRemainingCoverage(project.coverage)}。尚未处理的内容保留原文，可继续补漏。`, undefined, 'warning');
  }

  async function executeAdaptation(initial, signal) {
    const projectId = initial.projectId;
    let project = requiredProject(projectId);
    const task = { ...initial, status: 'running', attempts: initial.attempts + 1,
      ...(project.adaptationRequest?.missingClues ? { missingClues: project.adaptationRequest.missingClues } : {}) };
    if (!initial.reconciliationOnly) store.putTask(projectId, task);
    // Coverage is settled when the ledger itself reports a terminal state; a ledger that still lists
    // a trigger or an unresolved candidate keeps adapting whatever the per-job outcomes say.
    const coverageSettled = coverage => {
      if (!coverage) return false;
      if (!coverage.needsAdaptation || coverage.completeness === 'complete') return true;
      return !(coverage.triggers?.length) && (coverage.summary?.unresolvedCandidates ?? 0) === 0;
    };
    // Adapter-required candidates are kept out of the trigger list on purpose, so a settled ledger can still
    // hide an unresolved expression. They buy one planned attempt instead of owed coverage: this widens only
    // "should a job be planned", never "is the project settled", so an unsolvable adapter cannot pin a stage.
    const adapterAttemptPending = coverage => (coverage?.summary?.adapterCandidates ?? 0) > 0;
    const reservations = new Set();
    const acquireSlot = ({ worker: slot, signal: admissionSignal }) => {
      if (slot === 0) { admissionSignal.throwIfAborted(); return () => {}; }
      return new Promise((resolve, reject) => {
        const id = `adaptation:${task.id}:${slot}`;
        const clean = () => { taskSlotWaiters.delete(attempt); admissionSignal.removeEventListener('abort', cancel); };
        const cancel = () => { clean(); reject(admissionSignal.reason ?? Object.assign(new Error('技术任务已停止'), { name: 'AbortError' })); };
        const attempt = () => {
          if (admissionSignal.aborted || closing || closed || !active.has(task.id)) { cancel(); return; }
          if (active.size >= settings.concurrency) return;
          clean();
          active.set(id, { projectId, controller: active.get(task.id).controller }); reservations.add(id);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true; reservations.delete(id); active.delete(id); wake();
          });
        };
        taskSlotWaiters.add(attempt); admissionSignal.addEventListener('abort', cancel, { once: true });
        if (admissionSignal.aborted) cancel(); else wake();
      });
    };
    let nativeWorkDir;
    const repairRequired = project.adaptationRequest?.kind === 'build-repair';
    const incrementalRecheck = project.adaptationRequest?.kind === 'incremental-recheck';
    let commit = Promise.resolve(), roundAdded = 0, writerReplaced = false, budgetOwner;
    try {
      budgetOwner = budgetFor(project);
      budgetOwner.reconcile();
      const connection = initial.reconciliationOnly ? undefined : await connectionFor('technical', task.connection);
      const technicalDir = path.join(project.workspaceDir, 'technical', project.adaptationRequest.id);
      await recoverAdaptationBudget({ owner: budgetOwner, directory: technicalDir, signal });
      nativeWorkDir = path.join(technicalDir, 'adapter-workbench');
      const sourceRoot = project.prepared || project.nativePrepared ? (project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.')) : project.gameDir;
      const sourceRoots = [...new Set([sourceRoot, path.resolve(project.gameDir, project.resourceRoot ?? '.'), ...(project.technicalSourceRoots ?? [])])];
      const sourceCopyPath = path.join(technicalDir, 'source');
      const resourceJobs = repairRequired || incrementalRecheck ? [] : planAdaptationJobs(project.coverage, { partition: Boolean(project.prepared || project.nativePrepared),
        scopeRequests: project.adaptationRequest.scopeRequests ?? [] });
      const files = resourceJobs.length && resourceJobs.every(job => job.files?.length)
        ? [...new Set(resourceJobs.flatMap(job => job.files))] : undefined;
      const copySourceFiles = (files, { workDir } = {}) => createAdaptationSource({ gameDir: sourceRoot, sourceRoots,
        outputDir: sourceCopyPath, files, dependencyWorkDir: workDir, returnDetails: true, signal });
      if (!initial.reconciliationOnly) updateProject(projectId, { stage: '核对技术资源', adaptationProgress: { ...project.adaptationProgress, status: 'copying', attempts: 0, addedUnits: 0, blocked: false } });
      const sourceDir = await createAdaptationSource({ gameDir: sourceRoot, sourceRoots, outputDir: sourceCopyPath, files, signal,
        onProgress: ({ copied, reused = 0, processed, total }) => { if (!signal.aborted && !closed) updateProject(projectId, { stage: `技术资源 ${processed ?? copied} / ${total ?? copied} · 复用 ${reused} · 补齐 ${copied}` }); },
      });
      const checkOriginalSources = async writeSet => {
        const sources = JSON.parse(await readFile(`${sourceCopyPath}.snapshot.json`, 'utf8'));
        for (const file of writeSet) {
          const original = sources.files.find(row => row.relative === file);
          if (!original) throw Object.assign(new Error('接入资源缺少真实来源绑定'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
          const root = (sources.sourceRoots ?? [sources.source])[original.sourceIndex ?? 0];
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(await checkedAdapterPath(root, file))) { signal.throwIfAborted(); digest.update(chunk); }
          if (digest.digest('hex') !== original.sha256) throw Object.assign(new Error('原版资源在接受后已变化，保留配方等待重验'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
        }
      };
      if (project.nativeStage?.path) {
        const relative = path.relative(project.workspaceDir, project.nativeStage.path);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('原生暂存结果需要位于当前项目内');
        const staged = JSON.parse(await readFile(project.nativeStage.path, 'utf8'));
        await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(project.workspaceDir, 'nr'), ...staged });
      }
      const acceptanceDirectory = path.join(technicalDir, 'accepted-receipts');
      const capabilities = await (await getLab()).describeVerificationCapabilities?.();
      if (capabilities?.fingerprint) updateProject(projectId, { verificationCapabilityFingerprint: capabilities.fingerprint });
      const acceptance = createAcceptanceLedger({ store, projectId, adaptationRequestId: project.adaptationRequest.id });
      const publication = () => requiredProject(projectId).publication ?? { generation: 0, workbenchDir: requiredProject(projectId).workbenchDir };
      const nextPublication = patch => ({ ...publication(), ...patch, generation: publication().generation + 1 });
      let lastCoverage;
      const refreshCoverage = async (extraUnits = [], decisions = requiredProject(projectId).coverageDecisions ?? []) => {
        const current = requiredProject(projectId), snapshot = textSnapshot(projectId);
        const existing = snapshot.legacyById ??= new Map(snapshot.units.map(unit => [unit.legacyId ?? unit.id, unit]));
        const additional = extraUnits.filter(unit => {
          const previous = existing.get(unit.legacyId ?? unit.id);
          return !previous || previous.source !== unit.source
            || adaptationUnitLocationKey(previous) !== adaptationUnitLocationKey(unit);
        });
        const coverage = { ...await scanResources({ projectId, rootDir: sourceRoot, sourceRoots: sourceRoots.slice(1), decisions,
          inventory: { ...current.inventory, coverage: current.inventory?.nativeCoverage },
          units: [...snapshot.units, ...additional], signal }), stale: false, addedUnitsSinceScan: 0 };
        lastCoverage = { coverage, version: snapshot.version, inventory: current.inventory, decisionsHash: sha256(decisions) };
        return coverage;
      };
      const checkCoverage = createCoverageBatcher(extraction => refreshCoverage(extraction.units,
        extraction.coverageDecisions ?? requiredProject(projectId).coverageDecisions ?? []));
      const integratedReviews = new Set();
      const integrateNativeReviews = async inputs => {
        const receipts = [];
        for (const input of inputs) {
          if (!integratedReviews.has(input.id) && !receipts.some(receipt => receipt.id === input.id)) receipts.push(await nativeTools.resolveNativeReview({ receiptId: input.id, gameDir: sourceDir, workDir: input.workDir, signal }));
        }
        if (!receipts.length) return;
        const receipt = receipts[0], decisions = new Map();
        for (const item of receipts) {
          if (sha256(item.baseline) !== sha256(receipt.baseline)) throw new Error('原生字段合批需要相同的验证基线');
          for (const decision of item.decisions) {
            if (decisions.has(decision.groupId) && sha256(decisions.get(decision.groupId)) !== sha256(decision)) throw new Error('同一原生类型组包含冲突决定，已有成果保持原样');
            decisions.set(decision.groupId, decision);
          }
        }
        const current = requiredProject(projectId);
        const nativePublicationVersion = sha256([current.adaptationRequest?.id, current.adaptationRequest?.jobs,
          current.adaptationRequest?.ownerTransfers, current.sourceFingerprint, current.publication?.generation ?? 0, current.workbenchDir]);
        const sameBaseline = receipts.length === 1 && receipt.extraction && receipt.baseline
          && sha256(await nativeWorkbenchIdentity(current.workbenchDir)) === sha256(receipt.baseline);
        // A receipt already validated this result. Rebase only when an earlier concurrent
        // receipt advanced the main workbench, so its accepted bindings cannot be lost.
        let extraction = receipt.extraction;
        if (!sameBaseline) {
          const outputDir = await nativeTools.allocateReviewWorkbench({ workDir: nativeWorkDir, reviewDir: path.join(current.workspaceDir, 'nf') });
          try {
            extraction = await workerCall('native_adapt', { projectId, workspaceDir: current.workbenchDir, outputDir, decisions: [...decisions.values()] }, signal);
            for (const expected of decisions.values()) {
              const accepted = extraction.nativeReviewDecisions?.find(item => item.groupId === expected.groupId && item.evidenceHash === expected.evidenceHash
                && item.file === expected.file && item.disposition === expected.disposition);
              if (!accepted || (expected.fields ?? []).some(field => !(accepted.fields ?? []).some(actual => sha256(actual.path) === sha256(field.path)
                && actual.kind === field.kind && (field.displaySites ?? []).every(site => actual.displaySites?.includes(site))))) throw new Error('原生字段合批需要保留全部已验证字段及显示绑定');
            }
            const check = await workerCall('roundtrip', { projectId, workspaceDir: extraction.workspaceDir ?? extraction.workDir }, signal);
            if (check?.passed === false || check?.valid === false || check?.byteIdentical === false) throw new Error('原生字段合批的无改动回写检查失败');
            await nativeTools.finishReviewWorkbench({ workspaceDir: outputDir, status: 'verified', receipts: receipts.map(item => item.id),
              baseline: await nativeWorkbenchIdentity(current.workbenchDir), decisions: [...decisions.values()], validation: check });
          } catch (error) {
            await nativeTools.finishReviewWorkbench({ workspaceDir: outputDir, status: 'failed', receipts: receipts.map(item => item.id),
              error: { code: error.code, message: String(error.message ?? error) } });
            throw error;
          }
        }
        const workbenchDir = extraction.workspaceDir ?? extraction.workDir;
        if (!workbenchDir || !Array.isArray(extraction.units)) throw new Error('原生字段接入需要完整可回写的文字工作台');
        try { await writeFile(path.join(workbenchDir, 'pinhao-composite-adapter.json'), await readFile(path.join(current.workbenchDir, 'pinhao-composite-adapter.json'))); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (current.publication?.compositeManifestRef) {
          const file = current.publication.compositeManifestRef.file;
          await mkdir(path.dirname(path.join(workbenchDir, file)), { recursive: true });
          await writeFile(path.join(workbenchDir, file), await readFile(path.join(current.workbenchDir, file)));
        }
        const incoming = await withControlEvidence(extraction.units.map(raw => extractedUnit(projectId, raw)), workbenchDir, current.scriptBinding, extraction.engine);
        const existing = new Map(store.units(projectId).map(unit => [unit.id, unit]));
        const seen = new Set(), additions = [];
        for (const unit of incoming) {
          if (seen.has(unit.id)) throw new Error('原生字段接入发现重复文字 ID');
          seen.add(unit.id);
          const previous = existing.get(unit.id);
          if (previous) {
            if (previous.sourceHash !== unit.sourceHash || sha256(previous.tokens) !== sha256(unit.tokens)
                || previous.context?.controlFingerprint !== unit.context?.controlFingerprint) throw new Error('原生字段接入的基线已变化，已有译文保持原样');
          } else { validateTranslation(unit, unit.translation); additions.push(unit); }
        }
        const stagedFile = path.join(workbenchDir, 'technical', 'pinhao-native-extraction.json');
        const staged = JSON.parse(await readFile(current.nativeStage.path, 'utf8'));
        if (staged.extraction.units.some(raw => !seen.has(extractedUnit(projectId, raw).id))) throw new Error('原生字段接入需要保留已有原生文字与回写定位');
        await writeFile(stagedFile, JSON.stringify({ probe: staged.probe, extraction }));
        signal.throwIfAborted();
        const diagnostics = groupReviewDiagnostics(extraction.reviewItems ?? []);
        await checkOriginalSources([...new Set(receipts.flatMap(item => item.files ?? item.decisions.map(decision => decision.file)))]);
        store.transaction(projectId, () => {
          signal.throwIfAborted();
          const latest = requiredProject(projectId);
          if (sha256([latest.adaptationRequest?.id, latest.adaptationRequest?.jobs, latest.adaptationRequest?.ownerTransfers,
            latest.sourceFingerprint, latest.publication?.generation ?? 0, latest.workbenchDir]) !== nativePublicationVersion)
            throw Object.assign(new Error('原生接入版本已变化，保留成果等待重新对账'), { code: 'INTEGRATION_PENDING', hostFailure: true });
          const position = store.counts(projectId).total;
          additions.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
          updateProject(projectId, { workbenchDir, publication: nextPublication({ workbenchDir }),
            ...(latest.nativePrepared && additions.length ? { prepared: true } : {}),
            coverage: markCoverageStale(latest.coverage, additions.length), nativeStage: { ...latest.nativeStage, path: stagedFile, unitCount: incoming.length, status: 'verified',
            initialWorkbenchDir: latest.nativeStage.initialWorkbenchDir ?? project.workbenchDir, previousWorkbenchDir: current.workbenchDir },
            sourceFingerprint: additions.length ? sha256([...existing.values(), ...additions]
              .map(unit => [unit.legacyId, unit.sourceHash, unit.tokens, unit.context?.controlFingerprint,
                adaptationUnitLocationKey(unit)])
              .sort(([left], [right]) => left.localeCompare(right))) : latest.sourceFingerprint,
            inventory: { ...latest.inventory, nativeManifestPath: path.join(workbenchDir, 'manifest.json'), reviewItems: compactReviewItems(extraction.reviewItems ?? []),
              nativeCoverage: extraction.coverage, processedResources: extraction.processedResources ?? latest.inventory.processedResources,
              unitCount: position + additions.length, kinds: [...new Set([...existing.values(), ...additions].map(unit => unit.kind))] },
            adaptationRequest: { ...latest.adaptationRequest, integratedUnitIds: [...(latest.adaptationRequest?.integratedUnitIds ?? []), ...additions.map(unit => unit.id)] } });
        });
        nativeTools.commitReviewWorkbenches({ workspaceDirs: [...receipts.map(item => item.extraction.workspaceDir ?? item.extraction.workDir), workbenchDir] });
        roundAdded += additions.length;
        updateReviewIssue(projectId, diagnostics);
        await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(current.workspaceDir, 'nr'), probe: staged.probe, extraction });
        receipts.forEach(item => integratedReviews.add(item.id));
      };
      let pendingReviews = [], reviewFlush;
      const enqueueNativeReviews = inputs => new Promise((resolve, reject) => {
        pendingReviews.push({ inputs, resolve, reject });
        if (reviewFlush) return;
        reviewFlush = commit.then(async () => {
          // Join receipts already arriving in this turn; independent validation remains concurrent.
          await new Promise(setImmediate);
          const requests = pendingReviews; pendingReviews = []; reviewFlush = undefined;
          const groups = new Map();
          try {
            for (const request of requests) for (const input of request.inputs) {
              if (integratedReviews.has(input.id)) continue;
              const receipt = await nativeTools.resolveNativeReview({ receiptId: input.id, gameDir: sourceDir, workDir: input.workDir, signal });
              const key = sha256(receipt.baseline), groupsForBaseline = groups.get(key) ?? [];
              let group = groupsForBaseline.at(-1);
              if (!group || group.decisions + receipt.decisions.length > 100) { group = { inputs: [], decisions: 0 }; groupsForBaseline.push(group); groups.set(key, groupsForBaseline); }
              if (!group.inputs.some(item => item.id === input.id)) { group.inputs.push(input); group.decisions += receipt.decisions.length; }
            }
            for (const groupsForBaseline of groups.values()) for (const group of groupsForBaseline) await integrateNativeReviews(group.inputs);
            requests.forEach(request => request.resolve());
          } catch (error) { requests.forEach(request => request.reject(error)); }
        });
        commit = reviewFlush.catch(() => {});
      });
      const verifyCoverage = async extraction => {
        if (extraction.nativeReviews?.length) {
          await enqueueNativeReviews(extraction.nativeReviews);
        }
        return checkCoverage(extraction);
      };
      if (project.nativeStage?.retainedWorkbenches?.length) {
        const restored = await nativeTools.restoreNativeReviews({ gameDir: sourceDir, workDir: nativeWorkDir,
          projectDir: project.workspaceDir, retained: project.nativeStage.retainedWorkbenches, signal });
        if (restored.receipts.length) {
          try { await enqueueNativeReviews(restored.receipts); }
          catch (error) {
            signal.throwIfAborted();
            restored.failures.push({ code: error.code ?? 'NATIVE_REVIEW_REBASE_PENDING', message: errorMessage(error) });
          }
        }
        const current = requiredProject(projectId);
        updateProject(projectId, { nativeStage: { ...current.nativeStage, reviewRestore: {
          restored: restored.receipts.length, failures: restored.failures } } });
        for (const failure of restored.failures) addIssue(projectId, 'adaptation', `待接入候选已保留：${failure.message}`, undefined, 'warning', failure);
      }
      // Restored receipts can carry older diagnostics; project coverage from the latest accepted workbench.
      const currentStage = requiredProject(projectId);
      if (currentStage.nativeStage?.path) {
        const staged = JSON.parse(await readFile(currentStage.nativeStage.path, 'utf8'));
        if (staged.probe?.engine === 'Unity') {
          const projected = await workerCall('native_review', { projectId, workspaceDir: currentStage.workbenchDir, acceptedOnly: true, coverageOnly: true }, signal);
          if (!Array.isArray(projected?.reviewItems)) throw new Error('原生显示覆盖检查需要返回完整待处理清单');
          staged.extraction.reviewItems = projected.reviewItems;
          updateProject(projectId, { inventory: { ...currentStage.inventory, reviewItems: compactReviewItems(projected.reviewItems) } });
          updateReviewIssue(projectId, groupReviewDiagnostics(projected.reviewItems));
          await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(project.workspaceDir, 'nr'), ...staged });
        }
      }
      const integrate = async (item, acceptedRecord) => {
        const current = requiredProject(projectId);
        const baseGeneration = publication().generation;
        const baseSource = current.sourceFingerprint;
        const firstWorkbench = !(current.prepared || current.nativePrepared);
        const textVersion = store.unitVersion(projectId);
        const writeSet = item.binding?.sourceView ? [item.binding.sourceView.container.file]
          : [...new Set([...(item.units ?? []).map(unit => unit.context?.carrier ?? unit.locator?.file),
            ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)].filter(Boolean))];
        const ownerFingerprint = () => {
          const request = requiredProject(projectId).adaptationRequest;
          const origin = acceptedRecord.payload.originOwnerId;
          const owner = (request?.jobs ?? []).find(job => (job.ownerId ?? job.id) === origin
            && (job.assignmentRevision ?? 0) === acceptedRecord.payload.assignmentRevision
            && (!job.files || writeSet.every(file => job.files.includes(file))));
          const transfer = (request?.ownerTransfers ?? []).find(row => row.originOwnerId === origin
            && row.originRevision === acceptedRecord.payload.assignmentRevision
            && writeSet.every(file => row.files.includes(file)) && request.jobs.some(job => job.id === row.targetOwnerId));
          if (!owner && !transfer && !(origin === 'coordinator' && request?.jobs?.some(job => !job.files))) throw Object.assign(new Error('已接受成果的写入归属已改变，保留回执等待对账'), { code: 'INTEGRATION_OWNER_STALE', hostFailure: true });
          return sha256([owner ?? transfer, request?.ownerTransfers]);
        };
        const ownerRevision = ownerFingerprint();
        const checkProof = async () => {
          const adapter = await getLab();
          if (adapter.assertAcceptedFresh) await adapter.assertAcceptedFresh({ extraction: item, gameDir: sourceDir, projectId, signal });
          await checkOriginalSources(writeSet);
        };
        await checkProof();
        const assertPublication = () => {
          const latest = requiredProject(projectId);
          signal.throwIfAborted();
          if (latest.adaptationRequest?.id !== project.adaptationRequest.id || publication().generation !== baseGeneration
              || latest.sourceFingerprint !== baseSource || ownerFingerprint() !== ownerRevision || latest.workbenchDir !== current.workbenchDir
              || (firstWorkbench && (latest.prepared !== current.prepared || latest.nativePrepared !== current.nativePrepared || store.unitVersion(projectId) !== textVersion))) throw Object.assign(new Error('接入版本已改变，保留成果等待重新对账'), { code: 'INTEGRATION_PENDING', hostFailure: true });
        };
        const publish = async (action, result) => {
          const commitPublication = () => acceptance.commit(acceptedRecord.id, () => { assertPublication(); action(); return result; });
          const adapter = await getLab();
          return adapter.withAcceptedPublication ? adapter.withAcceptedPublication({ extraction: item, projectId, gameDir: sourceDir, signal, commit: commitPublication }) : commitPublication();
        };
        if (!item.workspaceDir || !Array.isArray(item.units)) throw new Error('已验证配方需要独立工作台和文字定位');
        if (firstWorkbench) {
          if (!item.units.length) throw Object.assign(new Error('首次工作台材料尚未准备好'), { code: 'INTEGRATION_PENDING', hostFailure: true });
          const existing = store.units(projectId);
          const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing });
          const probe = { engine: item.engine ?? current.engine, root: '.', capabilities: { extract: true, nativeBuild: true, assist: false } };
          const { layout, coverage, units } = await stageWorkbench({ project: current, probe, extraction: item, extractedWorkbench: item.workspaceDir,
            scripts: { units: [], binding: current.scriptBinding ?? null }, allowAdditional: true, signal });
          const previousUnits = new Map(existing.map(unit => [unit.id, unit]));
          for (const unit of units) {
            const previous = previousUnits.get(unit.id);
            if (previous && (previous.context?.controlFingerprint !== unit.context?.controlFingerprint || sha256(previous.tokens ?? []) !== sha256(unit.tokens ?? [])))
              throw Object.assign(new Error('首次工作台的文字控制符已变化，保留已有文字等待核对'), { code: 'ADAPTER_ACCEPTED_STALE' });
          }
          const newIds = new Set(selected.units.map(unit => unit.id));
          const additions = units.filter(unit => newIds.has(unit.id));
          const materialDir = path.join(technicalDir, 'first-workbench', acceptedRecord.id);
          const storyMaterial = await saveStoryMaterial(materialDir, buildStoryContext(units, { sourceRevision: layout.sourceFingerprint }));
          const stagedFile = path.join(materialDir, 'pinhao-native-extraction.json');
          await writeFile(stagedFile, JSON.stringify({ probe, extraction: item }));
          await checkProof();
          const failure = extractionCoverageFailure(coverage);
          await publish(() => {
            const latest = requiredProject(projectId);
            additions.forEach((unit, index) => {
              validateTranslation(unit, unit.translation);
              store.putUnit(projectId, unit, existing.length + index);
              store.addRevision(projectId, unit);
            });
            store.patchProject(projectId, { ...layout, engine: probe.engine, prepared: true, nativePrepared: true, coverage, storyMaterial,
              nativeStage: { path: stagedFile, unitCount: units.length, revision: nativeRevision, status: 'verified' },
              reviewDiagnosticsVersion: REVIEW_DIAGNOSTICS_VERSION, nativeDependencyFailure: undefined, roundtripError: undefined,
              adaptationDeferred: false, stage: '文字工作台就绪', lastError: undefined, updatedAt: now(),
              publication: nextPublication({ workbenchDir: item.workspaceDir }),
              adaptationRequest: { ...latest.adaptationRequest, ...(failure ? { failure } : {}),
                integratedUnitIds: [...new Set([...(latest.adaptationRequest.integratedUnitIds ?? []), ...units.map(unit => unit.id)])] } });
            resolveIssues(projectId, ['adapter']);
          }, { addedUnits: additions.length, registryChanged: true, generation: baseGeneration + 1 });
          updateCapability(probe.engine, probe.capabilities);
          reportExtractionIssues(projectId, item);
          roundAdded += additions.length;
          return additions.length;
        }
        if (current.adaptationRequest?.kind === 'build-repair') {
          const sameIdentity = (raw, previous) => previous && raw.source === previous.source
            && adaptationUnitLocationKey(raw)
            && adaptationUnitLocationKey(raw) === adaptationUnitLocationKey(previous)
            && sha256(raw.tokens ?? []) === sha256(previous.tokens ?? [])
            && sha256(Object.fromEntries(Object.entries(raw.controls ?? {}).sort(([a], [b]) => a.localeCompare(b)))) === (previous.context?.controlFingerprint ?? sha256({}));
          const existing = new Map(store.units(projectId).map(unit => [unit.legacyId, unit]));
          let binding;
          try { binding = await readAdapterRecord(path.join(current.workbenchDir, 'pinhao-adapter-binding.json')); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (binding && item.units.length === binding.units.length && item.units.every(raw => binding.units.some(previous => previous.id === (raw.legacyId ?? raw.id)) && sameIdentity(raw, existing.get(raw.legacyId ?? raw.id)))) {
            try {
              const composite = await readFile(path.join(current.workbenchDir, 'pinhao-composite-adapter.json'));
              await writeFile(path.join(item.workspaceDir, 'pinhao-composite-adapter.json'), composite);
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (current.publication?.compositeManifestRef) {
              const file = current.publication.compositeManifestRef.file;
              await mkdir(path.dirname(path.join(item.workspaceDir, file)), { recursive: true });
              await writeFile(path.join(item.workspaceDir, file), await readFile(path.join(current.workbenchDir, file)));
            }
            await workerCall('roundtrip', { projectId, workspaceDir: item.workspaceDir }, signal);
            await checkProof();
            await publish(() => updateProject(projectId, { workbenchDir: item.workspaceDir,
              publication: nextPublication({ workbenchDir: item.workspaceDir }),
              inventory: { ...current.inventory, nativeManifestPath: path.join(item.workspaceDir, 'manifest.json') } }), { addedUnits: 0, registryChanged: true, generation: baseGeneration + 1 });
            writerReplaced = true;
            return 0;
          }
          let composite;
          try { composite = await readSupplementManifest(current.workbenchDir, current.publication?.compositeManifestRef); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const repairable = new Set(composite?.adapters?.flatMap(adapter => adapter.unitIds) ?? []);
          const replacements = item.units.filter(raw => repairable.has(raw.legacyId ?? raw.id) && sameIdentity(raw, existing.get(raw.legacyId ?? raw.id)));
          if (replacements.length) {
            const registry = await prepareSupplement({ workspaceDir: current.workbenchDir, adapterWorkspaceDir: item.workspaceDir,
              unitIds: replacements.map(raw => raw.legacyId ?? raw.id), units: replacements,
              files: [...new Set([...replacements.map(raw => raw.locator.file), ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)])],
              baselineDir: item.binding?.sourceView ? item.binding.gameDir : sourceDir, sourceRoot, resourceRoot: current.resourceRoot,
              replaceVerified: true, sourceView: item.binding?.sourceView,
              currentManifestRef: current.publication?.compositeManifestRef, verificationPlan: item.binding?.verificationPlan });
            await checkProof();
            await publish(() => { if (registry.registryChanged) updateProject(projectId, { publication: nextPublication({ compositeManifestRef: registry.manifestRef }) }); },
              { addedUnits: 0, registryChanged: registry.registryChanged, generation: baseGeneration + Number(registry.registryChanged) });
            writerReplaced = true;
            return 0;
          }
        }
        const nativeLocations = await (await import('../technical/coverage.mjs')).resolveNativeLocations({ inventory: current.inventory, units: textSnapshot(projectId).units, roots: [sourceDir], signal });
        const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing: store.units(projectId), nativeLocations });
        if (!selected.units.length) {
          await checkProof();
          await publish(() => {}, { addedUnits: 0, registryChanged: false, generation: baseGeneration });
          return 0;
        }
        const registry = await prepareSupplement({ workspaceDir: current.workbenchDir, adapterWorkspaceDir: item.workspaceDir,
          unitIds: selected.rawUnits.map(unit => unit.legacyId ?? unit.id), units: selected.rawUnits,
          files: [...new Set([...selected.rawUnits.map(unit => unit.locator.file), ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)])],
          baselineDir: item.binding?.sourceView ? item.binding.gameDir : sourceDir, sourceRoot, resourceRoot: current.resourceRoot, sourceView: item.binding?.sourceView,
          currentManifestRef: current.publication?.compositeManifestRef, verificationPlan: item.binding?.verificationPlan });
        await checkProof();
        await publish(() => {
          const position = store.counts(projectId).total;
          selected.units.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
          const latest = requiredProject(projectId);
          updateProject(projectId, { publication: nextPublication({ compositeManifestRef: registry.manifestRef }), coverage: markCoverageStale(latest.coverage, selected.units.length), inventory: { ...latest.inventory, unitCount: position + selected.units.length },
            adaptationRequest: { ...latest.adaptationRequest, integratedUnitIds: [...(latest.adaptationRequest?.integratedUnitIds ?? []), ...selected.units.map(unit => unit.id)] } });
        }, { addedUnits: selected.units.length, registryChanged: registry.registryChanged, generation: baseGeneration + 1 });
        roundAdded += selected.units.length;
        return selected.units.length;
      };
      const consumeAccepted = async record => {
        const saved = acceptance.enqueue(record);
        if (saved.status === 'integrated') return { ...saved.result, reused: true };
        updateProject(projectId, { acceptance: acceptance.summary() });
        try {
          const item = await readAcceptedBatch({ directory: acceptanceDirectory, record });
          const addedUnits = await integrate(item, record);
          const latest = requiredProject(projectId);
          updateProject(projectId, { acceptance: acceptance.summary(), adaptationProgress: { ...latest.adaptationProgress,
            addedUnits: roundAdded, integratedUnits: latest.adaptationRequest?.integratedUnitIds?.length ?? 0 } });
          if (latest.status === 'running') await plan(projectId);
          wake();
          return { addedUnits, generation: publication().generation };
        } catch (error) {
          const stale = error.code?.includes('STALE') || error.code === 'FORMAT_QUALIFICATION_REVOKED';
          acceptance.mark(record.id, stale ? 'stale' : 'pending', error);
          updateProject(projectId, { acceptance: acceptance.summary() });
          if (saved.status === 'stale' && stale) return { addedUnits: 0, generation: publication().generation, stale: true };
          error.hostFailure = true;
          throw error;
        }
      };
      const enqueueAccepted = record => {
        acceptance.enqueue(record);
        updateProject(projectId, { acceptance: acceptance.summary() });
        const operation = commit.then(() => consumeAccepted(record));
        commit = operation.catch(() => {});
        return operation;
      };
      for (const record of await discoverAcceptedBatches(acceptanceDirectory)) await enqueueAccepted(record);
      if (initial.reconciliationOnly) return;
      const initialCoverage = await refreshCoverage();
      project = requiredProject(projectId);
      const retryContext = adaptationRetryContext(project);
      const previousRequest = project.adaptationRequest;
      updateProject(projectId, { coverage: initialCoverage, adaptationRequest: { ...previousRequest, retryContext,
        noProgressRounds: previousRequest.noProgressRounds ?? 0,
        integratedUnitIds: previousRequest.integratedUnitIds ?? [], outcomes: previousRequest.outcomes ?? {} } });
      const jobsFor = coverage => {
        const request = requiredProject(projectId).adaptationRequest;
        if (request.kind === 'build-repair') return [{ id: `build-repair-${request.id}`, kind: 'build-repair', files: null }];
        // A reported line can live outside every file flagged by the coverage scanner.
        // Clue-hit files go first (and become the assignment's write scope) so the
        // agent does not spread its budget across unrelated resources.
        if (incrementalRecheck) {
          const missingClueFiles = request.missingClueFiles ?? [];
          return [{ id: 'coordinator', kind: 'incremental-recheck', files: missingClueFiles.length ? missingClueFiles : null,
            ...(missingClueFiles.length ? { priorityFiles: missingClueFiles } : {}),
            summary: missingClueFiles.length ? `优先补提漏句线索命中资源：${missingClueFiles.join('、')}` : '按漏句线索复查尚未接入的显示文字' }];
        }
        const scopeRequests = [...(request.scopeRequests ?? []), ...(request.jobs ?? []).filter(job => job.files?.length > 1)];
        const requested = coverageSettled(coverage) && !adapterAttemptPending(coverage) ? [] : planAdaptationJobs(coverage, { partition: Boolean(project.prepared || project.nativePrepared), scopeRequests });
        if (scopeRequests.length || requested.some(job => !job.files)) return requested;
        const previous = (request.jobs ?? []).filter(job => job.files && !job.files.some(file => resourcePrefilterReason(file, project.engine)));
        return [...new Map([...previous, ...requested].map(job => [job.id, job])).values()];
      };
      let jobs = jobsFor(initialCoverage);
      let previousJobs = previousRequest.jobs ?? [];
      let result;
      const existingTechnicalUnits = () => {
        const snapshot = textSnapshot(projectId);
        return snapshot.technicalUnits ??= snapshot.units.map(unit => ({ id: unit.legacyId, kind: unit.kind,
          file: unit.file ?? unit.context?.file, locator: unit.locator ?? unit.context?.adaptationLocator,
          source: unit.source, tokens: unit.tokens, context: unit.context }));
      };
      const windowId = task.admissionWindowId ?? `${task.id}:${task.attempts}`;
      const servedInWindow = new Set(task.admissionCompletedJobs ?? []);
      budgetOwner.openWindow({ windowId });
      for (let round = task.admissionPass ?? 0; round < 2; round++) {
      const concurrency = Math.min(Math.max(1, jobs.length), settings.concurrency);
      const beforeCount = store.counts(projectId).total;
      project = requiredProject(projectId);
      const inheritStatesByJob = {};
      for (const job of jobs) if (job.files) {
        const transfers = [];
        for (const old of previousJobs) if (old.files && old.id !== job.id && old.files.some(file => job.files.includes(file))) {
          const statePath = path.join(technicalDir, 'jobs', old.id, 'progress.jsonl');
          if (!await findCheckpointFile(statePath)) continue;
          transfers.push({ transferId: sha256([project.adaptationRequest.id, old.id, job.id]), statePath,
            workspaceDir: path.join(technicalDir, 'adapter-workbench', 'jobs', old.id), jobId: old.id, files: old.files });
        }
        inheritStatesByJob[job.id] = transfers;
      }
      const ownerTransfers = [...new Map([...(project.adaptationRequest.ownerTransfers ?? []), ...jobs.flatMap(job =>
        (inheritStatesByJob[job.id] ?? []).map(transfer => ({ transferId: transfer.transferId, originOwnerId: transfer.jobId,
          originRevision: previousJobs.find(old => old.id === transfer.jobId)?.assignmentRevision ?? 0,
          targetOwnerId: job.id, files: job.files, assignmentRevision: job.assignmentRevision ?? 0 })))].map(row => [row.transferId, row])).values()];
      updateProject(projectId, { adaptationRequest: { ...project.adaptationRequest, jobs, ownerTransfers } });
      const admittedJobs = jobs.filter(job => !servedInWindow.has(job.id));
      result = admittedJobs.length ? await runAdaptationPool({ run: adaptResources, jobs: admittedJobs, concurrency, acquireSlot, connection, diagnostics, project: { ...project, sourceDir }, gameDir: sourceDir, readDir: sourceRoot, readRoots: sourceRoots, copySourceFiles,
        requestContext: { owner: budgetOwner, projectId, adaptationRequestId: project.adaptationRequest.id, windowId, taskId: task.id, purpose: 'adaptation',
          controlGrantId: project.adaptationRequest.controlGrantId },
        inheritStatesByJob,
        getExistingUnits: existingTechnicalUnits,
        workspaceDir: path.join(technicalDir, 'adapter-workbench'), lab: await getLab(), inventory: { ...project.inventory,
          existingUnits: existingTechnicalUnits(),
        },
        coverage: project.coverage, failure: project.adaptationRequest.failure, statePath: path.join(technicalDir, 'progress.jsonl'), signal,
        verifyCoverage, hostFailure,
        onAcceptedBatch: (_job, record) => enqueueAccepted(record),
        shouldYield: () => store.tasks(projectId, { statuses: ['queued'] }).some(item => ['translation', 'proofreading'].includes(item.role)),
        lessons: project.technicalLessons ?? [],
        onLessons: lessons => { if (!closed) updateProject(projectId, { technicalLessons: lessons }); },
        onResult: (job, outcome) => {
          const operation = commit.then(async () => {
            if (outcome.coverageDecisions?.length) {
              const current = requiredProject(projectId);
              const decisions = [...new Map([...(current.coverageDecisions ?? []), ...outcome.coverageDecisions].map(decision => [decision.id, decision])).values()];
              if (sha256(decisions) !== sha256(current.coverageDecisions ?? [])) {
                updateProject(projectId, { coverageDecisions: decisions, coverage: markCoverageStale(current.coverage) });
              }
            }
            const additions = [...new Map([...(outcome.extractions ?? (outcome.extraction ? [outcome.extraction] : [])), ...(outcome.partialExtractions ?? [])].map(item => [item.workspaceDir, item])).values()];
            let added = 0;
            for (const item of additions) {
              const record = acceptance.findExtraction(item) ?? await persistAcceptedBatch({ directory: acceptanceDirectory, projectId,
                adaptationRequestId: requiredProject(projectId).adaptationRequest.id,
                assignment: job, extraction: item, candidateId: item.binding?.candidateId, validationId: item.binding?.validationId });
              const committed = await consumeAccepted(record);
              added += committed.reused ? 0 : committed.addedUnits;
            }
            const current = requiredProject(projectId), integratedUnits = current.adaptationRequest.integratedUnitIds.length;
            updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, outcomes: { ...current.adaptationRequest.outcomes,
              [job.id]: { id: job.id, files: job.files, status: outcome.status, recipeId: outcome.recipe?.recipeId ?? outcome.state?.recipeId,
                reason: outcome.reason ?? outcome.error?.message, stopReason: outcome.stopReason, addedUnits: added,
                continuation: outcome.continuation, stopReasonCode: outcome.stopReasonCode ?? outcome.stopReason,
                blockedNeeds: outcome.blockedNeeds, candidateId: outcome.candidateId, validationId: outcome.validationId } },
              sinceIntegratedOrResolved: added || ['verified', 'resolved'].includes(outcome.status) ? 0 : current.adaptationRequest.sinceIntegratedOrResolved ?? 0 } });
            if (outcome.status !== 'cancelled') servedInWindow.add(job.id);
            return { addedUnits: added, integratedUnits };
          });
          commit = operation.catch(() => {});
          return operation;
        },
        onProgress: progress => { if (!signal.aborted && !closed) updateProject(projectId, { stage: `技术资源已处理 ${progress.processedJobs ?? 0} / ${progress.totalJobs ?? jobs.length} · 通过 ${progress.verifiedJobs ?? 0}`,
          adaptationProgress: { ...progress, addedUnits: roundAdded, integratedUnits: requiredProject(projectId).adaptationRequest.integratedUnitIds.length,
            ...(progress.error ? { error: errorMessage(progress.error) } : {}) } }); },
      }) : { status: 'verified', extractions: [], processedJobs: 0, verifiedJobs: 0, resolvedJobs: 0, pendingJobs: 0, totalJobs: 0, jobs: [] };
      await commit;
      if (result.yielded) {
        store.putTask(projectId, { ...task, status: 'queued', admissionWindowId: windowId, admissionPass: round, admissionCompletedJobs: [...servedInWindow] });
        return;
      }
      delete task.admissionWindowId;
      delete task.admissionPass;
      delete task.admissionCompletedJobs;
      servedInWindow.clear();
      if (result.nativeExtraction) {
        if (incrementalRecheck) throw new Error('本轮补提须提交增量文字与回写定位，现有工作台保留');
        const prepared = await prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId, undefined,
          { probe: result.nativeProbe, extraction: result.nativeExtraction, allowAdditional: true });
        const accepted = requiredProject(projectId);
        if (!accepted.prepared) throw new Error(prepared.lastError ?? '原生提取结果正在等待回写验证');
        store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now() });
        updateProject(projectId, { status: 'running', stage: '原生提取已接入，继续制作', lastError: undefined });
        return;
      }
      const current = requiredProject(projectId);
      const coverage = result.coverage && lastCoverage?.coverage === result.coverage
        && lastCoverage.version === store.unitVersion(projectId) && lastCoverage.inventory === current.inventory
        && lastCoverage.decisionsHash === sha256(current.coverageDecisions ?? []) ? result.coverage : await refreshCoverage();
      updateProject(projectId, { coverage });
      await writeFile(path.join(technicalDir, 'extraction-coverage.json'), JSON.stringify(coverage, null, 2));
      result.coverage = coverage;
      if (result.scopeRequests?.length) {
        const current = requiredProject(projectId);
        updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, scopeRequests: result.scopeRequests } });
      }
      if (!repairRequired && !incrementalRecheck && coverageSettled(coverage) && (requiredProject(projectId).prepared || requiredProject(projectId).nativePrepared)) result.status = 'verified';
      if (result.status === 'verified' || store.counts(projectId).total === beforeCount && !result.scopeRequests?.length || round === 1) break;
      if (round === 0 && result.status !== 'verified' && store.tasks(projectId, { statuses: ['queued'] }).some(item => ['translation', 'proofreading'].includes(item.role))) {
        store.putTask(projectId, { ...task, status: 'queued', admissionWindowId: windowId, admissionPass: 1, admissionCompletedJobs: [] });
        return;
      }
      previousJobs = [...new Map([...previousJobs, ...jobs].map(job => [job.id, job])).values()];
      jobs = jobsFor(coverage);
      }
      signal.throwIfAborted();
      if (repairRequired && !writerReplaced) {
        const cause = requiredProject(projectId).buildRepair?.error;
        throw Object.assign(new Error(`${cause ? `${cause}。` : ''}构建所需的回写配方仍待修复，诊断与全部译文已保存，可调整技术模型后继续`), { code: 'ADAPTATION_PENDING' });
      }
      if (result.status !== 'verified') {
        const current = requiredProject(projectId);
        const integratedOrResolved = Boolean(roundAdded || result.resolvedJobs || result.verifiedJobs);
        const noProgressRounds = integratedOrResolved ? 0 : (current.adaptationRequest.noProgressRounds ?? 0) + 1;
        const accounting = budgetOwner.snapshot();
        const windowExhausted = !accounting.canOpenWindow || !accounting.canReserveHttp;
        const continuation = result.continuation ?? { action: 'pause', reasonCode: 'NO_HOST_CONTINUATION_DECISION' };
        const automaticContinuation = ['continue', 'replan', 'wait'].includes(continuation.action);
        const blocked = result.retryable === false || (result.retryable !== true && !automaticContinuation);
        const windows = accounting.windowsUsed, remaining = result.coverage?.summary?.unresolvedCandidates ?? 0;
        updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, noProgressRounds,
          sinceIntegratedOrResolved: integratedOrResolved ? 0 : (current.adaptationRequest.sinceIntegratedOrResolved ?? 0) + 1,
          scopeRequests: result.scopeRequests ?? current.adaptationRequest.scopeRequests }, adaptationProgress: {
          ...current.adaptationProgress, blocked: blocked || windowExhausted, retryable: !blocked && !windowExhausted,
          continuationNeeded: automaticContinuation && !blocked && !windowExhausted,
          continuation, accounting,
          reason: result.reason,
          stopReasonCode: windowExhausted ? 'ADAPTATION_BUDGET_EXHAUSTED' : result.stopReasonCode ?? result.stopReason ?? continuation.reasonCode,
          blockedNeeds: result.blockedNeeds, candidateId: result.candidateId, validationId: result.validationId,
          stopReason: windowExhausted ? windowStopMessage(remaining) : result.reason ?? continuation.reasonCode ?? result.stopReason,
          remainingCandidates: remaining, continuationWindows: windows, windowLimit: adaptationWindowLimit,
        } });
        if (automaticContinuation && !blocked && !windowExhausted) {
          updateProject(projectId, { stage: `调查记录已保存，继续处理剩余资源（已执行 ${windows} 轮）` });
          store.putTask(projectId, { ...task, status: 'queued', continuationWindows: windows });
          return;
        }
        if (windowExhausted) {
          const message = windowStopMessage(remaining);
          store.putTask(projectId, { ...task, status: 'paused', error: message, finishedAt: now() });
          updateProject(projectId, { status: 'paused', stage: '技术适配累计预算已用完', lastError: message });
          addIssue(projectId, 'adaptation', message, undefined, 'warning', { taskId: task.id });
          return;
        }
        if (!settings.pauseOnLocalFailure && (current.prepared || current.nativePrepared) && store.counts(projectId).total) {
          await deferRemainingAdaptation(projectId, signal);
          store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now(), partial: true });
          return;
        }
        const error = new Error(result.reason ?? result.error?.message ?? '剩余资源与处理原因已保存');
        error.code = 'ADAPTATION_PENDING'; throw error;
      }
      const activeWorkbench = requiredProject(projectId);
      const normalizeFile = value => String(value ?? '').replace(/^res:\/\//, '').replaceAll('\\', '/');
      const clueFiles = (activeWorkbench.adaptationRequest.missingClueFiles ?? []).map(normalizeFile);
      const integratedIds = activeWorkbench.adaptationRequest.integratedUnitIds ?? [];
      const integratedClueUnits = clueFiles.length ? integratedIds.filter(id => {
        const unit = store.unit(projectId, id);
        const file = normalizeFile(unit?.file ?? unit?.context?.file ?? unit?.locator?.file);
        return Boolean(file && clueFiles.includes(file));
      }) : integratedIds;
      if (incrementalRecheck && activeWorkbench.adaptationRequest.missingClues?.length && !integratedClueUnits.length) {
        throw new Error('本轮尚未接入漏句线索对应的新文字，已保留工单供继续核查');
      }
      if (!(activeWorkbench.prepared || activeWorkbench.nativePrepared) || !store.counts(projectId).total) throw new Error('资源核对已完成，文字提取仍需要已接入的工作台和有效定位');
      await workerCall('roundtrip', { projectId, workspaceDir: activeWorkbench.workbenchDir }, signal);
      // A reported line is a supplemental pass over deferred coverage. Judge completion
      // against the clue-hit files so unrelated deferred resources do not reopen the
      // whole old request or block the new text from being integrated.
      const completionCoverage = incrementalRecheck && clueFiles.length
        ? scopeAdaptationCoverage(requiredProject(projectId).coverage, clueFiles)
        : requiredProject(projectId).coverage;
      if (!coverageSettled(completionCoverage)) {
        if (!settings.pauseOnLocalFailure) {
          await deferRemainingAdaptation(projectId, signal);
          store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now(), partial: true });
          return;
        }
        throw new Error('已验证当前配方，资源覆盖仍有待处理项，技术进度已保存');
      }
      budgetOwner.close('verified-and-integrated');
      store.transaction(projectId, () => {
        store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now() });
        const current = requiredProject(projectId);
        const continueProduction = current.runConfig && !current.runConfig.extractionOnly;
        updateProject(projectId, { prepared: true, adaptationRequest: undefined, adaptationDeferred: false, adaptationProgress: { ...current.adaptationProgress, status: 'verified', retryable: false, blocked: false,
          reason: continueProduction ? '资源适配已接入，继续文字制作' : '已提取文字，可在工作台中定稿', stopReason: '适配完成', remainingCandidates: 0,
          recipeId: result.recipe?.recipeId, reused: Boolean(result.reused), runtime: result.validation?.runtime ?? { status: 'pending' } },
          technicalPlan: { decision: 'verified-adapter', summary: '技术配方已完成原样回写与改文小样', selectedCandidateIds: [] },
          nameGlossary: scanTerminology(store.units(projectId), current.nameGlossary, current.targetLanguage),
          status: current.status === 'running' ? continueProduction ? 'running' : 'ready' : current.status,
          runConfig: continueProduction ? current.runConfig : undefined,
          stage: current.status === 'running' ? continueProduction ? '适配完成，继续文字制作' : '文字工作台就绪' : current.stage, lastError: undefined,
          inventory: { ...current.inventory, adaptationRecipe: result.recipe?.recipeId },
        });
      });
      resolveIssues(projectId, ['adapter', 'adaptation', 'coverage']);
      addIssue(projectId, 'adaptation-recipe', '已保存可复用技术配方；结构检查和实机游玩记录分别显示。', undefined, 'info');
    } catch (error) {
      await commit;
      if (closed) return;
      const cancelled = signal.aborted;
      const localStorageFailure = !cancelled && ['DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'ACCEPTANCE_STORAGE_FAILED'].includes(error.code);
      const integrationPending = !cancelled && !localStorageFailure && error.hostFailure;
      const current = requiredProject(projectId);
      const message = cancelled ? undefined : localStorageFailure ? storageFailureMessage : errorMessage(error);
      const failure = { taskId: task.id, ...failureDetails(error) };
      const accounting = budgetOwner?.snapshot();
      // Exceptions do not create a second automatic continuation route. Only a host job decision
      // evaluated above may open a new pool window; accepted data remains recoverable on pause.
      store.putTask(projectId, { ...task, status: 'paused', error: message, ...(cancelled ? {} : { lastFailure: failure }) });
      updateProject(projectId, { status: 'paused',
        stage: localStorageFailure ? '工作文件或磁盘需要处理' : error.code === 'HOST_VALIDATION_OUTPUT_UNAVAILABLE' ? '技术工作目录需要核对' : integrationPending ? '已接受成果需要核对' : cancelled ? '技术适配已暂停' : '技术适配待处理', lastError: message,
        adaptationProgress: { ...current.adaptationProgress, status: cancelled ? 'cancelled' : integrationPending ? 'integration-pending' : 'needs-review', workers: 0, addedUnits: roundAdded,
          jobs: current.adaptationProgress?.jobs?.map(job => ['running', 'queued'].includes(job.status) ? { ...job, status: cancelled ? 'cancelled' : 'needs-review', reason: cancelled ? '任务已暂停，成果持续保留' : errorMessage(error) } : job),
          integratedUnits: current.adaptationRequest?.integratedUnitIds?.length ?? current.adaptationProgress?.integratedUnits ?? 0,
          continuationWindows: accounting?.windowsUsed ?? 0, windowLimit: adaptationWindowLimit, accounting,
          ...(cancelled ? { retryable: true, blocked: false, continuationNeeded: false }
            : localStorageFailure ? { retryable: true, blocked: false, continuationNeeded: false, reason: message, stopReason: message }
            : { continuationNeeded: false, reason: errorMessage(error), stopReason: current.adaptationProgress?.stopReason ?? errorMessage(error) }) } });
      if (!cancelled) addIssue(projectId, 'adaptation', errorMessage(error), undefined, 'error', failure);
    } finally {
      await commit;
      if (nativeWorkDir && store.one('projects', projectId)?.nativeStage?.path) {
        const current = requiredProject(projectId), keep = [project.workbenchDir, current.workbenchDir,
          current.nativeStage?.initialWorkbenchDir, current.nativeStage?.previousWorkbenchDir,
          ...store.tasks(projectId).map(task => task.productionInput?.workbenchDir)];
        for (const workbench of [...new Set(keep.filter(Boolean))]) {
          try {
            const metadata = JSON.parse(await readFile(path.join(workbench, 'technical', 'product-source.json'), 'utf8'));
            if (metadata.nativeSource) keep.push(metadata.nativeSource);
            if (Array.isArray(metadata.additionalSourceRoots)) keep.push(...metadata.additionalSourceRoots);
          } catch (error) { if (error.code !== 'ENOENT') keep.push(path.join(current.workspaceDir, 'nr'), path.join(current.workspaceDir, 'nf')); }
          try {
            const composite = JSON.parse(await readFile(path.join(workbench, 'pinhao-composite-adapter.json'), 'utf8'));
            keep.push(...(composite.adapters ?? []).map(adapter => adapter.workspaceDir).filter(Boolean));
          } catch (error) { if (error.code !== 'ENOENT') keep.push(path.join(current.workspaceDir, 'nr'), path.join(current.workspaceDir, 'nf')); }
        }
        try {
          const cleanup = await nativeTools.settleReviewWorkbenches({ workDir: path.dirname(nativeWorkDir), projectDir: current.workspaceDir,
            keep, retained: current.nativeStage?.retainedWorkbenches ?? [] });
          updateProject(projectId, { nativeStage: { ...current.nativeStage, retainedWorkbenches: cleanup.retained, workbenchCleanup: cleanup.results } });
        } catch (error) { addIssue(projectId, 'adaptation', `临时工作副本已保留：${errorMessage(error)}`, undefined, 'warning'); }
      }
      for (const id of reservations) active.delete(id);
      reservations.clear(); wake();
      if (nativeWorkDir) nativeTools.release({ workDir: path.dirname(nativeWorkDir) });
    }
  }

  async function executeTechnical(initial, signal) {
    if (initial.kind === 'adaptation') return executeAdaptation(initial, signal);
    const projectId = initial.projectId;
    signal.throwIfAborted();
    store.putTask(projectId, { ...initial, status: 'skipped', finishedAt: now(), error: '原生校验结果直接用于制作，无需重复请求技术方案' });
  }

  async function executeImages(initial, signal) {
    const projectId = initial.projectId;
    const task = { ...initial, status: 'running', attempts: initial.attempts + 1 };
    store.putTask(projectId, task); emit();
    try {
      const project = requiredProject(projectId);
      const imageAdapter = await loadImages();
      if (!imageAdapter) {
        updateProject(projectId, { imagesPrepared: true });
        store.putTask(projectId, { ...task, status: 'skipped', error: '图片处理模块未启用' });
        return;
      }
      const connection = await connectionFor('technical', task.connection);
      const result = await imageAdapter.prepareImages({ gameDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'), inventory: project.inventory?.images ?? [], connection, fontPath: settings.fontPath, signal, offset: task.offset, limit: 1,
        materialize: project.workbenchDir ? files => nativeTools.materializeSource({ gameDir: project.gameDir, workspaceDir: project.workbenchDir, files, signal }) : undefined,
        artifactDir: path.join(project.workspaceDir, 'requests', 'images'),
        onProgress: ({ completed, total }) => { if (!closed && !signal.aborted) updateProject(projectId, { stage: `识别图片文字 ${completed}/${total}` }); },
      });
      if (signal.aborted) throw new Error('图片识别已暂停');
      if (!Array.isArray(result.units) || result.binding?.format !== 'pinhao-images-1' || !Array.isArray(result.binding.files) || !Number.isInteger(result.nextOffset) || typeof result.done !== 'boolean' || (!result.done && result.nextOffset <= task.offset)) throw new Error('图片模块返回无效检查点');
      const ids = new Set(store.units(projectId).map((unit) => unit.legacyId));
      const units = [];
      for (const raw of result.units) {
        if (typeof raw.id !== 'string' || !raw.id.startsWith('image:') || ids.has(raw.id) || typeof raw.source !== 'string') throw new Error('图片模块返回重复或无效 ID');
        const unit = { id: `u-${sha256(`${projectId}:${raw.id}`).slice(0, 24)}`, legacyId: raw.id, kind: 'image_text', source: raw.source, sourceHash: sha256(raw.source), translation: raw.source, notes: raw.notes ?? '', tokens: raw.tokens ?? [], context: { ...raw.context, controlFingerprint: sha256({}) }, revision: 0, status: 'pending' };
        try { validateTranslation(unit, unit.source); units.push(unit); ids.add(raw.id); }
        catch (error) { addIssue(projectId, 'image-text', errorMessage(error)); }
      }
      const currentFiles = project.imageBinding?.files ?? [];
      const incomingFiles = new Set(result.binding.files.map((file) => file.relative));
      const binding = { ...result.binding, files: [...currentFiles.filter((file) => !incomingFiles.has(file.relative)), ...result.binding.files] };
      store.transaction(projectId, () => {
        const position = store.counts(projectId).total;
        units.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
        const base = project.imageSourceBase ?? project.sourceFingerprint;
        const imageIdentity = binding.files.map((file) => [file.relative, file.sourceHash, file.regions]).sort(([a], [b]) => a.localeCompare(b));
        const patch = { imageBinding: binding, imageSourceBase: base, imageOffset: result.nextOffset, imagesPrepared: result.done, sourceFingerprint: sha256({ base, images: imageIdentity }), stage: result.done ? '图片文字已整理' : '继续识别图片文字' };
        updateProject(projectId, patch);
        store.putTask(projectId, { ...task, status: 'succeeded', requestArtifacts: result.requestArtifacts, finishedAt: now() });
      });
      for (const issue of result.issues ?? []) addIssue(projectId, 'image-text', `${issue.file ? `${issue.file}：` : ''}${issue.message}`);
    } catch (error) {
      if (signal.aborted || closed) { if (!closed) store.putTask(projectId, { ...task, status: 'paused' }); return; }
      store.putTask(projectId, { ...task, status: 'skipped', error: errorMessage(error), finishedAt: now() });
      addIssue(projectId, 'image-text', `本轮图片处理保留原图：${errorMessage(error)}`);
      updateProject(projectId, { imagesPrepared: true, stage: '图片原图已保留，继续文字制作' });
    }
  }

  async function stageWorkbench({ project, probe, extraction, extractedWorkbench, scripts, allowAdditional, signal, onProgress }) {
    const { id, workspaceDir } = project;
    const resourceRoot = typeof probe.root === 'string' ? probe.root : '.';
    if (path.isAbsolute(resourceRoot) || resourceRoot.split(/[\\/]/).includes('..')) throw new Error('适配器资源目录定位无效');
    let imageReadRoot = path.resolve(project.gameDir, resourceRoot);
    let technicalSourceRoots = [];
    try {
      const sourceInfo = JSON.parse(await readFile(path.join(extractedWorkbench, 'technical', 'product-source.json'), 'utf8'));
      if (sourceInfo.nativeSource) {
        const relative = path.relative(workspaceDir, sourceInfo.nativeSource);
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) imageReadRoot = sourceInfo.nativeSource;
      }
      if (sourceInfo.additionalSourceRoots !== undefined) {
        if (!Array.isArray(sourceInfo.additionalSourceRoots)) throw new Error('技术源目录清单无效');
        const owner = await realpath(workspaceDir);
        technicalSourceRoots = await Promise.all(sourceInfo.additionalSourceRoots.map(async value => {
          if (typeof value !== 'string') throw new Error('技术源目录定位无效');
          let root;
          try { root = await realpath(value); }
          catch (error) { throw new Error('技术源目录不可读取，请重新提取当前工程的资源', { cause: error }); }
          const relative = path.relative(owner, root);
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('技术源目录须位于当前工程内');
          return root;
        }));
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    onProgress?.({ technicalSourceRoots });
    const scriptAdapter = await loadScripts();
    const extractedScripts = scripts ?? (scriptAdapter ? await scriptAdapter.extractDisplayText(project.gameDir) : { units: [], binding: null });
    const seen = new Set();
    const rawUnits = [...extraction.units, ...(extractedScripts.units ?? [])].map((raw) => {
      const legacyId = raw.legacyId ?? raw.id;
      if (typeof legacyId !== 'string' || seen.has(legacyId) || typeof raw.source !== 'string') throw new Error('适配器返回重复 ID 或无效源文');
      seen.add(legacyId);
      return extractedUnit(id, raw);
    });
    const units = await withControlEvidence(rawUnits, extractedWorkbench, extractedScripts.binding, extraction.engine ?? probe.engine);
    signal.throwIfAborted();
    const previousUnits = store.units(id);
    const incomingIndex = new Map(units.map(unit => [unit.id, unit]));
    if (previousUnits.length && ((!allowAdditional && previousUnits.length !== units.length) || previousUnits.some(unit => incomingIndex.get(unit.id)?.sourceHash !== unit.sourceHash))) throw new Error('原版源文已改变，请建立新项目以保留现有文字成果');
    const inventory = { nativeManifestPath: path.join(extractedWorkbench, 'manifest.json'),
      reviewItems: compactReviewItems(extraction.reviewItems ?? []).map(item => ({ ...item, id: item.id ?? `candidate-${sha256(item).slice(0, 24)}` })),
      images: extraction.images ?? [], dynamicCandidates: extraction.dynamicCandidates ?? [], nativeCoverage: extraction.coverage,
      processedResources: extraction.processedResources ?? [], unitCount: units.length, kinds: [...new Set(units.map(unit => unit.kind))],
      capabilities: probe.capabilities, scriptUnits: extractedScripts.units?.length ?? 0 };
    const layout = { technicalSourceRoots, workbenchDir: extractedWorkbench, resourceRoot, imageReadRoot, scriptBinding: extractedScripts.binding,
      ...(extraction.engine === 'WOLF' ? { wolfNative: true } : {}),
      ...(extraction.rgssArchiveVersion === 3 ? { rgssArchiveVersion: 3 } : {}),
      inventory, sourceFingerprint: sha256({ native: extraction.sourceFingerprint ?? sha256(units.map(unit => [unit.legacyId, unit.sourceHash])),
        ...(extraction.lcfEngine ? { lcfEngine: extraction.lcfEngine } : {}),
        scripts: (extractedScripts.units ?? []).map(unit => [unit.id, sha256(unit.source)]) }) };
    onProgress?.({ ...layout, stage: '无改动回写验证' });
    const current = requiredProject(id);
    await workerCall('roundtrip', { projectId: id, workspaceDir: extractedWorkbench }, signal);
    const [rootDir, ...sourceRoots] = technicalReadRoots({ ...project, ...layout });
    const coverage = await scanResources({ projectId: id, rootDir, sourceRoots, decisions: current.coverageDecisions ?? [], inventory: { ...extraction, nativeManifestPath: path.join(extractedWorkbench, 'manifest.json'), reviewItems: layout.inventory.reviewItems, images: extraction.images ?? [] }, units, signal });
    await writeFile(path.join(extractedWorkbench, 'extraction-coverage.json'), JSON.stringify(coverage, null, 2));
    return { layout, coverage, units, extractedScripts };
  }

  async function saveStoryMaterial(directory, story) {
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'story.json');
    await writeFile(file, JSON.stringify(story), 'utf8');
    return { schema: story.schema, version: story.version, sourceRevision: story.sourceRevision,
      scenes: story.scenes.length, characters: story.characters.length, path: file };
  }

  async function readProjectLcfMode(project) {
    if (project.engine !== lcfFamily || !project.workbenchDir) return project;
    try {
      const frozen = await frozenLcfMode(project.workbenchDir);
      if (project.lcfEngine !== undefined && project.lcfEngine !== frozen.lcfEngine) throw new Error('工程记录与工作台冻结的 LCF 版本冲突');
      if (frozen.lcfEngineSource === 'legacy-unconfirmed') {
        await workerCall('roundtrip', { projectId: project.id, workspaceDir: project.workbenchDir });
      }
      if (!project.lcfWorkbenchError && Object.entries(frozen).every(([key, value]) => project[key] === value)) return project;
      return updateProject(project.id, { ...frozen, lcfWorkbenchError: undefined,
        ...(project.lcfWorkbenchError ? { lastError: undefined, stage: project.prepared ? '文字工作台就绪' : project.stage } : {}) });
    } catch (error) {
      const message = `${errorMessage(error)}。请另建工程提取核对，现有工作台与人工定稿已保留。`;
      return updateProject(project.id, { lcfWorkbenchError: message, status: 'paused', stage: 'LCF 版本需要核对', lastError: message });
    }
  }

  async function reopenWolfResources(project) {
    if (project.engine !== 'WOLF' || !project.workbenchDir || !project.prepared) return;
    try {
      if (!project.wolfNative) {
        const manifest = await readFile(path.join(project.workbenchDir, 'manifest.json'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!manifest || JSON.parse(manifest).engine !== 'WOLF') return;
      }
      await workerCall('wolfEncodingEvidence', { projectId: project.id, workspaceDir: project.workbenchDir, gameDir: project.gameDir });
      if (!project.wolfNative) updateProject(project.id, { wolfNative: true });
      resolveIssues(project.id, ['wolf-resource']);
    } catch (error) {
      const message = errorMessage(error);
      updateProject(project.id, { wolfNative: true, status: 'paused', stage: 'WOLF 原生资源需要核对', lastError: message });
      addIssue(project.id, 'wolf-resource', message, undefined, 'error', { code: error.code });
    }
  }

  async function prepareProject({ gameDir, name, outputDir, workspaceParent, lcfEngine, sourceLanguage }, retryId, onStarted, supplied) {
      if (lcfEngine !== undefined) checkLcfEngine(lcfEngine);
      if (!(await stat(gameDir)).isDirectory()) throw new Error('请选择游戏文件夹');
      if (closing || closed) throw new Error('工作台正在关闭');
      const id = retryId ?? randomUUID();
      if (retryId && preparing.has(id)) return detail(id);
      const previous = retryId ? availableProject(retryId) : undefined;
      const selected = lcfEngine ?? explicitLcfEngine(previous);
      const keepWorkbench = previous?.engine === lcfFamily && previous.workbenchDir && (previous.prepared || store.hasUnits(id));
      if (previous?.lcfWorkbenchError) throw new Error(previous.lcfWorkbenchError);
      if (keepWorkbench && hasLcfSupplements(previous)) throw new Error('本工作台已有补充资源，请另建工程按所选 LCF 版本核对；现有定稿已保留');
      const workspaceDir = previous?.workspaceDir ?? await createProjectWorkspace({ id, gameDir, workspaceParent });
      const attemptDir = previous ? path.join(workspaceDir, 'preparation', randomUUID()) : workspaceDir;
      await mkdir(attemptDir, { recursive: true });
      if (closing || closed) throw new Error('工作台正在关闭');
      if (preparing.has(id)) throw new Error('工程正在提取，请稍后核对版本');
      if (keepWorkbench && building.has(id)) throw new Error('请等待成品生成后核对 LCF 版本');
      const project = { ...previous, ...(typeof sourceLanguage === 'string' && sourceLanguage.trim() ? { sourceLanguage: sourceLanguage.trim() } : {}),
        ...(selected && !keepWorkbench ? { requestedLcfEngine: selected } : {}),
        id, name: name?.trim() || previous?.name || path.basename(gameDir), gameDir: path.resolve(gameDir), workspaceDir, storageLayout: PROJECT_LAYOUT,
        outputDir: outputDir ?? previous?.outputDir ?? path.dirname(workspaceDir), engine: previous?.engine ?? '识别中', prepared: keepWorkbench ? previous.prepared : false, nativeAttemptRevision: nativeRevision, status: 'preparing', stage: '识别引擎', createdAt: previous?.createdAt ?? now(), updatedAt: now(), targetLanguage: settings.targetLanguage };
      const controller = new AbortController();
      const { signal } = controller;
      let settled;
      preparing.set(id, { controller, done: new Promise((resolve) => { settled = resolve; }) });
      try {
      if (keepWorkbench) updateProject(id, { status: project.status, stage: project.stage });
      else { store.put('projects', project); emit(); }
      onStarted?.(detail(id));
      let nativePartial;
      try {
        const probe = supplied?.probe && supplied.probe.engine !== lcfFamily ? supplied.probe
          : await workerCall('probe', { gameDir: project.gameDir, projectId: id }, signal);
        const engine = typeof probe.engine === 'string' ? probe.engine : probe.engine?.id ?? probe.id ?? 'unknown';
        if (Array.isArray(probe.engines)) engines = probe.engines;
        updateCapability(engine, probe.capabilities);
        const isLcf = engine === lcfFamily;
        if (keepWorkbench && !isLcf) throw new Error('当前目录的引擎与原 LCF 工作台不同，请另建工程核对');
        updateProject(id, { engine, stage: '提取文字',
          ...(isLcf && !keepWorkbench ? { ...lcfFields(probe), requestedLcfEngine: selected, lcfSelectionRequired: false } : {}) });
        const requestedMode = { engine, lcfEngine: probe.lcfEngine, requestedLcfEngine: selected };
        const reuse = supplied?.extraction && matchesLcfMode(requestedMode, supplied.extraction)
          && (!isLcf || probe.lcfEngine && (!selected || selected === probe.lcfEngine));
        const extraction = reuse ? supplied.extraction : await workerCall('extract', { gameDir: project.gameDir, projectId: id,
          ...(isLcf && selected ? { lcfEngine: selected } : {}),
          workspaceDir: path.join(attemptDir, 'workbench'), nativeRecoveryCacheDir: path.join(workspaceDir, 'technical', 'native-recovery-cache'), allowEmpty: true }, signal);
        if (!Array.isArray(extraction.units)) throw new Error('适配器未提供可回写的文字单元');
        const stagedWorkbench = extraction.workspaceDir ?? extraction.workDir;
        let nativeStage, frozen;
        if (isLcf) {
          frozen = await frozenLcfMode(stagedWorkbench);
          if (!matchesLcfMode(requestedMode, frozen)
              || frozen.lcfEngine !== extraction.lcfEngine || frozen.lcfEngineSource !== extraction.lcfEngineSource) {
            throw Object.assign(new Error('LCF 提取结果与所选版本或工作台冻结记录冲突，请另建工程核对'), { code: 'LCF_ENGINE_CONFLICT' });
          }
        }
        nativePartial = extraction.nativeAttempt ? await registerNativeFailure({
          error: { code: 'NATIVE_PARTIAL_EVIDENCE', message: '原生提取保留了部分诊断材料，仍须正式回写验证', ...extraction.nativeAttempt },
          workspaceDir: stagedWorkbench ?? path.join(attemptDir, 'workbench'), projectDir: workspaceDir }) : undefined;
        if (stagedWorkbench) {
          const stagedFile = path.join(stagedWorkbench, 'technical', 'pinhao-native-extraction.json');
          await mkdir(path.dirname(stagedFile), { recursive: true });
          await writeFile(stagedFile, JSON.stringify({ probe, extraction }));
          nativeStage = { path: stagedFile, unitCount: extraction.units.length, revision: nativeRevision, status: 'extracted',
            ...(frozen ? { lcfEngine: frozen.lcfEngine } : {}), ...(nativePartial ? { nativePartial } : {}) };
          if (!keepWorkbench) updateProject(id, { nativeStage, ...frozen });
        }
        const { layout, units, coverage, extractedScripts } = await stageWorkbench({ project, probe, extraction,
          extractedWorkbench: stagedWorkbench ?? path.join(attemptDir, 'workbench'), scripts: supplied?.scripts,
          allowAdditional: supplied?.allowAdditional, signal, onProgress: keepWorkbench ? undefined : patch => updateProject(id, patch) });
        if (keepWorkbench) {
          // Only switch the writer after the independent workbench has verified every existing location and control.
          const existing = store.units(id), incoming = new Map(units.map(unit => [unit.id, unit]));
          if (existing.length !== units.length || existing.some(old => {
            const next = incoming.get(old.id);
            return !next || next.kind !== old.kind || sha256([old.context, old.tokens]) !== sha256([next.context, next.tokens]);
          })) throw new Error('两次提取的文字定位或控制符不同，请另建工程核对');
          const failure = extractionCoverageFailure(coverage, nativePartial?.repairBundle);
          const storyMaterial = await saveStoryMaterial(path.join(attemptDir, 'context'), buildStoryContext(existing, { sourceRevision: layout.sourceFingerprint }));
          signal.throwIfAborted();
          updateProject(id, { ...layout, ...frozen, storyMaterial, requestedLcfEngine: selected, nativeStage: { ...nativeStage, status: 'verified' },
            prepared: true, nativePrepared: true, coverage, stage: '文字工作台就绪', status: 'ready', lastError: undefined,
            adaptationRequest: failure ? { id: randomUUID(), nativeRevision, failure } : undefined,
            adaptationProgress: undefined, adaptationDeferred: false, buildRepair: undefined, nativeDependencyFailure: undefined,
            ...(previous.publication ? { publication: { generation: previous.publication.generation + 1, workbenchDir: layout.workbenchDir } } : {}),
            lcfSelectionRequired: false, roundtripError: undefined });
          return detail(id);
        }
        // Adapter-required candidates never set needsAdaptation, so they request their own bounded window
        // instead of leaving the derived adapter job plan unreachable.
        const failure = extractionCoverageFailure(coverage, nativePartial?.repairBundle);
        updateProject(id, { coverage, reviewDiagnosticsVersion: REVIEW_DIAGNOSTICS_VERSION, adaptationRequest: failure
          ? { id: previous?.adaptationRequest?.id ?? randomUUID(), nativeRevision, failure } : undefined });
        if (!units.length) {
          updateProject(id, { nativePrepared: true });
          const groups = coverage.nativeReviewIssues ?? [];
          const extractionComplete = !extraction.nativeAttempt || extraction.nativeAttempt.status === 'complete';
          if (engine === 'Unity' && failure && extractionComplete && !coverage.extractionIssues?.length && groups.length &&
              groups.every(group => ['csv_language_selection_required', 'json_language_selection_required'].includes(group.kind))) {
            updateProject(id, { status: 'ready', stage: languageReviewStage, lastError: undefined,
              nativeDependencyFailure: undefined, roundtripError: undefined, adaptationDeferred: false });
            resolveIssues(id, ['adapter', 'native-dependency']);
            return detail(id);
          }
          throw Object.assign(new Error('原生资源往返已完成，技术 Agent 继续定位显示文字'), { code: 'ZERO_TEXT_UNITS' });
        }
        store.transaction(id, () => {
          const options = buttonOptions(requiredProject(id));
          const proofs = new Map(units.filter(unit => unit.nativeButtonProof).map(unit => [unit.id, provenButtonEquivalence(unit, options)]));
          units.forEach((unit, index) => {
            const old = store.unit(id, unit.id);
            const membership = old?.buttonEquivalence, source = membership?.sourceResult;
            const invalidated = membership?.groupKey && (!sameButtonProof(proofs.get(unit.id), membership)
              || source && !sameButtonProof(proofs.get(source.unitId), source));
            const next = old ? { ...unit, translation: old.translation, notes: old.notes, revision: old.revision, status: old.status,
              ...(old.locked !== undefined ? { locked: old.locked } : {}),
              ...(old.manualLock !== undefined ? { manualLock: old.manualLock } : {}),
              ...(old.confirmation !== undefined ? { confirmation: old.confirmation } : {}),
              ...(old.translationLanguage ? { translationLanguage: old.translationLanguage } : {}),
              ...(old.notesOrigin !== undefined ? { notesOrigin: old.notesOrigin } : {}),
              ...(membership ? { buttonEquivalence: invalidated ? { ...membership, invalidated: true } : membership } : {}),
              ...(old.termChoices !== undefined ? { termChoices: old.termChoices } : {}),
              ...(old.terminologyReview !== undefined ? { terminologyReview: old.terminologyReview } : {}),
              ...(old.terminologyNormalization !== undefined ? { terminologyNormalization: old.terminologyNormalization } : {}),
              ...(old.lockedNameReviews !== undefined ? { lockedNameReviews: old.lockedNameReviews } : {}),
              ...((!invalidated || !sampledCoverage(old.reviewCoverage)) && old.reviewCoverage !== undefined ? { reviewCoverage: old.reviewCoverage } : {}),
              ...(old.buttonReuseFallback !== undefined ? { buttonReuseFallback: old.buttonReuseFallback } : {}),
              ...(old.review !== undefined ? { review: old.review } : {}) } : unit;
            validateTranslation(next, next.translation); store.putUnit(id, next, index);
            if (!old) store.addRevision(id, next);
          });
        });
        const storyMaterial = await saveStoryMaterial(path.join(workspaceDir, 'context'), projectStory(id));
        updateProject(id, { storyMaterial });
        for (const issue of extractedScripts.issues ?? []) addIssue(id, 'script-review', `${issue.file}${issue.line ? `:${issue.line}` : ''}：${issue.message}`);
        reportExtractionIssues(id, extraction);
        resolveIssues(id, ['adapter']);
        updateProject(id, { prepared: true, nativePrepared: true, ...(isLcf ? { lcfSelectionRequired: false } : {}), nativeStage: { ...requiredProject(id).nativeStage, status: 'verified' },
          adaptationDeferred: false, nativeDependencyFailure: undefined, roundtripError: undefined, status: 'ready', stage: '文字工作台就绪', lastError: undefined });
      } catch (error) {
        if (keepWorkbench) {
          updateProject(id, { status: previous.status, stage: previous.stage, lastError: `${errorMessage(error)}。现有工作台与人工定稿已保留。` });
          return detail(id);
        }
        if (['LCF_ENGINE_UNCONFIRMED', 'LCF_ENGINE_CONFLICT', 'LCF_ENGINE_INVALID'].includes(error.code)) {
          updateProject(id, { status: 'paused', stage: '请核对 LCF 版本', lcfSelectionRequired: true, nativeStage: undefined,
            adaptationRequest: undefined, lastError: errorMessage(error) });
          return detail(id);
        }
        let nativeFailure;
        try { nativeFailure = await registerNativeFailure({ error, workspaceDir: path.join(attemptDir, 'workbench'), projectDir: workspaceDir }); }
        catch (invalidArtifact) { error = invalidArtifact; nativeFailure = { code: error.code, message: errorMessage(error) }; }
        if (nativePartial?.repairBundle && !nativeFailure.repairBundle) nativeFailure = { ...nativeFailure, repairBundle: nativePartial.repairBundle };
        if (!signal.aborted && !isNativeDependencyFailure(error)) {
          updateProject(id, { nativeDependencyFailure: undefined });
          resolveIssues(id, ['native-dependency']);
        }
        if (signal.aborted) updateProject(id, { status: 'paused', stage: '准备已取消', lastError: undefined });
        else if (isNativeDependencyFailure(error)) {
          updateProject(id, { status: 'paused', stage: '原生工具需要处理', lastError: errorMessage(error),
            nativeDependencyFailure: { ...nativeFailure, environmentFingerprint: nativeRevision }, adaptationRequest: previous?.adaptationRequest });
          addIssue(id, 'native-dependency', errorMessage(error), undefined, 'error');
        }
        else if (storageFailure(error)) {
          updateProject(id, { status: 'paused', stage: '工作磁盘需要处理', lastError: storageFailureMessage });
        } else if (hostFailure(error)) {
          updateProject(id, { status: 'paused', stage: '已保存材料需要核对', lastError: errorMessage(error) });
        } else {
          updateProject(id, { status: 'failed', stage: '技术适配就绪', lastError: errorMessage(error), adaptationRequest: { id: previous?.adaptationRequest?.id ?? randomUUID(), nativeRevision, failure: nativeFailure } });
          addIssue(id, 'adapter', errorMessage(error), undefined, 'error');
        }
      }
      return detail(id);
      } finally { preparing.delete(id); settled(); }
  }

  const api = {
    async setAssistEnabled({ projectId, enabled }) {
      requiredProject(projectId);
      if (typeof enabled !== 'boolean') throw new Error('请选择开启或关闭实时辅助');
      updateProject(projectId, { assistEnabled: enabled });
      return detail(projectId);
    },
    async setWorkspaceExecution({ projectId, granted }) {
      const project = requiredProject(projectId);
      if (typeof granted !== 'boolean') throw new Error('请选择允许或撤销本地技术脚本执行');
      if (!granted && (project.status === 'running' || [...active.values()].some(job => job.projectId === projectId))) throw new Error('请先暂停项目，等待技术脚本结束后撤销授权');
      updateProject(projectId, { workspaceExecution: { granted, mode: 'current-user', ...(granted ? { grantedAt: now() } : {}) } });
      return detail(projectId);
    },
    async grantAdaptationBudget({ projectId, grantId, httpAttempts, windows = 1, reason }) {
      const project = availableProject(projectId);
      if (!project.adaptationRequest || project.status === 'running') throw new Error('请先暂停尚未完成的技术任务，再明确追加预算');
      const owner = budgetFor(project);
      owner.grantAdditional({ grantId, httpAttempts, windows, reason });
      updateProject(projectId, { adaptationRequest: { ...project.adaptationRequest, controlGrantId: grantId },
        adaptationProgress: { ...project.adaptationProgress, accounting: owner.snapshot(),
        blocked: false, retryable: true, continuationNeeded: false } });
      return detail(projectId);
    },
    async getRecollection(input) { return recollection.get(input); },
    async scanRecollection(input) {
      try { return await recollection.scan(input); }
      catch (error) { throw Object.assign(new Error(errorMessage(error)), { name: error.name, code: error.code }); }
    },
    async prepareRecollection(input) { return recollection.selection(input); },
    async captureRecollection(input) { return recollection.capture(input); },
    async getRecollectionBackup(input) { return recollection.backup(input); },
    async updateRecollectionBackup(input) { return recollection.update(input); },
    async snapshot() { return { projects: projects().map(summary), settings: publicSettings(settings), engines }; },
    async getProjectContext({ projectId }) { return projectContext(projectId); },
    async getProject({ projectId, summaryOnly = false }) {
      const project = requiredProject(projectId);
      if (project.adaptationProgress?.blocked) await refreshVerificationCapabilities(project);
      const pointer = requiredProject(projectId).textRound;
      if (pointer && ['scene', 'consistency', 'resolve'].includes(pointer.phase) && !pointer.progress) {
        saveReviewProgress(projectId, await loadRound(projectId));
      }
      return detail(projectId, { summaryOnly });
    },
    async listProjectIssues({ projectId, offset = 0, limit = 50, filter, unitId, revision, sourceHash, sourceFingerprint }) {
      requiredProject(projectId);
      offset = Number.isFinite(offset) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(offset))) : 0;
      limit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 50;
      return store.issuePage(projectId, { offset, limit, filter, unitId, revision, sourceHash, sourceFingerprint });
    },
    async diagnosticSnapshot({ projectId } = {}) {
      const head = project => ({ id: project.id, status: project.status, stage: project.stage,
        createdAt: project.createdAt, updatedAt: project.updatedAt, workspaceDir: project.workspaceDir,
        runId: project.runConfig?.runId, runMode: project.runConfig?.mode,
        inFlight: [...active.values()].filter(job => job.projectId === project.id).length });
      if (!projectId) return projects().map(head);
      return { ...head(requiredProject(projectId)), ...store.diagnosticStats(projectId) };
    },
    async listText({ projectId, offset = 0, limit = 100, search = '', filter = '', reviewRoundId, unitId }) {
      const project = availableProject(projectId);
      if (unitId !== undefined) {
        const unit = store.unit(projectId, unitId);
        return { total: unit ? 1 : 0, units: unit ? [unit] : [] };
      }
      offset = Math.max(0, Math.floor(offset)); limit = Math.max(1, Math.min(1000, Math.floor(limit)));
      if (filter === 'reviewed') {
        const pointer = project.textRound;
        if (reviewRoundId && reviewRoundId !== pointer?.id) return { total: 0, units: [], sceneReview: { state: 'changed', committed: false } };
        if (!pointer || !['scene', 'consistency', 'resolve', 'commit', 'committed'].includes(pointer.phase)) {
          return { total: 0, units: [], sceneReview: { state: 'none', committed: false } };
        }
        let round = await loadRound(projectId);
        if (requiredProject(projectId).textRound?.path !== pointer.path || requiredProject(projectId).textRound?.id !== round.id) return { total: 0, units: [], sceneReview: { state: 'changed', committed: false } };
        if (!round.format) return { total: 0, units: [], sceneReview: { state: 'none', committed: false } };
        const committed = Boolean(pointer.committedAt ?? round.committedAt);
        if (!committed) round = refreshReviewRound(round, textSnapshot(projectId).units, undefined, project.nameGlossary).round;
        const tasks = store.tasks(projectId, { reviewRoundId: round.id, sceneResultsOnly: true });
        const query = search.toLowerCase();
        const units = savedSceneReviewUnits(round, tasks).filter(unit => !query
          || [unit.source, unit.translation, unit.notes, unit.id].some(value => String(value ?? '').toLowerCase().includes(query)));
        return { total: units.length, units: units.slice(offset, offset + limit), sceneReview: { roundId: round.id, state: 'saved', committed } };
      }
      return store.page(projectId, { offset, limit, search, filter });
    },
    async createProject(input) { return prepareProject(input); },
    async reconnectProject({ workspaceDir }) {
      if (closing || closed) throw new Error('工作台正在关闭');
      const project = await store.reconnectProject({ workspaceDir });
      const id = project.id;
      if (preparing.has(id) || building.has(id) || cleaning.has(id) || [...active.values(), ...operations.values()].some(job => job.projectId === id)) throw new Error('该工程正在处理中，请暂停后重新打开');
      projectSnapshots.delete(id); textSnapshots.delete(id);
      pauseInterruptedWork(id);
      await backfillTextEvidence(requiredProject(id));
      await readProjectLcfMode(requiredProject(id));
      await reopenWolfResources(requiredProject(id));
      emit();
      return detail(id);
    },
    async beginProject(input) {
      return new Promise((resolve, reject) => { void prepareProject(input, undefined, resolve).catch(reject); });
    },
    async saveSettings(input) {
      if (!input || !Number.isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 32) throw new Error('并发数范围为 1 到 32');
      const percent = input.lowRiskMenuReviewPercent ?? settings.lowRiskMenuReviewPercent;
      if (percent !== 0 && menuReviewPercent(percent) !== percent) throw new Error('低风险菜单抽审比例须为 1 到 100 的整数，关闭时为 0');
      const next = { id: 'global', ...defaultSettings(defaultTargetLanguage), concurrency: input.concurrency,
        lowRiskMenuReviewPercent: percent,
        textRequestBudget: normalizeTextRequestBudget(input.textRequestBudget ?? settings.textRequestBudget) };
      const persistConnection = async (incoming, previous) => {
        const result = { baseUrl: String(incoming?.baseUrl ?? '').trim(), model: String(incoming?.model ?? '').trim(), ...reasoningPreference(incoming), ...connectionCapacity(incoming) };
        const url = new URL(result.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('API 地址格式无效');
        applyModelReasoning({}, result);
        const verifiedBilling = normalizeVerifiedBilling({ ...result,
          verifiedBilling: incoming?.apiKey && incoming.verifiedBilling?.binding ? undefined : incoming?.verifiedBilling });
        if (verifiedBilling) result.verifiedBilling = verifiedBilling;
        if (incoming?.apiKey) {
          if (!secrets?.encrypt) throw new Error('请通过桌面主机保存密钥');
          secretValues.add(incoming.apiKey);
          result.keyCipher = await secrets.encrypt(incoming.apiKey);
        } else if (previous?.keyCipher) result.keyCipher = previous.keyCipher;
        return result;
      };
      next.connection = await persistConnection(input.connection, settings.connection);
      next.roles = {};
      for (const role of roles) next.roles[role] = { useShared: input.roles?.[role]?.useShared !== false, connection: await persistConnection(input.roles?.[role]?.connection ?? defaultConnection(), settings.roles[role].connection) };
      next.pauseOnLocalFailure = Boolean(input.pauseOnLocalFailure);
      next.processImages = Boolean(input.processImages);
      next.proofreading = input.proofreading !== false;
      next.targetLanguage = input.targetLanguage?.trim() || defaultTargetLanguage;
      next.fontPath = typeof input.fontPath === 'string' ? input.fontPath : '';
      settings = next; configureRequestSlots(settings.concurrency); store.put('settings', settings); emit(); wake(); return publicSettings(settings);
    },
    async testConnection({ role = 'translation' } = {}) {
      if (active.size >= settings.concurrency) return { ok: false, message: '任务池正在处理模型请求，请稍后测试连接。' };
      const jobId = `connection:${randomUUID()}`;
      const controller = new AbortController();
      active.set(jobId, { controller });
      try {
        const taskRole = role === 'shared' ? 'translation' : role;
        const connection = await connectionFor(taskRole, role === 'shared' ? settings.connection : undefined);
        const wire = taskRole === 'technical' ? undefined : createTextWire({ task: taskRole,
          ...(taskRole === 'proofreading' ? { responseProtocol: 'pinhao-review-1' } : {}),
          units: [{ id: 'connection-probe', source: 'Good morning.', ...(taskRole === 'proofreading' ? { currentTranslation: 'Morning.' } : {}) }], referenceOnly: [], glossary: [] });
        const result = await provider({ role: taskRole, connection,
          system: wire ? `这是短文字连接测试。${wire.review ? '逐条校对现译' : '翻译原文'}，目标语言：${settings.targetLanguage}。按下方分段协议交付，不附加说明。` : 'Reply only with JSON: {"records":[]}',
          prompt: wire?.prompt ?? '连接测试。请返回 {"records":[]}。', ...(wire ? { wire } : {}),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]) });
        const valid = !wire ? Array.isArray(result?.records) : wire.review ? result?.review?.reviewedIds?.includes('connection-probe')
          : result?.records?.length === 1 && result.records[0].id === 'connection-probe' && typeof result.records[0].translation === 'string' && Boolean(result.records[0].translation.trim());
        if (!valid || result.responseRepair || result.evidenceRequests?.length) throw Object.assign(
          new Error('接口已响应，但短文字交稿未通过，请检查模型返回格式后重试'), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        return { ok: true, message: wire ? '接口连接与短文字交稿测试通过' : '接口连接与基础返回测试通过' };
      } catch (error) {
        const statusCode = Number(error?.statusCode);
        const retryAfterMs = Number(error?.retryAfterMs);
        const categories = ['cancelled', 'provider_capacity', 'rate_limit', 'authentication', 'output_truncated', 'response_structure', 'model_refusal', 'reasoning_only', 'empty_response', 'timeout', 'transport'];
        const category = error?.name === 'TimeoutError' ? 'timeout' : error?.category ?? (textStructureFailure(error) ? 'response_structure' : undefined);
        return {
          ok: false, message: errorMessage(error),
          ...(asError(error).code ? { code: asError(error).code } : {}),
          ...(Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? { statusCode } : {}),
          ...(categories.includes(category) ? { category } : {}),
          ...(error?.retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
        };
      }
      finally { active.delete(jobId); wake(); }
    },
    async continueAvailableText({ projectId, mode }) {
      const project = availableProject(projectId);
      if (project.lcfSelectionRequired || project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError ?? project.lastError ?? '请先确认 LCF 版本');
      if (project.status === 'running' || preparing.has(projectId)) throw new Error('请先暂停当前制作，再切换处理阶段');
      while ([...active.values()].some(job => job.projectId === projectId) || building.has(projectId)) await new Promise(resolve => setTimeout(resolve, 10));
      await deferRemainingAdaptation(projectId);
      return api.startProject({ projectId, mode });
    },
    async retryAdaptation({ projectId, missingClues, recheck = false, lcfEngine }) {
      const clues = normalizeMissingClues(missingClues);
      if (typeof recheck !== 'boolean') throw new Error('重查选项 recheck 须为布尔值');
      let project = availableProject(projectId);
      if (project.status === 'running' || preparing.has(projectId)) throw new Error('请先暂停当前制作，再补充剩余资源');
      if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
      if (lcfEngine !== undefined) {
        checkLcfEngine(lcfEngine);
        if (project.engine !== lcfFamily) throw new Error('仅 RPG Maker 2000/2003 工程可以选择 LCF 版本');
        if (building.has(projectId) || [...active.values()].some(job => job.projectId === projectId)) throw new Error('请等待当前操作结束后核对 LCF 版本');
        project = await readProjectLcfMode(project);
        if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
        return prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir, lcfEngine }, projectId);
      }
      if (project.lcfSelectionRequired) throw new Error(project.lastError ?? '请先确认 LCF 版本');
      project = await refreshVerificationCapabilities(project);
      // continueAvailableText leaves the old technical request attached while the user
      // finishes and exports with the text already available. A real-machine missing
      // line must be able to reopen that request; it is a deliberate supplemental pass,
      // not an attempt to add clues to an ordinary in-progress project.
      const deferredAfterContinue = Boolean(clues && project.engine !== 'Unity' && project.adaptationDeferred === true
        && project.adaptationRequest && (project.status === 'completed' || store.all('builds', projectId).length > 0));
      if (clues && (project.engine === 'Unity'
          || project.adaptationRequest && !deferredAfterContinue && sha256(clues) !== sha256(project.adaptationRequest.missingClues ?? []))) {
        throw new Error('新漏句线索适用于已结案的非 Unity 工程');
      }
      const locateClueFiles = async target => {
        try { return await findMissingClueFiles({ roots: technicalReadRoots(target), clues }); }
        catch (error) { if (error?.name === 'AbortError') throw error; return []; }
      };
      if (deferredAfterContinue) {
        const missingClueFiles = await locateClueFiles(project);
        // The old request may have exhausted its own HTTP/window accounting. Start a
        // fresh supplemental request so the reported lines get a real recheck budget.
        store.transaction(projectId, () => {
          updateProject(projectId, {
            adaptationRequest: { id: randomUUID(), nativeRevision, kind: 'incremental-recheck', missingClues: clues,
              ...(missingClueFiles.length ? { missingClueFiles } : {}),
              failure: { code: 'INCREMENTAL_RECHECK', message: '请按漏句线索补充尚未接入的显示文字', triggers: project.coverage?.triggers ?? [] } },
            adaptationProgress: { status: 'needs-review', retryable: true, blocked: false, reason: '准备重查遗漏文字' },
            adaptationDeferred: false, lastError: undefined,
          });
        });
        project = requiredProject(projectId);
      } else if (!project.adaptationRequest) {
        assertAdaptationAllowance(project);
        const workbenchDir = project.workbenchDir;
        const incrementalRecheck = project.engine !== 'Unity' && (recheck || Boolean(clues));
        let inventory = project.inventory, projected;
        if (incrementalRecheck) {
          if (!project.prepared || !workbenchDir) throw new Error('请先完成工作台准备，再重查遗漏文字');
        } else {
          if (project.engine !== 'Unity' || !(project.prepared || project.nativePrepared) || !project.nativeStage?.path || !workbenchDir) throw new Error('当前资源适配已完成');
          projected = await workerCall('native_review', { projectId, workspaceDir: workbenchDir, acceptedOnly: true, coverageOnly: true });
          if (!Array.isArray(projected?.reviewItems)) throw new Error('原生显示覆盖检查需要返回完整待处理清单');
          inventory = { ...inventory, reviewItems: compactReviewItems(projected.reviewItems) };
        }
        const coverage = await scanResources({ projectId, rootDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'),
          sourceRoots: [...(project.imageReadRoot ? [path.resolve(project.gameDir, project.resourceRoot ?? '.')] : []), ...(project.technicalSourceRoots ?? [])],
          inventory: { ...inventory, coverage: inventory.nativeCoverage }, units: textSnapshot(projectId).units,
          decisions: project.coverageDecisions ?? [], scanCache: false });
        project = requiredProject(projectId);
        if (project.workbenchDir !== workbenchDir || project.adaptationRequest || project.status === 'running' || preparing.has(projectId)) throw new Error('项目已开始其他制作，请暂停后重新检查遗漏文字');
        const missingClueFiles = clues && incrementalRecheck ? await locateClueFiles(project) : [];
        const needsAdaptation = incrementalRecheck || coverage.needsAdaptation || (coverage.summary?.adapterCandidates ?? 0) > 0;
        store.transaction(projectId, () => {
          const failure = { code: incrementalRecheck ? 'INCREMENTAL_RECHECK' : 'EXTRACTION_COVERAGE',
            message: incrementalRecheck ? '请重查玩家可见文字，仅补充尚未接入的显示位置' : '资源覆盖记录发现显示文字缺口', triggers: coverage.triggers };
          updateProject(projectId, { inventory, coverage, ...(needsAdaptation ? {
            adaptationRequest: { id: randomUUID(), nativeRevision, failure, ...(incrementalRecheck ? { kind: 'incremental-recheck' } : {}), ...(clues ? { missingClues: clues } : {}),
              ...(missingClueFiles.length ? { missingClueFiles } : {}) },
            adaptationProgress: { status: 'needs-review', retryable: true, blocked: false, reason: incrementalRecheck ? '准备重查遗漏文字' : '发现尚未提取的文字，准备继续处理' }, adaptationDeferred: false,
          } : {}) });
          if (projected) updateReviewIssue(projectId, groupReviewDiagnostics(projected.reviewItems));
        });
        if (!needsAdaptation) return detail(projectId);
        project = requiredProject(projectId);
      } else {
        assertAdaptationAllowance(project);
        if (clues && !project.adaptationRequest.missingClueFiles?.length) {
          const missingClueFiles = await locateClueFiles(project);
          if (missingClueFiles.length) {
            updateProject(projectId, { adaptationRequest: { ...project.adaptationRequest, missingClueFiles } });
            project = requiredProject(projectId);
          }
        }
      }
      if (project.adaptationProgress?.blocked && project.adaptationRequest.retryContext === adaptationRetryContext(project)) throw Object.assign(new Error(project.adaptationProgress.reason ?? '已保存具体阻碍，请先补充所需条件'), {
        code: project.adaptationProgress.stopReasonCode ?? 'ADAPTATION_PENDING', blockedNeeds: project.adaptationProgress.blockedNeeds,
        candidateId: project.adaptationProgress.candidateId, validationId: project.adaptationProgress.validationId });
      updateProject(projectId, { adaptationDeferred: false });
      return api.startProject({ projectId, retryAdaptation: true });
    },
    async startProject({ projectId, mode, retryAdaptation = false }) {
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      let project = availableProject(projectId);
      if (preparing.has(projectId)) return detail(projectId);
      if (project.lcfSelectionRequired || project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError ?? project.lastError ?? '请先确认 LCF 版本');
      if (project.nativeDependencyFailure || catalogAvailable && (project.prepared === false || retryAdaptation)) {
        applyNativeCatalog(await workerCall('catalog', {}));
      }
      if (project.nativeDependencyFailure) {
        if (project.nativeDependencyFailure.environmentFingerprint === nativeRevision) throw nativeWorkerError(project.nativeDependencyFailure);
        updateProject(projectId, { nativeRetryRevision: nativeRevision });
        return prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId);
      }
      const reusableStage = project.nativeStage?.revision === nativeRevision && (project.engine !== lcfFamily
        || project.nativeStage.lcfEngine && project.nativeStage.lcfEngine === (explicitLcfEngine(project) ?? project.lcfEngine));
      const nativeRetryConsumed = project.nativeRetryRevision === nativeRevision || reusableStage
        || (project.nativeRetried === true && project.nativeAttemptRevision === nativeRevision);
      if (project.prepared === false && !project.nativePrepared && reusableStage && project.nativeRetryRevision !== nativeRevision) {
        const relative = path.relative(project.workspaceDir, project.nativeStage.path);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('原生暂存结果需要位于当前项目内');
        const staged = JSON.parse(await readFile(project.nativeStage.path, 'utf8'));
        updateProject(projectId, { nativeRetryRevision: nativeRevision });
        const retried = await prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId, undefined, staged);
        project = requiredProject(projectId);
        if (project.prepared) return retried;
      }
      if (project.prepared === false && project.adaptationRequest && (project.adaptationRequest.nativeRevision !== nativeRevision || (!project.nativePrepared && !nativeRetryConsumed))) {
        updateProject(projectId, { nativeRetryRevision: nativeRevision, adaptationRequest: { ...project.adaptationRequest, nativeRevision } });
        const retried = await prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId);
        project = requiredProject(projectId);
        if (project.prepared) return retried;
      }
      if (!project.adaptationRequest && (project.prepared === false || !project.workbenchDir || !store.counts(projectId).total)) return prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId);
      project = await refreshVerificationCapabilities(project);
      if (!project.adaptationDeferred && project.adaptationProgress?.blocked && project.adaptationRequest?.retryContext === adaptationRetryContext(project)) throw Object.assign(new Error(project.adaptationProgress.reason ?? '已保存具体阻碍，请先补充所需条件'), {
        code: project.adaptationProgress.stopReasonCode ?? 'ADAPTATION_PENDING', blockedNeeds: project.adaptationProgress.blockedNeeds,
        candidateId: project.adaptationProgress.candidateId, validationId: project.adaptationProgress.validationId });
      const continuing = project.status === 'paused' || Boolean(project.textRound && project.textRound.phase !== 'committed');
      mode ??= continuing ? project.runConfig?.mode ?? 'all' : 'all';
      if (!['all', 'translation', 'proofreading', 'review-issues', 'repair'].includes(mode)) throw new Error('制作阶段无效');
      if (project.status === 'running') {
        if (mode !== (project.runConfig?.mode ?? 'all')) throw new Error('请先暂停当前阶段');
        return detail(projectId);
      }
      await planning.get(projectId);
      while ([...active.values()].some((job) => job.projectId === projectId) || building.has(projectId)) await new Promise((resolve) => setTimeout(resolve, 10));
      textRecovery.delete(projectId);
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      requiredProject(projectId);
      if ((!project.adaptationDeferred && project.adaptationRequest?.kind === 'incremental-recheck')
          || (retryAdaptation && project.adaptationRequest && (project.runConfig?.extractionOnly || !configuredConnection('translation').model || !store.counts(projectId).total))) {
        const technical = clone(configuredConnection('technical'));
        await connectionFor('technical', technical);
        updateProject(projectId, { status: 'running', stage: '正在提取文字', lastError: undefined,
          runConfig: { extractionOnly: true, targetLanguage: settings.targetLanguage, connections: { technical } } });
        await plan(projectId); wake(); return detail(projectId);
      }
      const reviewOnly = ['proofreading', 'review-issues'].includes(mode);
      const proofreading = reviewOnly || (mode !== 'translation' && settings.proofreading);
      if (!reviewOnly) await connectionFor('translation');
      if (proofreading || mode === 'repair') await connectionFor('proofreading');
      if (project.adaptationRequest && !project.adaptationDeferred) await connectionFor('technical');
      refusals.set(projectId, 0);
      const languageChanged = (project.runConfig?.targetLanguage ?? project.targetLanguage) !== settings.targetLanguage;
      if (languageChanged && ['proofreading', 'review-issues', 'repair'].includes(mode)) throw new Error('目标语言已改变，请先翻译当前项目');
      const resuming = continuing && mode === (project.runConfig?.mode ?? 'all') && !languageChanged;
      const previousLanguage = project.runConfig?.targetLanguage ?? project.targetLanguage;
      const allText = store.units(projectId).map(unit => languageChanged && previousLanguage && isAutomationProtected(unit)
        && ['translated', 'proofread'].includes(unit.status) && !unit.translationLanguage ? { ...unit, translationLanguage: previousLanguage } : unit);
      const glossary = resuming && project.nameGlossary ? project.nameGlossary : scanTerminology(allText, project.nameGlossary, settings.targetLanguage);
      const questionIds = new Set(store.all('issues', projectId).filter(isReviewIssue).map(issue => issue.unitId));
      if (reviewOnly && !resuming) for (const check of currentNameChecks(project, allText, glossary)) questionIds.add(check.unitId);
      const eligibleReview = unit => !isAutomationProtected(unit)
        && (['translated', 'proofread'].includes(unit.status) || unit.status === 'skipped' && unit.skipRole === 'proofreading');
      const questionTargets = allText.filter(unit => eligibleReview(unit) && (unit.review?.status === 'needs_evidence' || questionIds.has(unit.id)));
      const scopeUnitIds = resuming ? project.runConfig?.scopeUnitIds : mode === 'review-issues'
        ? questionTargets.map(unit => unit.id)
        : mode === 'proofreading' ? allText.filter(eligibleReview).map(unit => unit.id) : mode === 'repair' ? allText.filter((unit) => unit.status === 'skipped' || glossaryConflicts(unit, unit.translation, glossary).length).map((unit) => unit.id) : undefined;
      const inScope = createRunScope(scopeUnitIds);
      if (reviewOnly && !scopeUnitIds?.length) throw new Error(mode === 'review-issues' ? '当前项目没有待定向重审的文字疑点' : '当前项目尚无可校对的译文');
      const skippedExhausted = [], parked = [];
      store.transaction(projectId, () => {
        if (languageChanged) for (const unit of allText) if (isAutomationProtected(unit) && unit.translationLanguage) store.putUnit(projectId, unit);
        const failedTasks = store.tasks(projectId, { statuses: ['skipped', 'paused'] });
        for (const unit of store.units(projectId)) if (!isAutomationProtected(unit) && inScope(unit) && (languageChanged || unit.status === 'skipped' || (reviewOnly && !resuming))) {
          const failed = failedTasks.findLast((task) => task.input?.some((input) => input.id === unit.id && input.revision === unit.revision));
          const role = unit.skipRole ?? failed?.role;
          if (!languageChanged && resuming && mode !== 'repair' && unit.status === 'skipped'
              && unit.skipKey === skipKeyFor(projectId, unit, role)) continue;
          const status = !languageChanged && (reviewOnly || role === 'proofreading') ? 'translated' : 'pending';
          // A unit whose own text keeps failing the same local check is not bought again; an edited
          // revision, a new role or a new target language starts a fresh count through skipRecord.
          const exhausted = status === 'pending' && !languageChanged && unit.status === 'skipped'
            && (unit.skipCount ?? 0) >= skipRetryLimit && unit.skipKey === skipKeyFor(projectId, unit, role);
          if (exhausted) { if (!unit.skipExhausted) store.putUnit(projectId, { ...unit, skipExhausted: true }); skippedExhausted.push({ id: unit.id }); continue; }
          store.putUnit(projectId, { ...unit, status, skipRole: undefined, skipExhausted: undefined,
            ...((languageChanged || reviewOnly) ? { reviewCoverage: undefined } : {}) });
        }
        // A pending unit that already spent its failure cycles is parked for the same reason: a
        // continuation may not bill identical work again. Editing it or the glossary clears the tally.
        for (const unit of store.units(projectId)) {
          if (!pendingTranslation(unit) || !inScope(unit) || languageChanged || reviewOnly) continue;
          if ((unit.skipCount ?? 0) < skipRetryLimit || unit.skipKey !== skipKeyFor(projectId, unit, unit.skipRole)) continue;
          store.putUnit(projectId, { ...unit, status: 'skipped', skipExhausted: true });
          parked.push({ id: unit.id });
        }
        // `attempts` is a cumulative record of spent model retries and is never zeroed; only the
        // per-continuation window is renewed, so the history stays visible while paid work is bounded.
        for (const task of store.tasks(projectId, { statuses: ['skipped', 'failed', 'paused', 'queued', 'stale'] })) {
          if (resuming && mode !== 'repair' && !languageChanged && task.status === 'skipped') {
            const connectionRole = task.role === 'proofreading' ? 'translation' : task.role;
            const selected = settings.roles[connectionRole]?.useShared ? settings.connection : settings.roles[connectionRole]?.connection;
            const sameConnection = sha256([task.connection?.baseUrl, task.connection?.model, task.connection?.keyCipher, ...Object.values(reasoningPreference(task.connection))])
              === sha256([selected?.baseUrl, selected?.model, selected?.keyCipher, ...Object.values(reasoningPreference(selected))]);
            if (sameConnection && (task.reviewRoundId || task.unitIds.every(id => store.unit(projectId, id)?.status !== 'pending'))) continue;
          }
          store.putTask(projectId, { ...task, status: ['glossary', 'glossary-repair'].includes(task.kind) ? 'cancelled' : 'paused', windowAttempts: 0, transportWindowAttempts: 0 });
        }
        updateProject(projectId, { status: 'running', stage: { all: '翻译与校对', translation: '翻译', proofreading: '校对', 'review-issues': '定向重审疑点', repair: '定向补漏' }[mode], lastError: undefined, targetLanguage: settings.targetLanguage,
          semanticPreparation: languageChanged ? undefined : project.semanticPreparation,
          textRound: resuming ? project.textRound : undefined,
          nameGlossary: glossary, runConfig: { runId: resuming ? project.runConfig?.runId ?? randomUUID() : randomUUID(), mode, ...(scopeUnitIds ? { scopeUnitIds } : {}), targetLanguage: settings.targetLanguage, proofreading, processImages: settings.processImages,
            lowRiskMenuReviewPercent: mode === 'all' ? menuReviewPercent(resuming ? project.runConfig?.lowRiskMenuReviewPercent : settings.lowRiskMenuReviewPercent) : 0,
            textRequestBudget: clone(settings.textRequestBudget), connections: Object.fromEntries(roles.map(role => [role, clone(configuredConnection(role))])) } });
      });
      for (const unit of [...skippedExhausted, ...parked]) addIssue(projectId, 'local-skip', `该条文字已连续 ${skipRetryLimit} 次未通过本地校验，本次继续保留原状、不再重复请求；请手动修改译文、术语或更换模型后再试`, unit.id);
      await plan(projectId); wake(); return detail(projectId);
    },
    async pauseProject({ projectId }) {
      if (preparing.has(projectId)) return api.cancelProject({ projectId });
      clearAdaptationWake(projectId);
      textRecovery.delete(projectId);
      updateProject(projectId, { status: 'paused', stage: '已暂停' });
      for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
      for (const task of store.tasks(projectId, { statuses: ['queued'] })) store.putTask(projectId, { ...task, status: 'paused' });
      return detail(projectId);
    },
    async cancelProject({ projectId }) {
      requiredProject(projectId);
      clearAdaptationWake(projectId);
      textRecovery.delete(projectId);
      const preparation = preparing.get(projectId);
      updateProject(projectId, { status: 'paused', stage: preparation ? '正在取消准备' : '正在暂停', lastError: undefined });
      preparation?.controller.abort();
      recollection.cancel(projectId);
      buildControllers.get(projectId)?.abort();
      for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
      for (const task of store.tasks(projectId, { statuses: ['queued'] })) store.putTask(projectId, { ...task, status: 'paused' });
      await preparation?.done;
      await planning.get(projectId);
      await Promise.allSettled([...operations.values()].filter((operation) => operation.projectId === projectId).map((operation) => operation.promise));
      while ([...active.values()].some((job) => job.projectId === projectId) || building.has(projectId)) await new Promise((resolve) => setTimeout(resolve, 10));
      updateProject(projectId, { status: 'paused', stage: preparation ? '准备已取消' : '已暂停', lastError: undefined });
      return detail(projectId);
    },
    async deleteProject({ projectId, removeWorkspace = false }) {
      const project = requiredProject(projectId);
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后删除');
      cleaning.add(projectId);
      try {
        await api.cancelProject({ projectId });
        const retained = new Set(store.all('builds', projectId).map((build) => build.path));
        if (removeWorkspace && !await ownsProjectWorkspace(project)) throw new Error('项目工作目录定位无效，未删除任何文件');
        const containsOutput = [...retained].some(output => {
          const relative = path.relative(project.workspaceDir, output);
          return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        });
        // Close the project database before filesystem cleanup; removing an index entry alone keeps its data.
        store.removeProject(projectId);
        if (removeWorkspace && !containsOutput) {
          const result = await removeArtifact(project.workspaceDir, path.dirname(project.workspaceDir), { protectSaves: true });
          if (!result.removed) retained.add(project.workspaceDir);
        } else retained.add(project.workspaceDir);
        projectSnapshots.delete(projectId); textSnapshots.delete(projectId);
        storyCache.delete(projectId); roundCache.delete(projectId); roundChecks.delete(projectId); lockedNameScans.delete(projectId);
        reviewWrites.delete(projectId);
        refusals.delete(projectId); emit();
        return { deleted: true, retainedPaths: [...retained] };
      } finally { cleaning.delete(projectId); }
    },
    async saveText({ projectId, unitId, translation, notes, expectedRevision, action = 'save', checkWolfEncoding = false }) {
      if (!['save', 'confirm'].includes(action)) throw new Error('未知的文字保存动作');
      if (notes !== undefined && typeof notes !== 'string') throw new Error('备注须为文字');
      const readSave = () => {
        const project = availableProject(projectId), unit = store.unit(projectId, unitId);
        if (!unit) throw new Error('请刷新文字工作台后重新选择条目');
        const targetLanguage = project.runConfig?.targetLanguage ?? project.targetLanguage;
        const validation = { submitted: true, allowUnchanged: true, targetLanguage: targetLanguage ?? settings.targetLanguage };
        const replacement = validateTextTranslation(unit, translation, validation);
        const peers = unit.context?.syncGroup && store.unitsInSyncGroup(projectId, unit.context.syncGroup);
        const linked = peers?.length ? peers : [unit];
        for (const other of linked) validateTextTranslation(other, replacement, validation);
        return { project, unit, linked, targetLanguage, replacement };
      };
      const wolfBasis = ({ project, linked, targetLanguage, replacement }) => sha256([project.workbenchDir, project.sourceFingerprint,
        targetLanguage, replacement, linked.map(other => [other.id, other.legacyId, other.revision, other.sourceHash])]);
      let checkedBasis, checkedIds;
      if (checkWolfEncoding) {
        const checked = readSave(), { project, unit, linked, replacement } = checked;
        if (!project.wolfNative || unit.revision !== expectedRevision) throw wolfFailure('REVISION_CONFLICT', '请重新载入当前 WOLF 文字后核对替词。');
        checkedBasis = wolfBasis(checked); checkedIds = linked.map(other => other.id);
        const directory = path.join(project.workspaceDir, 'builds', randomUUID());
        try {
          await workerCall('build', { projectId, workspaceDir: project.workbenchDir, gameDir: project.gameDir, outputDir: path.join(directory, 'data'),
            translations: linked.map(other => ({ id: other.legacyId, translation: replacement })), fontPath: settings.fontPath || undefined });
        } catch (error) {
          if (error.code === 'WOLF_TEXT_ENCODING') {
            const bound = await bindWolfRejections(error, project.workbenchDir, linked);
            const detail = bound[0].row.characters.slice(0, 8).map(c => `第 ${c.offset + 1} 字「${c.character}」${c.codePoint}`).join('、');
            error.code = 'WOLF_REPLACEMENT_REJECTED';
            error.message = `替词仍无法按原资源编码保存：${detail}。原定稿已保留。`;
          }
          throw error;
        } finally { await discardArtifact(projectId, directory, path.dirname(directory)); }
      }
      const next = store.transaction(projectId, () => {
        const current = readSave(), { project, unit, linked, targetLanguage, replacement } = current;
        if (checkedBasis && unit.revision !== expectedRevision) throw wolfFailure('REVISION_CONFLICT', '请重新载入当前 WOLF 文字后核对替词。');
        if (checkedBasis && checkedBasis !== wolfBasis(current)) throw wolfFailure('WOLF_EXPORT_STALE', '核对替词期间原生工作台已更新，请重新载入。');
        const previous = project.nameGlossary, before = previous && textSnapshots.get(projectId);
        const tracker = before && before.version === store.unitVersion(projectId) && before.terminology?.glossary === previous
          && previous.targetLanguage === targetLanguage ? before.terminology : undefined;
        const rescan = previous && (action === 'confirm' || linked.some(other => other.translation !== replacement));
        const updates = [];
        let selected;
        for (const other of linked) {
          const confirmed = action === 'confirm' && other.id === unit.id;
          const textChanged = replacement !== other.translation;
          const ownEdit = other.id === unit.id && (confirmed || textChanged || notes !== undefined && notes !== other.notes);
          const membership = ownEdit && (other.buttonEquivalence ?? (other.nativeButtonProof
            ? provenButtonEquivalence(other, buttonOptions(project)) ?? {} : undefined));
          const updated = commitUnit(projectId, other, { translation: replacement, notes: other.id === unit.id ? notes ?? unit.notes : other.notes,
            ...(membership ? { buttonEquivalence: { ...membership, detached: true } } : {}),
            ...(other.id === unit.id && notes !== undefined && notes !== unit.notes ? { notesOrigin: 'human' } : {}),
            status: confirmed ? 'proofread' : textChanged ? 'translated' : other.status,
            review: confirmed ? undefined : textChanged && other.review?.status !== 'needs_evidence' ? undefined : other.review,
            ...(confirmed ? { confirmation: { source: 'human', confirmedAt: now() } } : textChanged ? { confirmation: undefined } : {}) }, other.id === unit.id ? expectedRevision : other.revision, { semanticIntent: confirmed });
          if (textChanged || confirmed) updates.push(updated);
          if (other.id === unit.id) selected = updated;
        }
        if (rescan) {
          const snapshot = textSnapshot(projectId);
          snapshot.terminology = tracker?.update(updates) ? tracker : trackTerminology(snapshot.units, previous, targetLanguage);
          const nameGlossary = snapshot.terminology.glossary;
          updateProject(projectId, nameGlossary === previous ? {} : { nameGlossary });
        } else if (tracker) textSnapshot(projectId).terminology = tracker;
        return selected;
      });
      if (action === 'confirm') resolveIssues(projectId, ['review-evidence', 'text-question'], [unitId]);
      if (checkedIds) resolveIssues(projectId, ['wolf-encoding'], checkedIds);
      emit(); wake(); return next;
    },
    async setWolfExportDecision({ projectId, unitId, expectedRevision, useSource }) {
      const project = availableProject(projectId), unit = store.unit(projectId, unitId);
      if (!project.wolfNative || !unit || typeof useSource !== 'boolean') throw new Error('请选择 WOLF 工作台中的文字条目');
      if (expectedRevision !== unit.revision) throw wolfFailure('REVISION_CONFLICT', '文字已更新，请重新载入后确认。');
      if (useSource === Boolean(activeWolfDecision(unit, project))) return unit;
      const issues = store.all('issues', projectId).filter(issue => issue.category === 'wolf-encoding' && issue.unitId === unitId
        && issue.revision === unit.revision && issue.sourceHash === unit.sourceHash && issue.sourceFingerprint === project.sourceFingerprint);
      if (useSource && (!issues.length || issues.every(issue => issue.resolvedAt))) throw new Error('当前修订没有已定位的编码问题，请先重新生成成品。');
      const next = { ...unit };
      if (useSource) {
        const { file, targets, resourceSha256, pairSha256, codecSha256 } = issues[0].wolfEncoding;
        next.wolfExportDecision = { action: 'use-source', revision: unit.revision, sourceHash: unit.sourceHash,
          sourceFingerprint: project.sourceFingerprint, decidedAt: now(), file, targets, resourceSha256, ...(pairSha256 ? { pairSha256 } : {}), codecSha256 };
      } else delete next.wolfExportDecision;
      store.transaction(projectId, () => {
        store.putUnit(projectId, next);
        for (const issue of issues) store.put('issues', { ...issue, resolvedAt: useSource ? next.wolfExportDecision.decidedAt : undefined,
          wolfDecisionHistory: [...(issue.wolfDecisionHistory ?? []), { action: useSource ? 'use-source' : 'revoke',
            revision: unit.revision, sourceHash: unit.sourceHash, decidedAt: now() }] }, projectId);
      });
      emit(); return next;
    },
    async exportPackage({ projectId, filePath, profile = 'json', taskStage }) {
      const project = availableProject(projectId);
      const stage = taskStage ?? (['proofreading', 'review-issues'].includes(project.runConfig?.mode) ? 'proofreading' : 'translation');
      if (!['translation', 'proofreading'].includes(stage)) throw new Error('文字工作包需要明确的初翻或校对阶段');
      const units = store.units(projectId);
      const inScope = createRunScope(project.runConfig?.scopeUnitIds);
      const reviewEligible = unit => ['translated', 'proofread'].includes(unit.status) || unit.status === 'skipped' && unit.skipRole === 'proofreading';
      const targets = units.filter(unit => inScope(unit) && (stage !== 'proofreading' || reviewEligible(unit)));
      if (stage === 'proofreading') {
        if (!targets.length) throw new Error('当前项目尚无可导出校对的译文，请先完成初翻或导入初翻成果');
        const groups = new Set(targets.map(unit => unit.context?.syncGroup).filter(Boolean));
        if (units.some(unit => groups.has(unit.context?.syncGroup) && !reviewEligible(unit))) throw new Error('关联显示组仍有未完成初翻的文字，请先完成整组初翻再导出校对包');
      }
      const directory = path.join(project.workspaceDir, 'exchange', randomUUID());
      const additionalFiles = {};
      for (const file of project.exchangeFiles ?? []) {
        const content = await readFile(file.path);
        if (sha256(content) !== file.sha256) throw new Error(`保留的扩展材料已改变：${file.name}`);
        additionalFiles[file.name] = content;
      }
      const glossary = scanTerminology(units, project.nameGlossary, project.targetLanguage ?? settings.targetLanguage);
      try {
        await writePackage(directory, { project, units, profile, targetUnitIds: targets.map(unit => unit.id), stage,
          glossary: glossary.entries.map(({ id, source, translation, category, aliases, status, unitIds, notes }) => ({ id, source, translation, category, aliases, status, unitIds, notes })), issues: store.all('issues', projectId), extensions: project.exchangeExtensions ?? {}, additionalFiles });
        await workerCall('zip', { projectId, sourceDir: directory, filePath });
      } finally { await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'exchange')); }
      return { path: filePath };
    },
    async importPackage({ projectId, filePath }) {
      const project = availableProject(projectId);
      const directory = path.join(project.workspaceDir, 'exchange', `import-${randomUUID()}`);
      let retainedMaterials = false;
      try {
      await workerCall('unzip', { projectId, filePath, outputDir: directory });
      const { manifest, prepared, root, supplementalFiles, taskStage } = await readPackage(directory, { project, units: store.units(projectId) });
      for (const row of prepared) {
        const known = store.revision(projectId, row.unit.id, row.baseline.revision);
        if (!known || known.translation !== row.baseline.translation || known.notes !== row.baseline.notes || known.sourceHash !== row.unit.sourceHash) throw new Error(`导出基础版本校验失败，请重新导出工作包：${row.unit.id}`);
        if (row.returned !== row.baseline.translation) assertFormatSlotsPreserved(row.unit, row.returned);
      }
      const patches = [], conflicts = [];
      const intentKey = row => sha256([manifest.packageId, row.unit.id, row.baseline.revision, taskStage, row.intent, row.returned, row.notes]);
      const appliedIntents = new Set(store.all('imports', projectId).flatMap(record => record.intentReceipts ?? []).map(receipt => receipt.hash));
      const replayed = new Set();
      let unchanged = 0;
      for (const row of prepared) {
        if (appliedIntents.has(intentKey(row))) { replayed.add(row.unit.id); unchanged++; continue; }
        const translation = threeWay(row.baseline.translation, row.unit.translation, row.returned);
        const notes = threeWay(row.baseline.notes, row.unit.notes, row.notes);
        if (translation.conflict || notes.conflict) conflicts.push({ id: row.unit.id, baseline: row.baseline.translation, current: row.unit.translation, returned: row.returned, ...(notes.conflict ? { field: 'notes', baselineNotes: row.baseline.notes, currentNotes: row.unit.notes, returnedNotes: row.notes } : {}) });
        else {
          const state = {};
          if (row.intent === 'pending') {
            const reviewId = `external-question-${manifest.packageId}-${row.unit.id}`;
            state.review = { reviewId, reviewedAt: row.unit.review?.reviewId === reviewId ? row.unit.review.reviewedAt : now(),
              status: 'needs_evidence', issues: [{ unitId: row.unit.id, kind: 'needs_evidence',
                message: notes.value || '回包将此文字标记为待确认，已保留当前文字。', resolved: false }] };
          } else if (row.intent !== 'keep' && taskStage === 'proofreading'
              && translation.value === row.returned && notes.value === row.notes) {
            state.status = 'proofread'; state.review = undefined;
            state.confirmation = { source: 'external', packageId: manifest.packageId, stage: taskStage };
          } else if (translation.changed) {
            state.status = 'translated'; state.confirmation = undefined;
            state.review = row.unit.review?.status === 'needs_evidence' ? row.unit.review : undefined;
          }
          const stateChanged = Object.entries(state).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(row.unit[key]));
          if (translation.changed || notes.changed || stateChanged) patches.push({ row, translation: translation.value, notes: notes.value, state, stateChanged });
          else unchanged++;
        }
      }
      // A task package is one atomic handoff. A conflicting candidate never partially replaces a scene.
      if (conflicts.length) {
        for (const conflict of conflicts) addIssue(projectId, 'merge-conflict', `回包与工程当前文字同时改动：${conflict.id}`, conflict.id);
        return { accepted: 0, unchanged, conflicts };
      }
      const mergedTranslations = new Map(patches.map(patch => [patch.row.unit.id, patch.translation]));
      const synchronized = new Map();
      for (const unit of store.units(projectId)) if (unit.context?.syncGroup) {
        const group = unit.context.syncGroup;
        const translation = mergedTranslations.get(unit.id) ?? unit.translation;
        if (synchronized.has(group) && synchronized.get(group) !== translation) throw new Error(`关联显示字段须使用相同译文：${group}`);
        synchronized.set(group, translation);
      }
      store.transaction(projectId, () => {
        for (const patch of patches) commitUnit(projectId, patch.row.unit,
          { translation: patch.translation, notes: patch.notes,
            ...(patch.notes !== patch.row.unit.notes ? { notesOrigin: 'external' } : {}), ...patch.state }, patch.row.unit.revision, { semanticIntent: patch.stateChanged });
        for (const row of prepared) if (row.intent === 'pending' && !replayed.has(row.unit.id)) addIssue(projectId, 'text-question', row.notes || '回包将此文字标记为待确认，已保留当前文字。', row.unit.id);
        if (replayed.size !== prepared.length) store.put('imports', { id: randomUUID(), packageId: manifest.packageId, accepted: patches.length, importedAt: now(),
          intentReceipts: prepared.filter(row => !replayed.has(row.unit.id)).map(row => ({ unitId: row.unit.id, hash: intentKey(row) })) }, projectId);
        const current = requiredProject(projectId);
        const textChanged = current.nameGlossary && patches.some((patch) => patch.row.unit.translation !== patch.translation);
        store.put('projects', { ...current, ...(textChanged ? { nameGlossary: scanTerminology(store.units(projectId), current.nameGlossary, current.runConfig?.targetLanguage ?? current.targetLanguage) } : {}), exchangeExtensions: manifest.extensions ?? {}, exchangeFiles: supplementalFiles.map((name) => ({ name, path: path.join(root, name), sha256: manifest.files[name].sha256 })), updatedAt: now() });
      });
      retainedMaterials = supplementalFiles.length > 0;
      resolveIssues(projectId, ['merge-conflict']);
      resolveIssues(projectId, ['review-evidence', 'text-question'], patches.filter((patch) => patch.row.intent !== 'pending' && patch.state.confirmation?.stage === 'proofreading').map((patch) => patch.row.unit.id));
      emit(); wake(); return { accepted: patches.length, unchanged, conflicts: [] };
      } finally { if (!retainedMaterials) await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'exchange')); }
    },
    async buildProject({ projectId, outputDir, outputParent, rgssArchiveMode, signal }) {
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后生成成品');
      availableProject(projectId);
      const currentProduction = requiredProject(projectId);
      if (rgssArchiveMode !== undefined && (!['original', 'loose'].includes(rgssArchiveMode) || currentProduction.engine !== 'VX Ace'
          || rgssArchiveMode === 'original' && currentProduction.rgssArchiveVersion !== 3)) {
        throw new Error('此交付方式需要已登记原包及成员来源的 VX Ace 工程，请重新导入或使用松散交付');
      }
      const delivery = currentProduction.rgssArchiveVersion === 3
        ? rgssArchiveMode ?? (currentProduction.assistEnabled === false ? 'original' : 'loose') : undefined;
      if (delivery === 'original' && currentProduction.assistEnabled !== false) throw Object.assign(
        new Error('游玩辅助的恢复凭证需要松散脚本。请关闭实时辅助后生成原格式包，或选择松散交付。'), { code: 'RGSS_ARCHIVE_ASSIST_CONFLICT' });
      if (currentProduction.engine === lcfFamily && preparing.has(projectId)) throw new Error('LCF 工作台正在提取，请在核对完成后生成成品');
      if (currentProduction.status === 'running' && currentProduction.adaptationRequest && !currentProduction.adaptationDeferred) {
        throw Object.assign(new Error('技术资源仍在接入。已就绪文字可继续翻译；暂停技术制作后可生成当前部分成品。'), { code: 'ADAPTATION_BUILD_BUSY' });
      }
      if (building.has(projectId)) {
        const pending = await building.get(projectId);
        const sameRequest = !delivery || pending.rgssArchiveMode === delivery && (!outputDir || path.resolve(outputDir) === pending.path)
          && (!outputParent || path.resolve(outputParent) === path.dirname(pending.path));
        if (!currentProduction.wolfNative && sameRequest && (await verifyOutput(pending.path, pending.outputManifest)).valid) {
          if (delivery) await workerCall('verifyRgssSource', { projectId, gameDir: currentProduction.gameDir, workspaceDir: currentProduction.workbenchDir }, signal);
          return pending;
        }
        return api.buildProject({ projectId, outputDir, outputParent, rgssArchiveMode, signal });
      }
      const controller = new AbortController();
      buildControllers.set(projectId, controller);
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const run = (async () => {
        const project = await readProjectLcfMode(requiredProject(projectId));
        if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
        if (!project.workbenchDir || project.prepared === false) throw new Error('请继续准备项目，完成文本提取与原样回写检查后生成成品');
        if (project.roundtripError) throw new Error(`原样回写检查待通过：${project.roundtripError}`);
        const units = store.units(projectId);
        const generation = project.publication?.generation ?? 0;
        const digestInputs = rows => sha256(rows.map(unit => [unit.id, unit.revision, unit.sourceHash, unit.translation,
          ...(project.wolfNative ? [unit.wolfExportDecision ?? null] : [])]));
        const unitsDigest = digestInputs(units);
        const wolfDecisions = new Map();
        if (project.wolfNative) for (const unit of units) {
          const decision = activeWolfDecision(unit, project);
          if (decision) wolfDecisions.set(unit.id, { ...decision, legacyId: unit.legacyId, unitId: unit.id });
        }
        const publishBuild = async (proofs, action) => {
          const adapter = await getLab();
          try {
            if (!adapter.withBuildPublication) return action(proofs);
            return (await adapter.withBuildPublication({ builds: proofs, projectId, signal,
              commit: sealed => store.transaction(projectId, () => { signal.throwIfAborted(); return action(sealed); }) })).result;
          } catch (error) {
            if (/^(?:FORMAT_.*(?:REQUIRED|REVOKED|STALE)|DISPLAY_(?:FACT|SOURCE)_STALE|ADAPTER_ACCEPTED_STALE)$/.test(error.code ?? '')) {
              error.hostFailure = true;
              updateProject(projectId, { status: 'paused', stage: '已验证材料需要重新核对', lastError: errorMessage(error) });
              addIssue(projectId, 'build-validation', errorMessage(error), undefined, 'warning', { code: error.code });
            }
            throw error;
          }
        };
        const currentInputs = () => {
          const current = requiredProject(projectId);
          return (current.publication?.generation ?? 0) === generation && current.workbenchDir === project.workbenchDir
            && digestInputs(store.units(projectId)) === unitsDigest && current.sourceFingerprint === project.sourceFingerprint;
        };
        units.forEach((u) => validateTextTranslation(u, u.translation));
        const glossary = project.nameGlossary ?? scanTerminology(units, undefined, project.targetLanguage ?? settings.targetLanguage);
        const termConflicts = units.filter((unit) => glossaryConflicts(unit, unit.translation, glossary).length);
        const unconfirmed = glossary.entries.filter((entry) => entry.needsReview).length;
        const skipped = units.filter((unit) => unit.status === 'skipped').length;
        const reviewPending = units.filter(unit => unit.review?.status === 'needs_evidence'
          || unit.status === 'skipped' && unit.skipRole === 'proofreading').length;
        const coveragePending = project.coverage?.needsAdaptation || project.coverage?.stale || project.coverage?.summary?.archiveInspectionIncomplete > 0;
        const coverageCheck = { name: '资源文字覆盖', status: coveragePending ? 'pending' : 'passed',
          detail: coveragePending ? `${describeRemainingCoverage(project.coverage)}。尚未处理的内容保留原文，可继续补漏` : '已记录资源覆盖与文字定位' };
        const textStage = termConflicts.length || unconfirmed ? `成品已生成 · ${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` : skipped ? `成品已生成 · ${skipped} 条待重试，保留已有文字` : '成品已生成';
        const completedStage = coveragePending ? `${textStage} · 剩余资源保留原文` : textStage;
        const fontHash = settings.fontPath ? sha256(await readFile(settings.fontPath)) : null;
        const adapterBindings = [];
        for (const name of ['pinhao-composite-adapter.json', 'pinhao-adapter-binding.json']) {
          try { adapterBindings.push([name, sha256(await readFile(path.join(project.workbenchDir, name)))]); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        const inputHash = sha256({ recipe: ['MV', 'MZ'].includes(project.engine) ? 7 : 6, nativeRevision, adapterBindings, generation,
          ...(project.wolfNative ? { wolfExportDecisions: [...wolfDecisions.values()] } : {}),
          ...(delivery ? { rgssArchiveMode: delivery, rgssAssemblyVersion: 1 } : {}),
          ...(project.engine === lcfFamily ? lcfFields(project) : {}),
          compositeManifestRef: project.publication?.compositeManifestRef, workbenchDir: project.workbenchDir,
          source: project.sourceFingerprint, units: units.map((u) => [u.legacyId, u.translation]), fontHash, assistEnabled: project.assistEnabled !== false, processImages: project.runConfig?.processImages ?? settings.processImages });
        const latest = store.all('builds', projectId).at(-1);
        const requestedParent = outputParent ? await realpath(outputParent) : undefined;
        const runnable = latest?.launchPath && await stat(latest.launchPath).then((info) => info.isFile(), () => false);
        const sameLocation = !requestedParent || latest && path.dirname(path.resolve(latest.path)) === requestedParent;
        const outputProof = !project.wolfNative && !outputDir && sameLocation && latest?.inputHash === inputHash && runnable ? await verifyOutput(latest.path, latest.outputManifest) : undefined;
        if (outputProof && !outputProof.valid) {
          store.put('builds', { ...latest, outputModified: true, runtimeVerified: false,
            checks: [...latest.checks.filter(check => check.name !== '成品内容核验'), { name: '成品内容核验', status: 'pending', detail: outputProof.reason }] }, projectId);
          addIssue(projectId, 'output-modified', outputProof.reason);
        }
        if (outputProof?.valid) {
          if (delivery) await workerCall('verifyRgssSource', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir }, signal);
          const reused = { ...latest, checks: [coverageCheck, ...latest.checks.filter(check => check.name !== coverageCheck.name).map((check) => check.name === '专名与术语一致性' ? { ...check, status: termConflicts.length || unconfirmed ? 'pending' : 'passed', detail: `统一 ${glossary.entries.length - unconfirmed} 项；${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` }
            : check.name === '校对证据' ? { ...check, status: reviewPending ? 'pending' : 'passed', detail: reviewPending ? `${reviewPending} 条文字校对未完成，保留已有文字；可在文字工作台重试或查看待补证据` : '当前审阅问题已分别记录' } : check)] };
          return publishBuild(latest.validationProofs ?? [], proofs => {
            reused.validationProofs = proofs;
            store.put('builds', reused, projectId);
            if (delivery) resolveIssues(projectId, ['rgss-archive']);
            if (currentInputs()) updateProject(projectId, { status: 'completed', stage: completedStage, lastError: undefined });
            return { ...reused, completion: completionFor(projectId, { units, glossary, builds: [reused] }) };
          });
        }
        const id = randomUUID();
        const buildDir = path.join(project.workspaceDir, 'builds', id, 'data');
        const output = outputDir ? path.resolve(outputDir) : await createProductDirectory(project, requestedParent);
        const outputOwner = outputDir ? undefined : path.dirname(output);
        const relative = path.relative(project.gameDir, output);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('成品目录需要位于原版目录之外');
        updateProject(projectId, { stage: '校验与构建' });
        let completed = false, outputCollision = false, phase = 'build', buildResult, staging, publishedDirectory = false;
        try {
        const translations = units.filter((u) => !u.legacyId.startsWith('script:') && !u.legacyId.startsWith('image:')).map((u) => ({
          id: u.legacyId, legacyId: u.legacyId, translation: wolfDecisions.has(u.id) ? u.source : u.translation, notes: u.notes,
          ...(wolfDecisions.has(u.id) ? { wolfExportDecision: wolfDecisions.get(u.id) } : {}) }));
        const data = await workerCall('build', { projectId, workspaceDir: project.workbenchDir, outputDir: buildDir, translations,
          ...(project.wolfNative ? { gameDir: project.gameDir } : {}), fontPath: settings.fontPath || undefined }, signal);
        buildResult = data;
        const packImages = ['KiriKiri/KAG', 'Godot', 'SMILE GAME BUILDER', 'RPG Developer Bakin', 'Pixel Game Maker MV'].includes(project.engine);
        let imageOverlay = {};
        if (packImages && project.imageBinding && (project.runConfig?.processImages ?? settings.processImages)) {
          try {
            const imageAdapter = await loadImages();
            if (imageAdapter) {
              const directory = path.join(buildDir, 'pinhao-image-overlay');
              const redraw = await imageAdapter.stageImageText({ sourceDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'), outputDir: directory, binding: project.imageBinding, translations: units.filter(unit => unit.legacyId.startsWith('image:')).map(unit => ({ id: unit.legacyId, translation: unit.translation })), fontPath: settings.fontPath,
                materialize: project.workbenchDir ? files => nativeTools.materializeSource({ gameDir: project.gameDir, workspaceDir: project.workbenchDir, files, signal }) : undefined });
              imageOverlay = { assetOverlayDir: directory, assetOverlayFiles: redraw.files };
              for (const issue of redraw.issues ?? []) addIssue(projectId, 'image-redraw', `${issue.file ? `${issue.file}：` : ''}${issue.message}`, units.find(unit => unit.legacyId === issue.unitId)?.id);
            }
          } catch (error) { addIssue(projectId, 'image-redraw', `图片重绘保留原图：${errorMessage(error)}`); }
        }
        phase = 'assemble';
        if (delivery === 'original') {
          staging = await independentRoot(project.gameDir, path.join(path.dirname(output), `.pinhao-rgss-${id}`));
        }
        if (project.wolfNative) staging = await independentRoot(project.gameDir, path.join(path.dirname(output), `.pinhao-wolf-${id}`));
        const assemblyDir = staging ? path.join(staging, 'game') : output;
        const assembly = await workerCall('assemble', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir, buildDir: data.buildDir ?? buildDir, adapterBuilds: data.adapterBuilds, deferSupplementalText: true,
          ...(project.engine === 'VX Ace' ? { rgssArchiveMode: delivery ?? 'loose', deferRgssFinalize: true } : {}),
          outputDir: assemblyDir, fontPath: settings.fontPath || undefined, assistEnabled: project.assistEnabled !== false, ...imageOverlay }, signal);
        if (signal?.aborted) throw new Error('构建已暂停');
        let resultPath = assembly.outputDir ?? assemblyDir;
        if (project.wolfNative && path.resolve(resultPath) !== assemblyDir) throw wolfFailure('WOLF_DELIVERY_INVALID', '原生组装返回了其他成品路径');
        if (delivery === 'original' && (!assembly.rgssFinalizePending || path.resolve(resultPath) !== assemblyDir)) throw new Error('缺少 RGSS3A 暂存包的组装记录');
        phase = 'supplemental-text';
        const scriptAdapter = await loadScripts();
        if (scriptAdapter && project.scriptBinding) await scriptAdapter.applyDisplayText({ outputDir: resultPath, binding: project.scriptBinding, translations: units.filter((u) => u.legacyId.startsWith('script:')).map((u) => ({ id: u.legacyId, translation: u.translation })) });
        await applySupplementalText({ adapterBuilds: data.adapterBuilds, gameDir: project.gameDir, buildDir: data.buildDir ?? buildDir, outputDir: resultPath,
          rgssStaging: assembly.rgssStaging, workspaceDir: project.workbenchDir, signal, lab: await getLab() });
        if (!packImages && project.imageBinding && (project.runConfig?.processImages ?? settings.processImages)) {
          try {
            const imageAdapter = await loadImages();
            if (imageAdapter) {
              const redraw = await imageAdapter.applyImageText({ outputDir: path.resolve(resultPath, project.resourceRoot ?? '.'), binding: project.imageBinding, translations: units.filter((u) => u.legacyId.startsWith('image:')).map((u) => ({ id: u.legacyId, translation: u.translation })), fontPath: settings.fontPath });
              const conflict = assembly.rgssFinalizePending && redraw.issues?.find(issue => issue.code === 'IMAGE_BASELINE_CHANGED');
              if (conflict) throw Object.assign(new Error(`图片与其他改动写入同一成员：${conflict.file}。请协调后重试或选择松散交付。`), { code: 'RGSS_ARCHIVE_IMAGE_CONFLICT' });
              for (const issue of redraw.issues ?? []) addIssue(projectId, 'image-redraw', `${issue.file ? `${issue.file}：` : ''}${issue.message}`, units.find((unit) => unit.legacyId === issue.unitId)?.id);
            }
          } catch (error) {
            if (error.code === 'RGSS_ARCHIVE_IMAGE_CONFLICT') throw error;
            addIssue(projectId, 'image-redraw', `图片重绘保留原图：${errorMessage(error)}`);
          }
        }
        let archiveReceipt;
        if (assembly.rgssFinalizePending) {
          phase = 'rgss-repack';
          const finalized = await workerCall('finalizeRgssArchive', { projectId, workspaceDir: project.workbenchDir, gameDir: project.gameDir, outputDir: resultPath }, signal);
          archiveReceipt = finalized.rgssArchive;
          if (!archiveReceipt?.memberReadback || archiveReceipt.archiveVersion !== 3 || archiveReceipt.originalSha256 !== assembly.rgssStaging?.sha256
              || archiveReceipt.file !== assembly.rgssStaging?.file) throw new Error('RGSS3A 成品缺少与原档匹配的回读记录');
        }
        let nameIdentity;
        if (['MV', 'MZ'].includes(project.engine)) {
          phase = 'name-identity';
          const { finalizeRpgMakerNameIdentity } = await import('../technical/rpgmaker-name-build.mjs');
          nameIdentity = await finalizeRpgMakerNameIdentity({ outputDir: resultPath, engine: project.engine, resourceRoot: project.resourceRoot, signal });
        }
        let launchPath = assembly.launchPath ?? assembly.report?.launchPath;
        const checks = [
          { name: '结构与保护标记', status: 'passed' },
          ...(archiveReceipt ? [{ name: 'RGSS3A 原格式回读', status: 'passed', detail: `已回读全部成员，替换 ${archiveReceipt.changedMembers.length} 个成员` }] : []),
          coverageCheck,
          { name: assembly.sourceOnly ? '源码工程副本' : '独立副本组装', status: 'passed', detail: '原版资源与当前文字已写入新副本' },
          { name: '专名与术语一致性', status: termConflicts.length || unconfirmed ? 'pending' : 'passed', detail: `统一 ${glossary.entries.length - unconfirmed} 项；${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` },
          { name: '校对证据', status: reviewPending ? 'pending' : 'passed', detail: reviewPending ? `${reviewPending} 条文字校对未完成，保留已有文字；可在文字工作台重试或查看待补证据` : '当前审阅问题已分别记录' },
          ...(nameIdentity ? [{ name: '名称逻辑兼容检查', status: nameIdentity.status === 'checked' ? 'passed' : 'pending',
            detail: `静态检查修正 ${nameIdentity.changed} 处已确认的名称引用，${nameIdentity.warningCount} 处需核对；详情见 ${nameIdentity.reportFile}` }] : []),
          { name: '实机游玩验收', status: 'pending', detail: '请启动成品检查对话、分支、存档与布局' },
        ];
        if (assembly.report?.checks) checks.push(...assembly.report.checks);
        if (assembly.checks) checks.push(...assembly.checks);
        for (const check of assembly.pendingChecks ?? []) checks.push({ name: check.kind, status: 'pending', detail: check.message });
        for (const warning of assembly.warnings ?? []) checks.push({ name: '引擎适配提醒', status: 'warning', detail: warning });
        if (settings.fontPath) {
          try {
            const coverage = await workerCall('fontCoverage', { projectId, fontPath: settings.fontPath, texts: units.map(unit => unit.translation) }, signal);
            checks.push({ name: '所选字体字形覆盖', status: coverage.status === 'passed' ? 'passed' : 'pending',
              detail: coverage.missing?.length ? `${coverage.missing.length} 个字符待核对，请试运行查看字体回退显示` : '已检查当前译文字形；实际界面随试运行核对' });
          } catch (error) { if (signal?.aborted) throw error; checks.push({ name: '所选字体字形覆盖', status: 'pending', detail: '请试运行核对当前字体显示' }); }
        }
        phase = 'output-proof';
        const finalManifest = await outputManifest(resultPath);
        if (archiveReceipt && finalManifest.files.find(file => file.path === archiveReceipt.file)?.sha256 !== archiveReceipt.sha256) throw new Error('RGSS3A 成品与回读摘要不一致');
        checks.push({ name: '成品内容核验', status: 'passed', detail: `已核对 ${finalManifest.files.length} 个成品文件` });
        let runtime;
        if (runtimeVerifier) {
          phase = 'runtime';
          runtime = await runtimeVerifier({ phase: 'product', gameDir: resultPath, outputDir: resultPath, launchPath,
            outputHash: finalManifest.hash, project: { id: projectId, engine: project.engine }, signal });
          if (runtime && ['passed', 'failed', 'pending'].includes(runtime.status)) checks.push({ name: '运行观察', status: runtime.status, detail: runtime.detail ?? '运行观察已记录' });
          if (runtime?.blocking && runtime.status === 'failed') throw new Error(runtime.detail ?? '成品运行检查待修复');
        }
        if (staging) {
          if (project.wolfNative) {
            await workerCall('wolfVerifyDelivery', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir,
              buildDir: data.buildDir ?? buildDir, outputDir: resultPath, fontPath: settings.fontPath || undefined }, signal);
            if (!currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '生成期间文字或导出决定已更新，请重新生成。');
          } else await workerCall('verifyRgssSource', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir }, signal);
          if (runtimeVerifier && !(await verifyOutput(resultPath, finalManifest)).valid) throw Object.assign(
            new Error('运行检查期间暂存成品发生变化，请重新生成。'), { code: 'RGSS_ARCHIVE_STAGING' });
          try {
            await lstat(output);
            throw Object.assign(new Error('成品目录已存在'), { code: 'OUTPUT_EXISTS' });
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          await rename(resultPath, output);
          publishedDirectory = true;
          if (launchPath) launchPath = path.join(output, path.relative(resultPath, launchPath));
          resultPath = output;
        }
        const assistModes = assembly.assist?.supported ? ['live'] : assembly.assist?.modes?.filter(mode => mode === 'save') ?? [];
        const build = { id, path: resultPath, launchPath, ...(assembly.launchArgs ? { launchArgs: assembly.launchArgs } : {}),
          snapshotId: sha256([generation, project.workbenchDir, project.publication?.compositeManifestRef, unitsDigest, fontHash, ...(delivery ? [delivery] : [])]),
          integrationGeneration: generation, unitsDigest, snapshotComplete: true,
          ...(project.wolfNative ? { wolfExportDecisions: [...wolfDecisions.values()] } : {}),
          ...(delivery ? { rgssArchiveMode: delivery } : {}), ...(archiveReceipt ? { rgssArchive: archiveReceipt } : {}),
          ...(assembly.assist ? { assistance: assistanceProjection(project, { supported: assistModes.length > 0, modes: assistModes, detail: assembly.assist.detail, ...(assembly.assist.status ? { status: assembly.assist.status } : {}) }) } : {}),
          createdAt: now(), changed: units.filter((u) => !wolfDecisions.has(u.id) && u.translation !== u.source).length, checks, inputHash,
          ...(outputOwner && path.resolve(resultPath) === output ? { managedOwner: outputOwner } : {}),
          outputManifest: finalManifest, runtimeVerified: runtime?.kind === 'gameplay' && runtime.status === 'passed', ...(runtime ? { runtime } : {}), ...(nameIdentity ? { nameIdentity } : {}) };
        const buildProofs = [
          ...(data.buildReceiptId ? [{ workspaceDir: project.workbenchDir, buildDir: data.buildDir ?? buildDir, buildReceiptId: data.buildReceiptId,
            gameDir: project.gameDir, outputDir: path.resolve(resultPath, project.resourceRoot ?? '.'), finalGameDir: resultPath }] : []),
          ...(data.adapterBuilds ?? []).filter(item => item.buildReceiptId && !item.primaryContainer).map(item => ({ workspaceDir: item.workspaceDir, buildDir: item.buildDir,
            buildReceiptId: item.buildReceiptId, unitIds: item.unitIds, sourceRoot: item.sourceRoot, resourceRoot: item.resourceRoot,
            ...(assembly.rgssStaging && delivery === 'loose' ? { rgssDelivery: 'loose' } : {}),
            gameDir: project.gameDir, nativeWorkspaceDir: project.workbenchDir,
            outputDir: path.resolve(resultPath, item.resourceRoot ?? '.'), finalGameDir: item.sourceView ? path.resolve(resultPath, item.resourceRoot ?? '.') : resultPath })),
        ];
        await publishBuild(buildProofs, proofs => {
          if (project.wolfNative && !currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '导出决定或文字在生成期间已更新，请重新生成。');
          build.validationProofs = proofs;
          store.put('builds', build, projectId);
          if (currentInputs()) updateProject(projectId, { status: 'completed', stage: completedStage, lastError: undefined });
        });
        await pruneOldBuilds(projectId);
        for (const directory of project.buildRepair?.artifactDirs ?? (project.buildRepair?.artifactDir ? [project.buildRepair.artifactDir] : [])) await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'technical', 'build-repairs', 'artifacts'));
        resolveIssues(projectId, delivery ? ['build', 'rgss-archive'] : ['build']);
        if (project.wolfNative) resolveIssues(projectId, ['wolf-encoding', 'wolf-resource']);
        completed = true;
        return { ...build, completion: completionFor(projectId, { units, glossary, builds: [build] }) };
        } catch (error) {
          if (project.wolfNative && /^WOLF_/.test(error.code)) {
            if (error.code === 'WOLF_TEXT_ENCODING') {
              try {
                const bound = await bindWolfRejections(error, project.workbenchDir, units);
                if (!currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '编码检查期间文字已更新，请重新生成。');
                store.transaction(projectId, () => {
                  resolveIssues(projectId, ['wolf-encoding']);
                  for (const { row, unit } of bound) {
                    const key = 'wolf-' + sha256([projectId, project.sourceFingerprint, unit.id, unit.revision, row.file, row.pointer]);
                    store.put('issues', { ...store.one('issues', key), id: key, category: 'wolf-encoding', severity: 'error',
                      createdAt: now(), resolvedAt: undefined, unitId: unit.id, revision: unit.revision, sourceHash: unit.sourceHash,
                      sourceFingerprint: project.sourceFingerprint, code: error.code, message: row.reason, wolfEncoding: row }, projectId);
                  }
                });
              } catch (bindingError) { error = wolfFailure(bindingError.code === 'WOLF_EXPORT_STALE' ? bindingError.code : 'WOLF_ENCODING_EVIDENCE_INVALID', errorMessage(bindingError)); }
            }
            if (error.code !== 'WOLF_TEXT_ENCODING') addIssue(projectId, 'wolf-resource', errorMessage(error), undefined, 'error', { code: error.code });
            updateProject(projectId, { status: 'paused', stage: error.code === 'WOLF_TEXT_ENCODING' ? '请在文字工作台处理编码问题' : 'WOLF 原生资源需要核对', lastError: errorMessage(error) });
            throw error;
          }
          if (/^RGSS_ARCHIVE_/.test(error.code)) {
            addIssue(projectId, 'rgss-archive', errorMessage(error), undefined, 'warning', { code: error.code });
            throw error;
          }
          if (['OUTPUT_EXISTS', 'EEXIST'].includes(error.code)) {
            outputCollision = true;
            error.message = '成品位置已有其他文件，未覆盖或移动。请重新选择保存位置后再生成。';
            throw error;
          }
          if (storageFailure(error)) {
            updateProject(projectId, { status: 'paused', stage: '工作磁盘需要处理', lastError: storageFailureMessage });
            error.message = storageFailureMessage;
            throw error;
          }
          if (error.hostFailure) {
            const retained = await retainBuildArtifacts({ workspaceDir: project.workspaceDir, attemptId: id, buildDir,
              outputDir: output, outputOwner, retainOutput: Boolean(outputOwner) && (!staging || publishedDirectory) });
            addIssue(projectId, 'build-validation-artifacts', '待验证产物已保留在工作目录；不会为宿主验证缺口自动购买修复请求',
              undefined, 'warning', { code: error.code, artifactDir: retained.directory, artifacts: retained.artifacts });
            throw error;
          }
          if (!signal?.aborted) {
            const retained = await retainBuildArtifacts({ workspaceDir: project.workspaceDir, attemptId: id, buildDir,
              outputDir: output, outputOwner, retainOutput: Boolean(outputOwner) && (!staging || publishedDirectory) });
            const repairBundle = { schema: 'pinhao-build-repair-1', createdAt: now(), phase, error: errorMessage(error),
              sourceFingerprint: project.sourceFingerprint, nativeRevision, workbenchDir: project.workbenchDir,
              units: units.map(({ id, legacyId, source, translation, context, revision }) => ({ id, legacyId, source, translation, context, revision })),
              scriptBinding: project.scriptBinding, buildResult, artifacts: retained.artifacts };
            const directory = path.join(project.workspaceDir, 'technical', 'build-repairs');
            await mkdir(directory, { recursive: true });
            const bundlePath = path.join(directory, `${inputHash}.json`);
            await writeFile(bundlePath, JSON.stringify(repairBundle));
            const current = requiredProject(projectId), previous = current.buildRepair;
            const attempts = previous?.inputHash === inputHash ? previous.attempts + 1 : 1;
            updateProject(projectId, { buildRepair: { inputHash, attempts, path: bundlePath, artifactDir: retained.directory,
              artifactDirs: [...(previous?.artifactDirs ?? (previous?.artifactDir ? [previous.artifactDir] : [])), retained.directory], phase, error: repairBundle.error },
              adaptationRequest: { id: current.adaptationRequest?.kind === 'build-repair' ? current.adaptationRequest.id : randomUUID(),
                kind: 'build-repair', nativeRevision, failure: { code: 'NATIVE_BUILD_FAILED', message: repairBundle.error, repairBundle } },
              adaptationDeferred: false, adaptationProgress: { status: 'needs-review', retryable: attempts < 3, blocked: attempts >= 3,
                reason: attempts >= 3 ? '同一构建问题已保存，请调整技术模型后继续修复' : '构建诊断已保存，技术 Agent 将继续修复' } });
            error.repairQueued = attempts < 3 && project.status === 'running';
          }
          throw error;
        } finally {
          await discardArtifact(projectId, path.dirname(buildDir), path.join(project.workspaceDir, 'builds'));
          if (staging) await discardArtifact(projectId, staging, path.dirname(staging));
          if (!completed && !outputCollision && (publishedDirectory || outputOwner && !staging && !project.wolfNative)) await discardArtifact(projectId, output, outputOwner ?? path.dirname(output));
          if (outputOwner) await releaseProductDirectory(output, projectId);
        }
      })();
      building.set(projectId, run);
      try { return await run; }
      finally { building.delete(projectId); buildControllers.delete(projectId); }
    },
    // 按需清单：UI 点“查看完整清单”时才调用，构建路径的返回值里已经带了同一份报告。
    async completionReport({ projectId }) {
      const project = availableProject(projectId);
      const units = store.units(projectId);
      const glossary = project.nameGlossary?.entries
        ?? (units.length ? scanTerminology(units, undefined, project.targetLanguage ?? settings.targetLanguage).entries : []);
      const latest = store.latestBuild(projectId);
      const report = buildCompletionReport(units, { glossary, issues: store.all('issues', projectId), builds: latest ? [latest] : [] });
      const textUsage = store.textRequestUsage(projectId);
      const acceptedSourceCharacters = units.filter(unit => ['translated', 'proofread'].includes(unit.status))
        .reduce((count, unit) => count + [...unit.source].length, 0);
      textUsage.delivery = { acceptedSourceCharacters,
        knownCostPerThousandSourceCharacters: acceptedSourceCharacters && textUsage.total.knownCost != null
          ? textUsage.total.knownCost * 1000 / acceptedSourceCharacters : null };
      const value = number => number == null ? '未知' : String(number);
      const totals = textUsage.total;
      const usageText = `\n文字请求用量（工程持久账本）：\n`
        + `  请求 ${totals.requests}；实际 HTTP 尝试 ${totals.httpAttempts}；费用未知请求 ${totals.unknownCostRequests}\n`
        + `  用量未知发送 ${totals.unknownUsageAttempts}；费用未知发送 ${totals.unknownCostAttempts}；仅有发送意图 ${totals.uncertainDispatchAttempts}；待核请求 ${totals.unresolvedRequests}\n`
        + `  补查回合 ${totals.evidenceRounds}；查询 ${totals.evidenceQueries}；本地页 ${totals.localPages}；页命中 ${totals.pageHits}；付费补查续询 ${totals.paidEvidenceContinuations}；历史归属不明 ${totals.historicalUnassignedRequests}\n`
        + `  提供方报告已知费用（原计价口径）${value(totals.knownCost)}；每千已接纳源字符的已知部分 ${value(textUsage.delivery.knownCostPerThousandSourceCharacters)}\n`
        + `  输入 ${value(totals.promptTokens)}；输出 ${value(totals.completionTokens)}；推理 ${value(totals.reasoningTokens)}；缓存读取 ${value(totals.cacheReadTokens)}；缓存写入 ${value(totals.cacheWriteTokens)}\n`
        + `  已接纳源字符 ${acceptedSourceCharacters}（Unicode 码点）；候选/未提交校对不计入。未知费用不按免费处理。`
        + (textUsage.warnings.length ? `\n  ${textUsage.warnings.length} 份用量证据不完整，汇总不是完整账单。` : '');
      return { report, text: completionReportText(report) + usageText, textUsage };
    },
    async cleanupProject({ projectId }) {
      const project = requiredProject(projectId);
      if (cleaning.has(projectId) || building.has(projectId) || project.status === 'running' || project.status === 'preparing' || [...active.values()].some((job) => job.projectId === projectId)) throw new Error('请等待项目处理完成后清理');
      cleaning.add(projectId);
      let result;
      try {
        result = await pruneOldBuilds(projectId);
        const builds = store.all('builds', projectId);
        // These are rebuildable native overlays, not the frozen source or current text.
        for (const build of builds) {
          const cleaned = await discardArtifact(projectId, path.join(project.workspaceDir, 'builds', build.id), path.join(project.workspaceDir, 'builds'));
          result.freedBytes += cleaned.bytes;
        }
        emit();
        return result;
      } finally { cleaning.delete(projectId); }
    },
    async exportRelease({ projectId, filePath, buildId, target = 'windows' }) {
      const project = requiredProject(projectId);
      if (!['windows', 'joiplay'].includes(target)) throw new Error('请选择 Windows 分享包或 JoiPlay 手机包');
      const builds = store.all('builds', projectId);
      const build = buildId ? builds.find((b) => b.id === buildId) : builds.at(-1);
      if (!build) throw new Error('请先生成独立汉化版');
      const proof = await verifyOutput(build.path, build.outputManifest);
      if (!proof.valid) throw new Error('成品内容已有更新，请先重新生成成品，再导出分享包。现有副本和存档继续保留。');
      if (target === 'joiplay') {
        if (!['MV', 'MZ'].includes(project.engine)) throw new Error('JoiPlay 手机包当前接入 RPG Maker MV 和 MZ 成品');
        const result = await workerCall('mobileZip', { sourceDir: build.path, filePath, engine: project.engine, name: project.name, projectId });
        return { path: filePath, warnings: result.warnings ?? [] };
      }
      await workerCall('zip', { projectId, sourceDir: build.path, filePath, release: true, excludeSaves: true });
      return { path: filePath };
    },
    async recordRuntimeObservation({ projectId, buildId, kind, status, detail: observation }) {
      requiredProject(projectId);
      if (!['launch', 'process-exit'].includes(kind) || !['passed', 'failed', 'pending'].includes(status)) throw new Error('运行观察需要有效的进程状态');
      const build = store.all('builds', projectId).find(build => build.id === buildId);
      if (!build) return { recorded: false };
      const proof = await verifyOutput(build.path, build.outputManifest);
      if (!proof.valid) return { recorded: false, reason: proof.reason };
      const entry = { kind, status, detail: String(observation ?? '').slice(0, 500), outputHash: build.outputManifest.hash, observedAt: now() };
      const runtimeObservations = [...(build.runtimeObservations ?? []).filter(value => value.kind !== kind), entry];
      store.put('builds', { ...build, runtimeObservations,
        checks: [...build.checks.filter(check => check.name !== '游戏启动观察'), { name: '游戏启动观察', status, detail: entry.detail }] }, projectId);
      emit(); return { recorded: true };
    },
    async close() {
      if (closed) return;
      closing = true;
      textRecovery.clear();
      clearAdaptationWakes();
      catalogController.abort();
      await catalogReady;
      recollection.close();
      for (const project of projects()) if (project.status === 'running') updateProject(project.id, { status: 'paused', stage: '等待继续' });
      for (const job of active.values()) job.controller.abort();
      for (const job of preparing.values()) job.controller.abort();
      for (const controller of buildControllers.values()) controller.abort();
      if (lab) await (await lab)?.closeExecution?.();
      await worker.closeExecution?.();
      // Wait for transports to finish their cancellation handlers before closing SQLite.
      const deadline = Date.now() + 5000;
      while ((active.size || building.size || preparing.size || operations.size) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      await Promise.allSettled([...planning.values()]);
      closed = true;
      projectSnapshots.clear(); textSnapshots.clear(); storyCache.clear(); roundCache.clear(); roundChecks.clear(); lockedNameScans.clear();
      reviewWrites.clear();
      nativeTools.release();
      store.close();
    },
  };
  for (const method of ['buildProject', 'exportPackage', 'importPackage', 'exportRelease', 'scanRecollection', 'saveText']) {
    const execute = api[method];
    api[method] = async (input) => {
      if (cleaning.has(input.projectId)) throw new Error('项目正在清理，请稍后操作');
      const id = randomUUID();
      const promise = execute(input);
      operations.set(id, { projectId: input.projectId, promise });
      try { return await promise; }
      finally { operations.delete(id); }
    };
  }
  // The desktop can paint while capabilities load; actual production still uses the fresh native revision.
  if (deferCatalog) for (const method of ['createProject', 'beginProject', 'startProject', 'continueAvailableText', 'retryAdaptation', 'buildProject']) {
    const execute = api[method];
    api[method] = async input => {
      await catalogReady;
      if (closing || closed) throw new Error('工作台正在关闭');
      return execute(input);
    };
  }
  for (const project of projects()) {
    await backfillTextEvidence(project);
    if (!project.unavailable && (await readProjectLcfMode(project)).lcfWorkbenchError) continue;
    if (!project.unavailable) await reopenWolfResources(project);
    if (!project.unavailable) await logStorage.reconcile(project.id);
    if (!project.adaptationRequest || project.unavailable) continue;
    const directory = path.join(project.workspaceDir, 'technical', project.adaptationRequest.id, 'accepted-receipts');
    let records;
    try { records = await discoverAcceptedBatches(directory); }
    catch (error) {
      updateProject(project.id, { status: 'paused', stage: '技术成果记录需要处理', lastError: errorMessage(error) });
      addIssue(project.id, 'acceptance-recovery', errorMessage(error), undefined, 'error');
      continue;
    }
    if (!records.some(record => !['integrated', 'stale'].includes(store.one('acceptance_receipts', record.id)?.status))) continue;
    const task = store.tasks(project.id).find(task => task.kind === 'adaptation');
    if (task) await executeAdaptation({ ...task, reconciliationOnly: true }, new AbortController().signal);
  }
  return api;
}
