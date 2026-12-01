import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, readFile, writeFile, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { createStore } from './workspace-store.mjs';
import { createAdaptationBudget, recoverAdaptationBudget } from './adaptation-budget.mjs';
import { createAcceptanceLedger, persistAcceptedBatch, readAcceptedBatch, discoverAcceptedBatches, matchesAcceptedBatchOwner } from './accepted-batches.mjs';
import { createLogStorageBudget } from './log-storage-budget.mjs';
import { PROJECT_LAYOUT, createProjectWorkspace, ownsProjectWorkspace } from './project-layout.mjs';
import { taskPrompt, rebindTextPrompt, applyTextRepair, sdkProvider, receiveTextResponse, PROMPT_VERSION, configureRequestSlots, compactEvidenceHistory, normalizeFragmentTranslation, assertFormatSlotsPreserved, normalizeTextRequestBudget, normalizeVerifiedBilling, voiceCardCapacityError, runTextRequestBudget, normalizeTranslationStyle } from './provider.mjs';
import { createTextWire, selectVoiceCards } from './text-wire.mjs';
import { createPendingReferenceSelector } from './text-references.mjs';
import { sha256, validateTranslation } from '../exchange/index.mjs';
import { bindWolfRejections } from './wolf-export.mjs';
import { scanTerminology, terminologyUpdates, terminologyHints, terminologyReviewStamp, relevantGlossary, glossaryConflicts, incrementalTerminologyCandidates,
  lockedNameMismatches, lockedNameReviewStamp, samplingTerminologyRiskIds } from './glossary.mjs';
import { removeArtifact } from './artifacts.mjs';
import { createRecollectionManager } from './recollection.mjs';
import { createAdaptiveWorker, createAdaptationSource, prepareSupplement, readSupplementManifest } from './adaptive-worker.mjs';
import { planAdaptationJobs, runAdaptationPool, scopeAdaptationCoverage } from '../technical/adaptation-pool.mjs';
import { resourcePrefilterReason } from '../technical/resource-routing.mjs';
import { findCheckpointFile } from '../technical/adaptation/checkpoint-files.mjs';
import { createCoverageBatcher } from '../technical/coverage-batcher.mjs';
import { readJson as readAdapterRecord, checkedPath as checkedAdapterPath } from '../technical/adaptation/paths.mjs';
import { createDisplaySourceResolver } from '../technical/adaptation/source-origins.mjs';
import { selectSupplementalUnits, adaptationUnitLocationKey, supplementalUnitContext } from './adaptation-results.mjs';
import { createRecordSourceReader, readRecordSourceContexts } from '../technical/adaptation/record-context.mjs';
import { createNativeTools, nativeWorkbenchIdentity, passedNativeRoundtrip } from './native-tools.mjs';
import { lcfFamily, checkLcfEngine, lcfFields, explicitLcfEngine, matchesLcfMode, frozenLcfMode, hasLcfSupplements } from './lcf-version.mjs';
import { nativeWorkerError, isNativeDependencyFailure, registerNativeFailure } from '../technical/adaptation/native-failure.mjs';
import { createTaskIndex } from './task-index.mjs';
import { packRequestBatches, iterateRequestBatches, preparedRequestBatch, collectRequestReferences, createRequestReferenceSelector, createReviewQuestionReader, requestPromptCharacters } from './request-batches.mjs';
import { createRecordCheckpoint } from './request-checkpoint.mjs';
import { reconcileCandidates } from './result-acceptance.mjs';
import { providerFailure, createRequestCooldown, isTransientRequestFailure } from './request-recovery.mjs';
import { estimateProgress, progressLine, translationTaskCredit } from './progress.mjs';
import { buildCompletionReport, completionReportText } from './completion-report.mjs';
import { createDependencySnapshot, dependencyHash, dependenciesFresh, retainDependencySnapshot, createSemanticState, createSemanticContext, freshSemanticPreparation, publishSemanticDecisions, createReadReceipt, provenButtonEquivalence, buttonReuseInput, buttonReuseInputMatches, createVoiceBinding, voiceBindingFresh } from './semantic-state.mjs';
import { changeVoiceMemory, describeVoiceSource, readVoiceMemory, recordVoiceCandidates, recordVoiceMap, refreshVoiceMemory,
  voiceEvidenceFresh, voiceMemoryChoices, voiceSourceContext, voiceSourceText } from './voice-memory.mjs';
import { findMissingClueFiles } from './missing-clues.mjs';
import { isAutomationProtected, materializePartialReviewResponse } from './review-contract.mjs';
import { textRequestLimits, assertTextRequestCapacity } from './text-capacity.mjs';
import { prepareEvidencePages, projectEvidenceReplies } from './semantic-tools.mjs';
import { createReviewRound, prepareReviewTransport, refreshReviewRound, reviewScopes, reviewView, reviewScopeVersion, currentReviewTasks,
  reviewStageComplete, reviewProgressProjection, sceneReviewView, reviewGlossary, reviewResolutionScopes, reviewOutcome, changedReviewIds,
  isReviewCovered, reviewVoiceScopeVersion, bindReviewPage, reviewPageTask, restorePageCandidates, savedReviewIds,
  finalizeIndependentReview, invalidatedIndependentReviews, isRoundSelfCommit, matchesRoundSelfResult, preserveLegacySceneHistory, carryReviewCandidates, reviewStoryForReading,
  partitionReviewScene, reviewPageTaskFields, createReviewPageLanes, reviewPageFreshness, assertReviewPageCommit, inheritSceneReading, reuseSceneReading,
  clearTextRecovery, inheritTextRecovery, textRecoveryFailure, textRecoveryExhausted, parkedReviewPage, assertReviewRoundIdentity,
  restoreTextRepair, settleTextRepair, inheritTextRepair, remainingNativeRepair } from './review-round.mjs';
import { buildStoryContext, storyMaterialEntrypoints } from '../exchange/story.mjs';
import { buildNativeSourceContext, confirmedSourceFact } from '../exchange/source-context.mjs';
import { createRequestArtifact, recoverTextRequest, textReplayContext, textReplaySettlement, textRequestBindingHash, loadTextRequestLedger } from './request-artifacts.mjs';
import { loadReferenceEstimate } from './reference-pricing.mjs';
import { REVIEW_DIAGNOSTICS_VERSION, groupReviewDiagnostics, describeRemainingCoverage, markCoverageStale } from '../technical/review-diagnostics.mjs';
import { applyModelReasoning, modelConnectionIdentityFields, reasoningPreference } from './model-reasoning.mjs';
import { listModelsForConnection, sameModelOrigin } from './model-discovery.mjs';
import { MODEL_CONNECTION_PROTOCOLS, normalizeBaseUrl, resolveConnectionProtocol } from './model-presets.mjs';
import { groupUnits, createRunScope, shrinkTextPage, textRetryPage, textTargetGroups, textPageCapacityFailure, retainTaskUnits } from './unit-grouping.mjs';
import { createButtonEquivalence, sameButtonProof } from './button-equivalence.mjs';
import { createServiceEditing } from './service-editing.mjs';
import { createServiceBuild } from './service-build.mjs';

export { groupUnits, createRunScope };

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
const isTextRepairFailure = error => textStructureFailure(error) && !asError(error).global && !stopsTextWindow(error);
const windowStopMessage = remaining => `技术适配测试预算已用完，剩余 ${remaining} 项资源未解决。请明确追加测试预算后继续。`;
const menuReviewPercent = value => Number.isInteger(value) && value >= 1 && value <= 100 ? value : 0;
export const defaultSettings = (targetLanguage = 'zh-Hans') => ({ connection: defaultConnection(), roles: Object.fromEntries(roles.map((role) => [role, { useShared: true, connection: defaultConnection() }])), concurrency: 3, pauseOnLocalFailure: false, processImages: false, proofreading: true, lowRiskMenuReviewPercent: 0, translationStyle: '', targetLanguage, fontPath: '', textRequestBudget: normalizeTextRequestBudget({}, { auto: true }) });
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
const durableTextStop = error => ['TEXT_REQUEST_BUDGET_STOP', 'TEXT_REQUEST_AWAITING', 'TEXT_SEND_NOT_WRITTEN', 'TEXT_READING_STOP', 'TEXT_RECOVERY_STOP'].includes(error?.code);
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

function withoutSourceContext(context) {
  const { sourceContext, native_source_context, ...legacy } = context ?? {};
  return legacy;
}

const rpgVoiceActorToken = /^\\N\[([1-9]\d*)\]$/i;

async function nativeVoiceActors(workbenchDir, manifest) {
  const files = Object.keys(manifest.files ?? {}).filter(file => /(?:^|\/)Actors\.json$/.test(file));
  if (files.length !== 1) return new Map();
  const [actorFile] = files, actorHash = manifest.files[actorFile].sha256;
  const bytes = await checkedAdapterPath(path.join(workbenchDir, 'baseline'), actorFile).then(file => readFile(file)).catch(() => undefined);
  if (!bytes) return new Map();
  if (sha256(bytes) !== actorHash) return new Map();
  const rows = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) return new Map();
  const counts = new Map();
  for (const row of rows) if (Number.isSafeInteger(row?.id)) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  return new Map(rows.flatMap((row, actorId) => actorId > 0 && row?.id === actorId && counts.get(actorId) === 1
    && typeof row.name === 'string' && row.name.trim()
    ? [[actorId, { actorId, actorFile, actorHash, label: row.name }]] : []));
}

function nativeVoiceSourceContext(row, manifest, actors) {
  if (row.kind !== 'dialogue' || row.contexts?.length !== 1) return undefined;
  const context = row.contexts[0];
  const { speaker } = context;
  if (context.speaker_basis !== 'explicit-name-field' || typeof speaker !== 'string' || !speaker.trim()
      || !context.storyBlockRef || !Array.isArray(context.branch_path)) return undefined;
  const actor = rpgVoiceActorToken.exec(speaker);
  const authority = actor && actors.get(Number(actor[1]));
  if (!authority && (actor || /[\\\u0000-\u001f]/u.test(speaker))) return undefined;
  const { file, targets } = row;
  const origin = { engine: 'rpgmaker', carrier: file, member: file, objectKey: context.storyBlockRef };
  const locator = { file, command: context.command, targets };
  const position = { basis: 'rpgmaker-event-command', locator };
  const identity = authority ? { namespace: 'rpgmaker.actor', key: String(authority.actorId), label: authority.label, scope: 'project' }
    : { namespace: 'rpgmaker.explicit-speaker', key: speaker, label: speaker, scope: 'block' };
  const speakerProof = { basis: authority ? 'rpgmaker-actor-library' : 'rpgmaker-explicit-speaker',
    locator: { ...locator, slot: 'speaker', ...(authority ? { actorId: authority.actorId, actorFile: authority.actorFile, actorHash: authority.actorHash } : {}) } };
  const branchPath = context.branch_path;
  return buildNativeSourceContext({ origin, blockKey: context.storyBlockRef, recordKey: row.id,
    speaker: identity,
    ...(branchPath.length ? { branchPath } : {}), facts: { origin: position, blockKey: position, recordKey: position,
      ...(branchPath.length ? { branchPath: position } : {}),
      speaker: speakerProof } },
  manifest.files?.[file]?.sha256);
}

function extractedUnit(projectId, raw, recordContexts) {
  const legacyId = raw.legacyId ?? raw.id;
  if (typeof legacyId !== 'string' || typeof raw.source !== 'string') throw new Error('适配器需要稳定 ID 与有效源文');
  return { id: `u-${sha256(`${projectId}:${legacyId}`).slice(0, 24)}`, legacyId, kind: raw.kind ?? 'text', source: raw.source,
    translation: typeof raw.translation === 'string' ? raw.translation : raw.source, notes: typeof raw.notes === 'string' ? raw.notes : '', tokens: raw.tokens ?? [],
    context: { ...(raw.file ? { file: raw.file } : {}), ...(recordContexts
      ? supplementalUnitContext(raw, recordContexts.get(raw.id)) : withoutSourceContext(raw.context)),
      ...(raw.locator ? { adaptationLocator: raw.locator, adaptationSourceHash: sha256(raw.rawSource ?? raw.source) } : {}),
      ...(raw.controls ? { controlFingerprint: sha256(raw.controls) } : {}), protectedControlSyntax: 'rpgmaker-v1' },
    sourceHash: sha256(raw.source), revision: 0, status: 'pending' };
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

/** Persistent domain service. Filesystem and model transports are injected by the desktop host. */
export async function createService({ dataDir, worker, secrets, provider = sdkProvider, adaptationProvider, adapterLab, displayVerifier, formatCapabilities, coverageScanner, scriptTools, imageTools, recollectionTools, runtimeVerifier, recordRoleMapsFor, adaptationLimits = {}, defaultFontPath = '', defaultTargetLanguage = 'zh-Hans', deferCatalog = false, compactIssueDetails = false, onChanged = () => {} }) {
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
  const reviewViews = new WeakMap(), reviewPageLanes = createReviewPageLanes();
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
  settings.textRequestBudget = normalizeTextRequestBudget(settings.textRequestBudget, { auto: true });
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
      ...modelConnectionIdentityFields(selected)]);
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
  const progressFor = (id, tasks) => {
    const project = requiredProject(id);
    const estimated = estimateProgress(progressUnits(id), tasks, { taskStats: store.taskStats(id),
      phase: project.textRound?.phase, projectStatus: project.status, runMode: project.runConfig?.mode,
      proofreadingEnabled: project.runConfig?.proofreading ?? settings.proofreading });
    return { ...estimated, partial: false, line: progressText(estimated) };
  };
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
    const { total: issueCount, ...issueSummary } = store.issueSummary(id);
    const builds = (summaryOnly ? store.buildSummaries(id) : store.all('builds', id)).map(build => build.assistance
      ? { ...build, assistance: assistanceProjection(project, build.assistance) } : build);
    // 全量任务记录只读一次：进度的吞吐/ETA 与返回的 tasks 投影共用同一份，不再二次查库。
    const taskRecords = summaryOnly ? undefined : store.all('tasks', id);
    const taskView = summaryOnly ? store.taskSummaries(id) : undefined;
    const laneCounts = store.taskStats(id).lanes;
    const progress = progressFor(id, taskView?.tasks ?? taskRecords);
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
        total: project.textRound.targetCount, candidates: project.textRound.candidates ?? 0, progress: project.textRound.progress, sceneProgress: project.textRound.sceneProgress,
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
    const protocol = resolveConnectionProtocol(selected);
    const connection = { baseUrl: selected.baseUrl, model: selected.model, ...reasoningPreference(selected), ...connectionCapacity(selected),
      ...((selected.protocol || protocol === 'anthropic') && { protocol }), ...(selected.presetId && { presetId: selected.presetId }),
      verifiedBilling: normalizeVerifiedBilling(selected) };
    if (!connection.model.trim()) throw new Error(role === 'technical' ? '请在模型设置中填写技术模型名称，或为技术助手选择已配置的共享连接' : '请在设置中填写模型名称');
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
  const {
    buttonOptions, translationOwners, releaseButtonTarget, refreshButtonReservations,
    distributeButtonResult, planButtonReuse, acceptedButtonResult,
  } = createButtonEquivalence({
    store: { unit: store.unit, revision: store.revision, tasks: store.tasks, putUnit: store.putUnit, transaction: store.transaction },
    getSettings: () => settings, requiredProject, textSnapshot, commitUnit, pendingTranslation, validateTextTranslation,
  });
  async function withControlEvidence(units, workbenchDir, scriptBinding, engine, { admitSourceContext = true } = {}) {
    let manifest;
    if (workbenchDir) {
      try { manifest = JSON.parse(await readFile(path.join(workbenchDir, 'manifest.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const nativeUnits = manifest?.units ?? {};
    const rpgVoice = admitSourceContext && ['MV', 'MZ'].includes(engine) && manifest?.engine === engine && manifest.backend === 'json';
    const actors = rpgVoice && Object.values(nativeUnits).some(row => row.kind === 'dialogue' && rpgVoiceActorToken.test(row.contexts?.[0]?.speaker))
      ? await nativeVoiceActors(workbenchDir, manifest) : new Map();
    const contextEngine = admitSourceContext && manifest?.engine === engine && ['Godot', 'Unity'].includes(engine) ? engine.toLowerCase() : undefined;
    let sourceFiles = {};
    if (contextEngine && Object.values(nativeUnits).some(unit => unit.contexts?.[0]?.native_source_context)) {
      try { sourceFiles = JSON.parse(await readFile(path.join(workbenchDir, 'technical', 'product-source.json'), 'utf8')).sourceFiles ?? {}; }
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
      // Accept a descriptor only for its matching native row. The resource digest comes from the host's native inventory.
      const descriptor = contextEngine && nativeUnit?.contexts?.length === 1 && nativeUnit.id === (unit.legacyId ?? unit.id)
        && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind && nativeUnit.file === unit.context?.file
        ? nativeUnit.contexts[0].native_source_context : undefined;
      const carrier = descriptor?.origin?.carrier;
      const resourceHash = carrier && (Object.hasOwn(sourceFiles, carrier) ? sourceFiles[carrier]
        : carrier === nativeUnit.file ? manifest?.files?.[carrier]?.sha256 : undefined);
      const sourceContext = descriptor && descriptor.origin?.engine === contextEngine ? buildNativeSourceContext(descriptor, resourceHash) : undefined;
      const voiceSourceContext = rpgVoice && nativeUnit?.id === (unit.legacyId ?? unit.id)
        && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind && nativeUnit.file === unit.context?.file
        ? nativeVoiceSourceContext(nativeUnit, manifest, actors) : undefined;
      const reading = unit.context?.reading;
      return { ...unit, ...(verifiedButton ? { nativeButtonProof: proof } : {}), ...(voiceSourceContext ? { voiceSourceContext } : {}),
        context: { ...unit.context, ...(fingerprint ? { controlFingerprint: fingerprint } : {}), ...(controls ? { controlBindings: controls } : {}),
          ...(nativeUnit?.sync_group ? { syncGroup: nativeUnit.sync_group } : {}), ...(sourceContext ? { sourceContext,
            reading: [...(reading == null ? [] : Array.isArray(reading) ? reading : [reading]), { sourceContext }] } : {}) } };
    });
  }

  // Running requests are uncertain after process termination; accepted revisions remain authoritative.
  function pauseInterruptedWork(projectId) {
    for (const task of store.tasks(projectId)) if (isTextTask(task) && !task.logicalStepId) {
      store.putTask(task.projectId, { readNoProgress: 0, ...task, logicalStepId: task.id });
    }
    for (const task of store.tasks(projectId, { statuses: ['running', 'queued'] })) store.putTask(task.projectId, { ...task, status: 'paused', error: task.requestHistory?.at(-1)?.status === 'receiving' ? task.error : task.status === 'running' ? '上次进程已结束；可从已提交批次继续' : undefined });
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

  const voiceLanguage = project => project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage;
  const projectStyle = project => normalizeTranslationStyle(project?.runConfig?.translationStyle ?? settings.translationStyle);
  const voiceContext = unit => unit?.voiceSourceContext ?? unit?.context?.sourceContext;
  const voiceResourceReads = new Map();
  const unchangedVoiceRevisions = new WeakMap();
  function voiceUnitOptions(projectId, targetLanguage, unitById = textSnapshot(projectId).context.unitById) {
    return { unitById, targetLanguage, sameEvidenceRevision: (unit, revision) => {
      if (!Number.isSafeInteger(revision) || revision < 0 || revision >= unit.revision) return false;
      let unchanged = unchangedVoiceRevisions.get(unit);
      if (unchanged === undefined) {
        // Notes and finalizing identical wording can advance the public unit revision independently of the card's evidence.
        unchanged = unit.revision;
        while (unchanged > 0) {
          const prior = store.revision(projectId, unit.id, unchanged - 1);
          if (!prior || prior.sourceHash !== unit.sourceHash || prior.translation !== unit.translation) break;
          unchanged--;
        }
        unchangedVoiceRevisions.set(unit, unchanged);
      }
      return revision >= unchanged;
    } };
  }
  async function voiceFileMatches(root, resource, expected) {
    try {
      const file = await checkedAdapterPath(root, resource);
      const before = await stat(file, { bigint: true });
      const stamp = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      const version = stamp(before), previous = voiceResourceReads.get(file);
      if (previous?.version === version && previous.expected === expected) return previous.fresh;
      const fresh = (async () => {
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(file)) digest.update(chunk);
        return digest.digest('hex') === expected && version === stamp(await stat(file, { bigint: true }));
      })().catch(() => false);
      voiceResourceReads.set(file, { version, expected, fresh });
      return fresh;
    } catch { return false; }
  }

  async function voiceSourceFresh(project, unit, { openRecord = false } = {}) {
    const context = voiceContext(unit), origin = confirmedSourceFact(context, 'origin');
    if (!origin) return false;
    const { carrier, engine } = context.origin;
    const roots = technicalReadRoots(project);
    const record = origin.basis === 'host-record-resource';
    const digest = engine === 'ZIP' && record ? origin.locator.carrierHash : origin.resourceHash;
    const resourceMatches = async (resource, hash) => {
      for (const root of roots) if (await voiceFileMatches(root, resource, hash)) return true;
      return false;
    };
    if (!await resourceMatches(carrier, digest)) return false;
    if (record && openRecord && !await readRecordEvidence(project, unit)) return false;
    const authority = confirmedSourceFact(context, 'speaker');
    return authority?.basis !== 'rpgmaker-actor-library'
      || resourceMatches(authority.locator.actorFile, authority.locator.actorHash);
  }

  async function verifyVoiceUnits(project, unitIds, options) {
    const { unitById } = textSnapshot(project.id).context;
    const resources = new Map();
    const entries = await Promise.all([...new Set(unitIds)].map(async id => {
      const unit = unitById(id), context = voiceContext(unit), actor = context?.facts?.speaker?.locator;
      const key = options?.openRecord ? id : sha256([context?.origin?.carrier, context?.facts?.origin?.resourceHash,
        context?.facts?.origin?.locator?.carrierHash, actor?.actorFile, actor?.actorHash]);
      if (!resources.has(key)) resources.set(key, voiceSourceFresh(project, unit, options));
      return [id, { unit, fresh: await resources.get(key) }];
    }));
    return new Map(entries);
  }

  async function refreshProjectVoice(projectId, targetLanguage, { includeCandidates = false } = {}) {
    const project = requiredProject(projectId);
    if (!project.voiceMemory) return;
    targetLanguage ??= voiceLanguage(project);
    const { cards } = readVoiceMemory(project, targetLanguage);
    if (!cards.length) return;
    const unitIds = cards.filter(card => ['confirmed', 'locked'].includes(card.state) || includeCandidates && card.state === 'candidate')
      .flatMap(card => card.evidence.map(evidence => evidence.unitId));
    const checked = unitIds.length ? await verifyVoiceUnits(project, unitIds) : new Map();
    if (closed || cleaning.has(projectId)) return;
    store.transaction(projectId, () => {
      const current = requiredProject(projectId);
      const voiceMemory = refreshVoiceMemory(current, { ...voiceUnitOptions(projectId, targetLanguage),
        verifyEvidence: unit => {
          const result = checked.get(unit.id);
          return !result || result.fresh || sha256(voiceContext(unit)) !== sha256(voiceContext(result.unit));
        } });
      if (voiceMemory !== current.voiceMemory) updateProject(projectId, { voiceMemory });
    });
  }

  function acceptVoiceCandidates(projectId, committed, targetLanguage) {
    if (!committed.length) return;
    const project = requiredProject(projectId);
    const voiceMemory = recordVoiceCandidates(project, committed, voiceUnitOptions(projectId, targetLanguage));
    if (voiceMemory !== project.voiceMemory) updateProject(projectId, { voiceMemory });
  }

  function voicePromptOptions(project, targets, targetLanguage = voiceLanguage(project)) {
    // Including an empty plan lets a staged receipt detect a newly applicable card.
    if (!targets.some(unit => voiceContext(unit)?.facts?.recordLocator?.state === 'confirmed' || confirmedSourceFact(voiceContext(unit), 'speaker'))) return {};
    return { voiceCards: project.voiceMemory ? voiceMemoryChoices(project, targets, voiceUnitOptions(project.id, targetLanguage)) : [] };
  }

  function voiceSelector(projectId, targetLanguage) {
    return (ids, plan) => {
      const project = requiredProject(projectId);
      if (!project.voiceMemory) return [];
      const { unitById } = textSnapshot(projectId).context;
      const targets = ids.map(unitById).filter(Boolean);
      return selectVoiceCards(voiceMemoryChoices(project, targets, voiceUnitOptions(projectId, targetLanguage, unitById)),
        plan ?? { targetRefs: ids.map((id, index) => [id, `u${index + 1}`]) }).recheckCards;
    };
  }

  const promptVoiceBinding = (prompt, targets) => prompt.material?.voicePlan
    && createVoiceBinding(targets.map(unit => unit.id), prompt.material.voiceCards, prompt.material.voicePlan);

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
  function textDependencies(project, units, allUnits = textSnapshot(project.id).units, references, kind) {
    const snapshot = textSnapshot(project.id);
    references ??= collectRequestReferences(allUnits, groupUnits(units), snapshot.units === allUnits ? snapshot.references : undefined);
    const preparation = freshSemanticPreparation(project.semanticPreparation, { units: allUnits, context: snapshot.context });
    const prompt = taskPrompt(kind ?? 'translation', units, voiceLanguage(project),
      references, relevantGlossary(project.nameGlossary, units), { preparation, ...voicePromptOptions(project, units) });
    return createDependencySnapshot({ units, referenceUnits: references, glossary: project.nameGlossary,
      preparation, modelMaterial: prompt.material, promptVersion: PROMPT_VERSION,
      voiceBinding: promptVoiceBinding(prompt, units), targetLanguage: voiceLanguage(project) });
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
      targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? settings.targetLanguage, candidateRecords: task.candidateRecords });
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

  function evidencePage(requests, task, pending, allUnits, requestContext, connection, accepted, readingNotes) {
    const base = taskPrompt(requestContext.role, pending, task.targetLanguage, [], requestContext.glossary,
      { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
        wireState: task.textWireState, evidenceResults: [], evidenceHistory: compactEvidenceHistory(task.evidenceReplies ?? []), readingNotes });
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
    return reuseSceneReading(task, store, allUnits, page);
  }
  function currentEvidenceUnits(task, allUnits) {
    const snapshot = textSnapshot(task.projectId);
    if (!task.reviewRoundId) return snapshot.units;
    const frozen = new Map(allUnits.map(unit => [unit.id, unit]));
    return snapshot.units.map(current => {
      const unit = frozen.get(current.id);
      return unit && (unit.revision === current.revision && unit.sourceHash === current.sourceHash
        || isRoundSelfCommit({ id: task.reviewRoundId }, unit, current)) ? unit : current;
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
    const key = sha256([project.sourceFingerprint, snapshot.units === units ? snapshot.structureVersion : units.map(unit => [unit.id, unit.sourceHash,
      ...(unit.context?.sourceContext ? [unit.context.sourceContext] : [])])]);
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
      return !closing && !closed && latest.status === 'running' && !textPausePending(projectId)
        && store.unitVersion(projectId) === check.version && latest.runConfig.runId === runId
        && latest.nameGlossary?.hash === check.glossaryHash
        && (!round.menuReview || buttonBasis(latest) === check.basis && issueUnitIds(openUnitIssues(projectId)).join(',') === check.issues);
    };
    let capacity = Math.max(0, settings.concurrency * 2 - tasks.filter(task => ['running', 'queued'].includes(task.status)).length);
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
  function plan(projectId) {
    if (planning.has(projectId)) return planning.get(projectId);
    const promise = planProject(projectId).finally(() => planning.delete(projectId));
    planning.set(projectId, promise); return promise;
  }
  async function planProject(projectId) {
    if (closing || textPausePending(projectId)) return;
    if (requiredProject(projectId).voiceMemory) await refreshProjectVoice(projectId);
    let project = requiredProject(projectId);
    if (closing || project.status !== 'running' || textPausePending(projectId)) return;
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
      if (!adapting && project.status === 'running') updateProject(projectId, { status: 'ready', stage: '文字工作台就绪', runConfig: project.runConfig.textRequestBudget && { textRequestBudget: project.runConfig.textRequestBudget, connections: {} } });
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
          ...(projectStyle(project) ? { translationStyle: projectStyle(project) } : {}),
          ...voicePromptOptions(requiredProject(projectId), batch),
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
      if (task.reviewPage && !reviewPageLanes.start(task, tasks, project, textSnapshot(projectId).context.unitById)) continue;
      const controller = new AbortController();
      active.set(task.id, { controller, projectId });
      updateProject(projectId, { executionLanes: { ...requiredProject(projectId).executionLanes, lastServed: task.kind === 'adaptation' ? 'technical' : 'text' } });
      if (closing || closed || controller.signal.aborted || requiredProject(projectId).status !== 'running' || textPausePending(projectId)) {
        reviewPageLanes.release(task); active.delete(task.id); break;
      }
      void executeTask(task, controller.signal).catch((error) => {
        if (!closed) {
          const current = store.one('tasks', task.id) ?? task;
          store.putTask(projectId, { ...current, status: 'paused', error: errorMessage(error) });
          addIssue(projectId, 'execution', errorMessage(error), undefined, 'error'); updateProject(projectId, { status: 'paused', stage: '等待继续', lastError: errorMessage(error) });
        }
      }).finally(() => { reviewPageLanes.release(task); active.delete(task.id); wake(); });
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
    let voiceBinding;
    const selectVoice = voiceSelector(task.projectId, task.targetLanguage);
    const assertTargetsFresh = () => {
      requestContext?.assertFresh?.();
      if (!voiceBindingFresh(voiceBinding, selectVoice)) {
        throw Object.assign(new Error('本批人物用语依据已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
      }
      if (replay && (!taskDependenciesFresh(task) || !readReceipts.every(createSemanticContext(currentEvidenceUnits(task, allUnits)).receiptFresh))) {
        throw Object.assign(new Error('原回复所用资料已更新，已保留请求与账目'), { code: 'PRESEND_STALE' });
      }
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
    const accepted = acceptedTextIds(task, candidates);
    for (const unit of pending) accepted.delete(unit.id);
    const last = task.requestHistory?.at(-1);
    let staged = task.pendingEvidencePage;
    const currentUnits = task.reviewPage ? allUnits : currentEvidenceUnits(task, allUnits);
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
        { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
          evidenceResults: [], evidenceHistory: [], readingNotes: undefined });
    }
    const previousReplies = task.evidenceReplies ?? [];
    if (staged) {
      const alreadyRead = new Set(previousReplies.flatMap(answer => answer.returnedIds ?? []));
      const references = [...new Map([...staged.units, ...requestContext.references.filter(unit => !alreadyRead.has(unit.id))].filter(unit => !accepted.has(unit.id)
        && !pending.some(target => target.id === unit.id)).map(unit => [unit.id, unit])).values()];
      const visible = [...staged.answers, ...(staged.localReceipts ?? []).slice(0, Math.max(0, 2 - staged.answers.length))];
      const promptOptions = { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage),
        wireState: task.textWireState, evidenceResults: projectEvidenceReplies(visible, accepted),
        evidenceHistory: compactEvidenceHistory(previousReplies), readingNotes };
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, references, requestContext.glossary, promptOptions);
    } else if (!outdatedHistory && prompt.wire?.payload.readingNotes && !readingNotes) {
      prompt = taskPrompt(requestContext.role, pending, task.targetLanguage, requestContext.references, requestContext.glossary,
        { ...requestContext.promptOptions, ...voicePromptOptions(requiredProject(task.projectId), pending, task.targetLanguage), readingNotes });
    }
    const requestsDirectory = path.join(requiredProject(task.projectId).workspaceDir, 'requests');
    task = await restoreTextRepair(task, requestsDirectory, isTextRepairFailure);
    prompt = applyTextRepair(rebindTextPrompt(prompt, task.textWireState), task, pending);
    if (prompt.wire?.voiceLockedOverflow) throw Object.assign(voiceCardCapacityError(pending.map(unit => unit.id)), { voicePageCapacity: true });
    voiceBinding = promptVoiceBinding(prompt, pending);
    if (!task.reviewRoundId && task.dependencies && voiceBinding) {
      const dependencies = { ...task.dependencies, voice: voiceBinding };
      task = { ...task, dependencies, dependencyHash: dependencyHash(dependencies) };
      onTask(task);
    }
    const recoveryBinding = { taskId: task.id, projectId: task.projectId, role: task.role,
      targets: pending.map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision })), wire: prompt.wire?.state,
      dependencyHash: task.dependencyHash, reviewScopeVersion: task.reviewRoundId ? reviewVoiceScopeVersion(task.reviewScopeVersion, voiceBinding) : task.reviewScopeVersion,
      targetLanguage: task.targetLanguage, promptVersion: PROMPT_VERSION, connection: { baseUrl: connection.baseUrl, model: connection.model,
        ...reasoningPreference(connection), protocol: connection.protocol },
      system: sha256(prompt.system), prompt: sha256(prompt.prompt),
      replayContext: textReplayContext(prompt.wire, voiceBinding, staged?.receipts ?? task.evidenceReadReceipts ?? [], semanticReceipts) };
    const logicalStepId = task.logicalStepId ?? task.id;
    const stage = task.reviewStage ?? task.role;
    const requestMaterial = { system: prompt.system, prompt: prompt.prompt, role: task.role, model: connection.model, baseUrl: connection.baseUrl,
      recoveryBinding, projectId: task.projectId, taskId: task.id, logicalStepId, stage, evidenceContinuation: Boolean(staged), targetUnitIds: pending.map(unit => unit.id),
      requestContext: { projectId: task.projectId, taskId: task.id, purpose: task.role } };
    const bindingHash = textRequestBindingHash(requestMaterial);
    const replay = await recoverTextRequest({ last, requestsDirectory, current: requestMaterial,
      dependenciesFresh: () => taskDependenciesFresh(task), evidenceFresh: evidenceIsFresh });
    if (replay) { voiceBinding = replay.voiceBinding; semanticReceipts = replay.semanticReceipts; }
    const readReceipts = replay?.evidence ?? recoveryBinding.replayContext.evidence;
    const awaiting = store.textRequestAwaiting(task.projectId, task.parentLogicalStepId ?? logicalStepId).filter(record => !record.targetUnitIds?.length
      || pending.some(unit => record.targetUnitIds.includes(unit.id)));
    if (awaiting.some(record => !replay || record.requestId !== last.id)) {
      throw textStopError('TEXT_REQUEST_AWAITING', '上一条请求未能确认是否扣费，为防重复扣费已暂停并保留进度。核对服务商账单后点击「继续制作」。', 'unconfirmed-send');
    }
    if (!replay && requiresBudgetReconfiguration(task.textStop?.reason) && task.textStop.budgetBinding === budgetBinding) {
      throw textStopError(task.textStop.code, task.textStop.message, task.textStop.reason);
    }
    const started = Date.now(), replaySettlement = replay ? textReplaySettlement(replay, awaiting.find(record => record.requestId === last.id)) : {};
    let lastProgress = started;
    const request = replay ? { ...last, replayConsumed: true } : { id: randomUUID(), startedAt: now(), requested: pending.length, recoveryBindingHash: bindingHash,
      inputCharacters: requestPromptCharacters(prompt), status: 'receiving', transportRequests: 0,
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
      const next = { ...task, ...patch, requestHistory: [...previous, { ...request }] }, receipt = bindReviewPage(next, pending, request.id, patch.reviewCandidate,
        { ...requestContext, allUnits, referenceIds: prompt.material?.referenceIds });
      if (receipt) {
        task = store.putReviewPage(task.projectId, next, receipt, () => assertReviewPageCommit(task, assertTargetsFresh,
          () => currentEvidenceUnits(task, allUnits), next.candidateReadBindings[request.id].evidence));
        restorePageCandidates(task, candidates); trackReviewWrite(task.projectId, task.reviewStage);
      } else { task = next; store.putTask(task.projectId, task); } onTask(task);
      if (!quiet) emit();
    };
    if (!replay) save({ requestCount: (task.requestCount ?? 0) + 1, ...(prompt.wire ? { textWireState: prompt.wire.state } : {}) });
    let simulatedReservation, managedTransport = false;
    const reserveSend = ({ index, reservation, compatibilityField }) => {
      assertTargetsFresh();
      managedTransport = true;
      if (index === 1 && simulatedReservation) return simulatedReservation;
      const reserve = () => store.reserveTextSend(task.projectId, { ...ledgerBinding, index, budget, reservation });
      if (!compatibilityField) return reserve();
      return store.transaction(task.projectId, () => {
        const current = store.one('tasks', task.id);
        if (!current || current.textRecoveryWindowId !== task.textRecoveryWindowId) return { ok: false, reason: 'text-request-binding-mismatch' };
        const recovery = textRecoveryFailure(current, pending, `compatibility:${compatibilityField}`, compatibilityField === 'reasoning' ? 2 : 1);
        if (!recovery.allowed) return { ok: false, reason: 'text-compatibility-limit' };
        const admitted = reserve();
        if (admitted.ok) { task = recovery.task; store.putTask(task.projectId, task); onTask(task); }
        return admitted;
      });
    };
    const onDispatched = ({ index }) => { request.transportRequests = index; observeLedger({ index, dispatched: true }); };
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
    const discardStaleVoice = () => {
      if (!voiceBinding) return;
      const current = selectVoice(voiceBinding.targetIds, voiceBinding.plan);
      for (const unit of pending) if (!voiceBindingFresh(voiceBinding, () => current, [unit.id])) candidates.delete(unit.id);
    };
    const candidateBindings = () => pending.some(unit => candidates.get(unit.id)?.requestId === request.id) ? {
      candidateReadBindings: { ...task.candidateReadBindings, [request.id]: {
        targets: recoveryBinding.targets, evidence: readReceipts,
        ...(voiceBinding ? { voiceBinding } : {}),
        ...(voiceBinding?.cards.length && task.reviewRoundId ? { reviewScopeVersion: recoveryBinding.reviewScopeVersion } : {}),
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
        response = { ...receiveTextResponse(replay.text, replay), finishReason: replay.finishReason };
      } else {
        const exhausted = textRecoveryExhausted(task, pending);
        if (exhausted) throw textStopError('TEXT_RECOVERY_STOP', '这批文字的局部恢复机会已用完，请检查后继续。', exhausted);
        await artifact.observe({ type: 'cooldown' });
        await cooldown.wait(connectionKey(connection), queueSignal);
        queueSignal.throwIfAborted();
        if (voiceBinding?.cards.length) await refreshProjectVoice(task.projectId, task.targetLanguage);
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
        let capacity;
        try { capacity = assertTextRequestCapacity({ connection, system: prompt.system, prompt: prompt.prompt, unitIds: pending.map(unit => unit.id) }); }
        catch (error) { if (voiceBinding?.cards.length) error.voicePageCapacity = true; throw error; }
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
          onTransport: observeTransport, localRequestId: provider === sdkProvider ? request.id : undefined,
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
      if (task.reviewPage) await reviewPageLanes.wait(task);
      signal.throwIfAborted();
      // A paid response keeps its accounting even when the host rejects its text afterwards.
      Object.assign(request, providerFailure(response));
      if (voiceBinding?.cards.length) await refreshProjectVoice(task.projectId, task.targetLanguage);
      if (replay) assertTargetsFresh();
      task = { ...task, ...deliverStaged() };
      if (response?.evidenceRequests?.length && requestContext) {
        if (!voiceBindingFresh(voiceBinding, selectVoice)) {
          observeLedger({ locallyResolved: true });
          throw Object.assign(new Error('补查请求所用的人物用语依据已更新'), { code: 'PRESEND_STALE' });
        }
        // A request for more evidence is provisional; earlier independent candidates stay saved.
        for (const unit of pending) candidates.delete(unit.id);
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now(), evidenceQuery: true });
        const resolved = evidencePage(response.evidenceRequests, task, pending, allUnits, requestContext, connection, accepted,
          response.readingNotes ?? task.readingNotes);
        const counts = { evidenceRounds: 1, evidenceQueries: response.evidenceRequests.length, localPages: resolved.pageReads, pageHits: resolved.pageHits };
        const readNoProgress = (task.readNoProgress ?? 0) + Number(!resolved.progress);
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
          observeLedger({ ...counts, locallyResolved: true, ...replaySettlement });
          save({ dependencies, dependencyHash: dependencyHash(dependencies),
            evidenceRounds: (task.evidenceRounds ?? 0) + 1, readNoProgress,
            ...(resolved.readingNotes || typeof response.readingNotes === 'string' && response.readingNotes.trim() ? { readingNotes: resolved.readingNotes ?? response.readingNotes } : {}),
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
        discardStaleVoice();
        request.newValidIds = request.newValidIds?.filter(id => candidates.has(id));
        Object.assign(request, { status: 'received', elapsedMs: Date.now() - started, finishedAt: now() });
        const semanticCandidate = response.semanticDecisions?.length && voiceBindingFresh(voiceBinding, selectVoice) ? { requestId: request.id,
          decisions: clone(response.semanticDecisions), receipts: clone(semanticReceipts),
          inputRevisions: pending.map(unit => ({ id: unit.id, revision: unit.revision, sourceHash: unit.sourceHash })) } : undefined;
        store.transaction(task.projectId, () => {
          if (!review) assertReviewPageCommit(task, assertTargetsFresh, () => currentEvidenceUnits(task, allUnits), readReceipts);
          observeLedger({ locallyResolved: true, ...replaySettlement });
          const bindings = candidateBindings();
          if (!task.reviewRoundId && request.newValidIds?.length) {
            retainFreshCandidates({ ...task, ...bindings }, currentEvidenceUnits(task, allUnits), candidates);
            task = clearTextRecovery(task, request.newValidIds.filter(id => candidates.has(id) && !task.nativeRepair?.unitIds.includes(id)));
          }
          save({ ...settleTextRepair(task, pending, candidates, request), candidateRecords: [...candidates.values()], ...bindings, textStop: undefined,
            responseSummary: { requested: pending.length, returned: request.returned, accepted: candidates.size, finishReason: response.finishReason },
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
      if (replay && signal.aborted) throw error;
      if (error.completedRecords?.length && (!task.reviewPage || error.partialReview)) {
        admitTerminal(error.completedRecords);
        bindNameReviews(undefined, false);
      }
      discardStaleVoice();
      if (task.reviewRoundId && error.code === 'PRESEND_STALE') for (const unit of pending) candidates.delete(unit.id);
      const info = asError(error);
      const capacityFailure = textCapacityFailure(error);
      const invalidated = new Set((error.invalidatedIds ?? []).filter(id => pending.some(unit => unit.id === id)));
      for (const id of invalidated) if (!rejectedEntries.has(id)) rejectedEntries.set(id, { unitId: id, message: errorMessage(error) });
      request.rejectedEntries = [...rejectedEntries.values()];
      const invalidGroups = new Set(pending.filter(unit => invalidated.has(unit.id)).map(unit => unit.context?.syncGroup).filter(Boolean));
      for (const unit of pending) if (invalidated.has(unit.id) || invalidGroups.has(unit.context?.syncGroup)) candidates.delete(unit.id);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      let staleReview;
      if (task.reviewRoundId && error.partialReview) {
        if (task.reviewPage) await reviewPageLanes.wait(task);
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
        discardStaleVoice();
        const saved = new Set([...(task.reviewedUnitIds ?? []), ...partial.reviewedIds].filter(id => candidates.has(id)));
        try {
          save({ reviewedUnitIds: [...saved], reviewCandidate: partial,
            reviewIssues: [...(task.reviewIssues ?? []), ...partial.issues], candidateRecords: [...candidates.values()], ...candidateBindings() });
        } catch (rejection) {
          if (rejection.code !== 'PRESEND_STALE') throw rejection;
          staleReview = rejection;
          for (const unit of pending) candidates.delete(unit.id);
        }
      }
      Object.assign(request, { status: signal.aborted || textPausePending(task.projectId) ? 'cancelled' : 'failed', elapsedMs: Date.now() - started,
        finishedAt: now(), error: errorMessage(error), ...(info.code ? { code: info.code } : {}), ...(info.status ? { httpStatus: info.status } : {}),
        ...providerFailure(error), ...(capacityFailure ? { capacityFailure } : {}) });
      if (isTransientRequestFailure(error)) cooldown.defer(connectionKey(connection), error, task.transportWindowAttempts ?? 0);
      request.newValidIds = pending.filter(unit => candidates.has(unit.id) && !beforeIds.has(unit.id)).map(unit => unit.id);
      save({ ...(textStructureFailure(error) && !durableTextStop(error) ? deliverStaged() : {}),
        ...settleTextRepair(task, pending, candidates, request, request.status === 'failed' && isTextRepairFailure(error) ? error : undefined),
        candidateRecords: [...candidates.values()], ...candidateBindings(), error: errorMessage(error), lastFailure: failureDetails(error, request),
        ...(durableTextStop(error) ? { textStop: { code: error.code, message: errorMessage(error), reason: error.stopReason,
          ...(requiresBudgetReconfiguration(error.stopReason) ? { budgetBinding } : {}) } } : {}) });
      if (task.reviewPage && response && error.code === 'PRESEND_STALE') await artifact.observe({ type: 'locally-resolved' });
      request.artifact = await artifact.fail(error, response);
      save({});
      if (error.code === 'READ_NO_PROGRESS') addIssue(task.projectId, 'semantic-evidence', errorMessage(error));
      throw staleReview ?? error;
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
    const { stage } = round, story = reviewStoryForReading(round.story);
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
    task = inheritSceneReading(task, view.units, tasks);
    if (reviewScopeVersion(round, scope, tasks, stage, byId) !== task.reviewScopeVersion) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
    const reviewTerms = task.reviewStage === 'scene' ? round.glossary : reviewGlossary(round, tasks);
    const scopeUnits = task.unitIds.map(id => byId.get(id)).filter(Boolean), targets = new Set(task.unitIds);
    const linkedGroups = new Set(scopeUnits.map(unit => unit.context?.syncGroup).filter(Boolean));
    const linkedReferences = linkedGroups.size ? view.units.filter(unit => !targets.has(unit.id) && linkedGroups.has(unit.context?.syncGroup)) : [];
    const readOnlyPeers = requiredProject(projectId).runConfig.mode === 'review-issues' || scope.lockedNameChecks?.length;
    const readOnlyUnitIds = new Set(linkedReferences.filter(unit => readOnlyPeers || isAutomationProtected(unit)).map(unit => unit.id));
    const references = [...new Set([...readOnlyUnitIds, ...scope.readIds])].filter(id => !targets.has(id)).slice(0, task.reviewPage ? Infinity : 32).map(id => byId.get(id)).filter(Boolean);
    const reviewedUnitIds = new Set(task.reviewPageReceipts ? savedReviewIds(task, targets) : task.reviewedUnitIds ?? task.reviewCandidate?.reviewedIds);
    const candidates = new Map(verifiedCandidates(task).filter(record => reviewedUnitIds.has(record.id)).map(record => [record.id, record]));
    retainFreshCandidates(task, view.units, candidates);
    for (const id of reviewedUnitIds) if (!candidates.has(id)) reviewedUnitIds.delete(id);
    const connection = await connectionFor('proofreading', task.connection);
    const validate = (unit, translation) => validateTextTranslation(unit, translation, { submitted: translation !== unit.translation, targetLanguage: task.targetLanguage });
    function saveReviewPage(complete) {
      store.putTask(projectId, reviewPageTask(task, candidates, reviewedUnitIds, scopeUnits, complete, now()));
      saveReviewProgress(projectId, roundCache.get(projectId)?.round ?? round); emit();
    }
    for (;;) {
      if (signal.aborted || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, startedAt: now() }; store.putTask(projectId, task);
      let requestedUnits = [];
      try {
        const remaining = scopeUnits.filter(unit => !candidates.has(unit.id));
        // Estimate and send with the identical options. Estimating with a thin option set let the
        // real request carry reviewer scope, story material and notes on top — 90,948 characters
        // against a 14,000 budget, which timed out the first wave and stalled the whole round.
        const accepted = acceptedTextIds(task, candidates);
        const limits = textRequestLimits(connection);
        const issueVersion = reviewWrites.get(projectId)?.get('issues');
        const assertFresh = reviewPageFreshness(round, scope, byId, store) ?? (() => {
          if (!viewIsCurrent() || reviewWrites.get(projectId)?.get('issues') !== issueVersion) {
            throw Object.assign(new Error('校对参考或历史疑点在发送前已更新，已按最新资料重新规划'), { code: 'PRESEND_STALE' });
          }
        });
        assertFresh();
        const referencesForUnits = batch => {
          const ids = new Set(batch.map(unit => unit.id));
          return [...new Map([...(task.reviewPage ? [] : snapshot.selectReferences([batch])), ...references].map(unit => [unit.id, unit])).values()]
            .filter(unit => !ids.has(unit.id) && !accepted.has(unit.id));
        };
        const priorQuestions = createReviewQuestionReader(() => store.all('issues', projectId));
        const optionsForUnits = batch => {
          const reason = [scope.reason, ...priorQuestions(batch)].filter(Boolean).join('；');
          return { reviewProtocol: true, maxCharacters: limits.maxCharacters,
            ...(projectStyle(requiredProject(projectId)) ? { translationStyle: projectStyle(requiredProject(projectId)) } : {}),
            ...voicePromptOptions(requiredProject(projectId), batch, task.targetLanguage),
            reviewScope: { id: scope.reviewPage?.sceneId ?? scope.id, stage, version: task.reviewScopeVersion, title: scope.title,
              readCount: scope.reviewPage?.readCount ?? scope.readIds.length, ...(reason ? { reason } : {}),
              alternatives: Object.fromEntries(Object.entries(scope.alternatives ?? view.alternatives ?? {}).filter(([id]) => !accepted.has(id))),
              ...(scope.lockedNameChecks?.length ? { lockedNameChecks: scope.lockedNameChecks.filter(check => batch.some(unit => unit.id === check.unitId)) } : {}) },
            story: storyMaterialEntrypoints(story, batch.map(unit => unit.id)),
            terminologyHints: terminologyHints(reviewTerms, batch),
            evidenceResults: projectEvidenceReplies(task.evidenceReplies ?? [], accepted), readingNotes: task.readingNotes };
        };
        const nextPage = units => packRequestBatches(textTargetGroups(units), { role: 'proofreading', targetLanguage: task.targetLanguage, allUnits: view.units,
          story, connection, maxUnits: task.retryMaxUnits ?? limits.maxUnits,
          referenceSelector: groups => referencesForUnits(groups.flat()), glossaryForUnits: batch => relevantGlossary(reviewTerms, batch),
          promptOptions: optionsForUnits, maxBatches: 1 })[0] ?? [];
        if (partitionReviewScene(store, task, remaining, accepted, nextPage, settings.concurrency)) return;
        const units = nextPage(textRetryPage(task, remaining));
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
        if (!acceptedIds.size && (reconciled.remaining.length || invalid.length)) throw Object.assign(new Error([...invalid, ...reconciled.errors, '校对结果尚未覆盖本页目标'].join('；')), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        if (store.one('tasks', task.id)?.status === 'stale') return;
        saveReviewPage(scopeUnits.every(unit => candidates.has(unit.id))); return;
      } catch (error) {
        if (store.one('tasks', task.id)?.status === 'stale') return;
        if (error.code === 'PRESEND_STALE') {
          const recovery = textRecoveryFailure(task, requestedUnits, 'presend');
          task = recovery.task;
          if (recovery.retry) { store.putTask(projectId, { ...task, status: 'stale' }); return; }
          error = textStopError('TEXT_RECOVERY_STOP', '校对依据反复变化，已保存现有成果。', 'presend');
        }
        for (const id of task.reviewedUnitIds ?? []) if (candidates.has(id)) reviewedUnitIds.add(id);
        for (const id of candidates.keys()) if (!reviewedUnitIds.has(id)) candidates.delete(id);
        task = { ...task, error: errorMessage(error), candidateRecords: [...candidates.values()], reviewedUnitIds: [...reviewedUnitIds],
          reviewChangedIds: changedReviewIds([...candidates.values()], scopeUnits),
          reviewIssues: (task.reviewIssues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)),
          ...(task.reviewCandidate ? { reviewCandidate: { ...task.reviewCandidate,
            reviewedIds: [...reviewedUnitIds], issues: (task.reviewCandidate.issues ?? []).filter(issue => reviewedUnitIds.has(issue.unitId)) } } : {}) };
        if (signal.aborted || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused' }); return; }
        if (error.code === 'MODEL_OUTPUT_TRUNCATED' && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) {
          saveReviewPage(scopeUnits.every(unit => candidates.has(unit.id))); return;
        }
        const smaller = (error.voicePageCapacity || error.code === 'MODEL_OUTPUT_TRUNCATED') && shrinkTextPage(task, requestedUnits, candidates);
        if (smaller) { task = { ...task, ...smaller }; store.putTask(projectId, task); continue; }
        error = textPageCapacityFailure(error, requestedUnits, candidates);
        const info = asError(error);
        if (durableTextStop(error)) {
          task = { ...task, status: 'paused', textStop: task.textStop?.code === error.code ? task.textStop
            : { code: error.code, message: errorMessage(error), reason: error.stopReason } };
          store.putTask(projectId, task);
          pauseAfterTextResponses(task, error); saveReviewProgress(projectId, round); return;
        }
        const network = isTransientRequestFailure(error), capacity = Boolean(textCapacityFailure(error));
        if (!info.global && !stopsTextWindow(error) && textStructureFailure(error)
            && requestedUnits.some(unit => candidates.has(unit.id))) { saveReviewPage(false); return; }
        if (!hostFailure(error) && (network || !info.global && !stopsTextWindow(error) && !capacity)) {
          const recovery = textRecoveryFailure(task, requestedUnits, network ? 'network' : 'format');
          task = recovery.task; if (recovery.retry) { store.putTask(projectId, task); continue; }
        }
        if (textStructureFailure(error) && error.code !== 'READ_NO_PROGRESS' && !settings.pauseOnLocalFailure
            && [...reviewedUnitIds].some(id => candidates.has(id))) {
          store.putTask(projectId, { ...parkedReviewPage(task, scopeUnits, reviewedUnitIds, candidates), status: 'skipped', finishedAt: now(),
            candidateRecords: [...candidates.values()], reviewedUnitIds: [...reviewedUnitIds], lastFailure: failureDetails(error, task.requestHistory?.at(-1)) });
          for (const unit of scopeUnits) if (!reviewedUnitIds.has(unit.id) || !candidates.has(unit.id))
            addIssue(projectId, 'local-skip', '此条校对未完成，已保留当前译文，可在问题文字中重试。', unit.id, 'warning', failureDetails(error));
          saveReviewProgress(projectId, round); emit(); return;
        }
        if (network || capacity || hostFailure(error) || textStructureFailure(error) || info.global || settings.pauseOnLocalFailure || stopsTextWindow(error)) {
          store.putTask(projectId, { ...task, status: 'paused', ...(capacity && error.stopReason
            ? { textStop: { code: error.code, message: errorMessage(error), reason: error.stopReason } } : {}) });
          pauseAfterTextResponses(task, error);
        } else {
          store.putTask(projectId, { ...parkedReviewPage(task, scopeUnits, reviewedUnitIds, candidates), status: 'skipped', finishedAt: now() });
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
      if (requiredProject(projectId).voiceMemory) {
        await refreshProjectVoice(projectId, task.targetLanguage);
        current = currentCandidates();
        if (!current) return;
      }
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
        if (requiredProject(projectId).voiceMemory) await refreshProjectVoice(projectId, task.targetLanguage);
        sampleValidation = { path: sample.buildDir ?? sampleDir, unitIds: accepted.map((u) => u.id), productionInput: sampleInput, inputHash: sha256([...candidates.values()]), validatedAt: now(), nativeStructure: 'passed', runtime: 'pending' };
        current = currentCandidates();
        if (!current) return;
      }
      const { accepted, remaining } = current;
      store.transaction(projectId, () => {
        const buttonProofs = task.buttonReuse && buttonOptions(requiredProject(projectId));
        const owners = buttonProofs && translationOwners(projectId, buttonProofs.targetLanguage);
        const committed = new Map();
        const voiceUnits = [];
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
          voiceUnits.push(next);
          if (reservation?.targets.length) {
            if (sourceResult) {
              const revision = store.revision(projectId, unit.id, sourceResult.revision);
              distributeButtonResult(projectId, { receipt: sourceResult, revision }, reservation.targets, buttonProofs, owners);
            } else {
              for (const target of reservation.targets) releaseButtonTarget(projectId, store.unit(projectId, target.id), buttonProofs, owners);
            }
          }
        }
        acceptVoiceCandidates(projectId, voiceUnits, task.targetLanguage);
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
        task = { ...task, nativeRepair: remainingNativeRepair(task.nativeRepair, committed), candidateRecords: undefined,
          commitSummary: { committed: accepted.length, remaining: remaining.length, committedAt: now(),
          unitIds: [...new Set([...priorCredit.unitIds, ...accepted.map(unit => unit.id)])], ...(priorCredit.incomplete ? { creditIncomplete: true } : {}) },
          parkedUnitIds: !retainMissing && !settings.pauseOnLocalFailure && remaining.length ? remaining.map(unit => unit.id) : undefined,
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
    for (;;) {
      if (signal.aborted || closed || textPausePending(projectId) || requiredProject(projectId).status !== 'running') { store.putTask(projectId, { ...task, status: 'paused' }); return; }
      task = { ...task, attempts: (task.attempts ?? 0) + 1, startedAt: now() };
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
        const remainingGroups = textTargetGroups(textRetryPage(task, remainingUnits));
        const selectReferences = createPendingReferenceSelector(textSnapshot(projectId).units, { story: projectStory(projectId) });
        const referencesForPending = groups => selectReferences(groups).filter(unit => !accepted.has(unit.id));
        const sharedGlossary = relevantGlossary(requiredProject(projectId).nameGlossary, units);
        const optionsForUnits = batch => ({ reviewProtocol: task.role === 'proofreading', maxCharacters: limits.maxCharacters,
          ...(projectStyle(requiredProject(projectId)) ? { translationStyle: projectStyle(requiredProject(projectId)) } : {}),
          ...voicePromptOptions(requiredProject(projectId), batch, task.targetLanguage),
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
          preparation: promptOptions.preparation, modelMaterial: prompt.material, voiceBinding: promptVoiceBinding(prompt, pending),
          promptVersion: PROMPT_VERSION, targetLanguage: task.targetLanguage });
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
        if (missing.length && pending.length < remainingUnits.length && pending.every(unit => candidates.has(unit.id))) continue;
        if (missing.length) throw Object.assign(new Error(message), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        await commitCandidates(message);
        return;
      } catch (error) {
        if (signal.aborted || closed || textPausePending(projectId)) { store.putTask(projectId, { ...task, status: 'paused', error: '任务已暂停' }); return; }
        const smaller = (error.voicePageCapacity || error.code === 'MODEL_OUTPUT_TRUNCATED') && shrinkTextPage(task, requestedUnits, candidates);
        if (smaller) { task = { ...task, ...smaller }; store.putTask(projectId, task); continue; }
        if (error.code === 'PRESEND_STALE') {
          // Nothing was sent: replan this batch against the state that changed and try again.
          retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
          const recovery = textRecoveryFailure(task, requestedUnits, 'presend');
          task = { ...recovery.task, dependencies: undefined, candidateRecords: [...candidates.values()], error: undefined };
          if (recovery.retry) { store.putTask(projectId, task); continue; }
        }
        if (error.code === 'REVISION_CONFLICT' || error.code === 'PRESEND_STALE') {
          store.putTask(projectId, { ...task, status: 'stale', error: errorMessage(error) });
          return;
        }
        if (error.stage === 'native-sample') {
          // Receiving the same text again is not progress when the native writer still rejects it.
          if (error.nativeTextRetryable) {
            const recovery = textRecoveryFailure(task, units.filter(unit => task.nativeRepair?.unitIds.includes(unit.id)), 'native');
            task = recovery.task; if (recovery.retry) { store.putTask(projectId, task); continue; }
          }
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
          if (units.some(unit => !candidates.has(unit.id)) && requestedUnits.length && requestedUnits.every(unit => candidates.has(unit.id))) continue;
          if (candidates.size) {
            try { await commitCandidates(message); }
            catch (failure) { if (failure.stage === 'native-sample') { pauseSample(failure); return; } throw failure; }
            if (store.one('tasks', task.id)?.status === 'succeeded') return;
          }
          const capacity = textPageCapacityFailure(error, requestedUnits, candidates);
          store.putTask(projectId, { ...(store.one('tasks', task.id) ?? task), status: 'paused', error: message, candidateRecords: [...candidates.values()],
            ...(capacity.stopReason ? { textStop: { code: capacity.code, message: errorMessage(capacity), reason: capacity.stopReason } } : {}) });
          pauseAfterTextResponses(task, capacity); return;
        }
        const network = isTransientRequestFailure(error), refused = info.code === 'MODEL_REFUSAL';
        if (textStructureFailure(error) && error.code !== 'READ_NO_PROGRESS') {
          retainFreshCandidates(task, textSnapshot(projectId).units, candidates);
          refreshCandidates();
          if (units.some(unit => !candidates.has(unit.id)) && requestedUnits.some(unit => candidates.has(unit.id))) continue;
        }
        const recovery = textRecoveryFailure(task, requestedUnits.filter(unit => !candidates.has(unit.id)), network ? 'network' : refused ? 'refusal' : 'format');
        task = recovery.task;
        if (network) {
          if (recovery.retry) { store.putTask(projectId, task); continue; }
          store.putTask(projectId, { ...task, status: 'paused', candidateRecords: [...candidates.values()] });
          pauseAfterTextResponses(task, error); return;
        }
        if (textStructureFailure(error)) {
          if (units.every(unit => candidates.has(unit.id))) { await commitCandidates(); return; }
          if (error.code !== 'READ_NO_PROGRESS' && recovery.retry) { store.putTask(projectId, task); continue; }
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
        const refusalCount = refused && !recovery.retry ? (refusals.get(projectId) ?? 0) + 1 : 0;
        if (refusalCount) refusals.set(projectId, refusalCount);
        const allTasksRefused = refused && !store.units(projectId).some((unit) => !task.unitIds.includes(unit.id) && (unit.status === 'pending' || (task.role === 'proofreading' && unit.status === 'translated')));
        if (info.global || textCapacityFailure(error) || (stopsTextWindow(error) && info.code !== 'READ_NO_PROGRESS') || (refused && !recovery.retry && (refusalCount >= 3 || allTasksRefused))) {
          const failure = { taskId: task.id, ...failureDetails(error, task.requestHistory?.at(-1)) };
          // Provider and refusal pauses are environmental, not textual: the next continue may retry them.
          store.putTask(projectId, { ...task, status: 'paused', error: message, lastFailure: failure });
          addIssue(projectId, info.code === 'MODEL_REFUSAL' ? 'model-refusal' : 'provider', message, undefined, 'error', failure);
          pauseAfterTextResponses(task, error);
          return;
        }
        task = { ...task, error: message };
        store.putTask(projectId, task);
        if (recovery.retry && info.code !== 'READ_NO_PROGRESS') continue;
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
            store.putTask(projectId, { ...task, status: 'skipped', parkedUnitIds: units.map(unit => unit.id), error: message, finishedAt: now() });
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
        const originalRoots = new Map();
        for (const file of writeSet) {
          const original = sources.files.find(row => row.relative === file);
          if (!original) throw Object.assign(new Error('接入资源缺少真实来源绑定'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
          const root = (sources.sourceRoots ?? [sources.source])[original.sourceIndex ?? 0];
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(await checkedAdapterPath(root, file))) { signal.throwIfAborted(); digest.update(chunk); }
          if (digest.digest('hex') !== original.sha256) throw Object.assign(new Error('原版资源在接受后已变化，保留配方等待重验'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
          originalRoots.set(file, root);
        }
        return originalRoots;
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
      const integrate = async (item, acceptedRecord, recovery) => {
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
          const owner = (request?.jobs ?? []).find(job => matchesAcceptedBatchOwner(acceptedRecord.payload, job, recovery)
            && (!job.files || writeSet.every(file => job.files.includes(file))));
          const transfer = (request?.ownerTransfers ?? []).find(row => row.originOwnerId === origin
            && row.originRevision === acceptedRecord.payload.assignmentRevision
            && writeSet.every(file => row.files.includes(file)) && request.jobs.some(job => job.id === row.targetOwnerId));
          if (!owner && !transfer) throw Object.assign(new Error('已接受成果的写入归属已改变，保留回执等待对账'), { code: 'INTEGRATION_OWNER_STALE', hostFailure: true });
          return sha256([owner ?? transfer, request?.ownerTransfers]);
        };
        const ownerRevision = ownerFingerprint();
        const checkProof = async () => {
          const adapter = await getLab();
          const proof = await adapter.assertAcceptedFresh?.({ extraction: item, gameDir: sourceDir, projectId, signal });
          const originalRoots = await checkOriginalSources(writeSet);
          return { proof, originalRoots };
        };
        const { proof, originalRoots } = await checkProof();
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
        const readAcceptedRecordContexts = async () => {
          const sourceView = item.binding?.sourceView;
          if (!proof?.resourceHashes || sourceView && sourceView.container.format !== 'zip') return new Map();
          const files = [...new Set(item.units.map(unit => unit.locator?.file).filter(file =>
            /\.(csv|tsv|json)$/i.test(file ?? '') && Object.hasOwn(proof.resourceHashes, file)))];
          if (!files.length) return new Map();
          const memberBytes = sourceView && await nativeTools.readVerifiedArchiveMembers({
            sourceView, files, gameDir: originalRoots.get(sourceView.container.file), workDir: path.join(technicalDir, 'record-evidence'), signal,
          });
          // Only the local host can supply human confirmations. Accepted batches contain writer data.
          const roleMaps = await recordRoleMapsFor?.({ projectId });
          return readRecordSourceContexts({ projectId, units: item.units, sourceRoots: originalRoots,
            sourceView, memberBytes, resourceHashes: proof.resourceHashes, roleMaps, signal });
        };
        if (firstWorkbench) {
          if (!item.units.length) throw Object.assign(new Error('首次工作台材料尚未准备好'), { code: 'INTEGRATION_PENDING', hostFailure: true });
          const existing = store.units(projectId);
          const contexts = await readAcceptedRecordContexts();
          const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing, recordContexts: contexts });
          const probe = { engine: item.engine ?? current.engine, root: '.', capabilities: { extract: true, nativeBuild: true, assist: false } };
          const { layout, coverage, units } = await stageWorkbench({ project: current, probe, extraction: item, extractedWorkbench: item.workspaceDir,
            scripts: { units: [], binding: current.scriptBinding ?? null }, allowAdditional: true, admitSourceContext: false, recordContexts: contexts, signal });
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
        const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing: store.units(projectId), nativeLocations, recordContexts: await readAcceptedRecordContexts() });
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
      const consumeAccepted = async (record, recovery) => {
        const saved = acceptance.enqueue(record);
        if (saved.status === 'integrated') return { ...saved.result, reused: true };
        updateProject(projectId, { acceptance: acceptance.summary() });
        try {
          const item = await readAcceptedBatch({ directory: acceptanceDirectory, record });
          const addedUnits = await integrate(item, record, recovery);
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
      const enqueueAccepted = (record, recovery) => {
        acceptance.enqueue(record);
        updateProject(projectId, { acceptance: acceptance.summary() });
        const operation = commit.then(() => consumeAccepted(record, recovery));
        commit = operation.catch(() => {});
        return operation;
      };
      for (const record of await discoverAcceptedBatches(acceptanceDirectory)) await enqueueAccepted(record, { recovered: true });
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
        onAcceptedBatch: (_job, record, recovery) => enqueueAccepted(record, recovery),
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
          runConfig: continueProduction ? current.runConfig : current.runConfig?.textRequestBudget && { textRequestBudget: current.runConfig.textRequestBudget, connections: {} },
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

  async function stageWorkbench({ project, probe, extraction, extractedWorkbench, scripts, allowAdditional, admitSourceContext, recordContexts, signal, onProgress }) {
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
      return extractedUnit(id, raw, recordContexts);
    });
    const units = await withControlEvidence(rawUnits, extractedWorkbench, extractedScripts.binding, extraction.engine ?? probe.engine, { admitSourceContext });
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
          throw Object.assign(new Error('原生资源往返已完成，技术助手继续定位显示文字'), { code: 'ZERO_TEXT_UNITS' });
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

  const { discardArtifact, buildProject, cleanupProject, exportRelease, recordRuntimeObservation, fontCoverage } = createServiceBuild({
    store: { units: store.units, unit: store.unit, unitVersion: store.unitVersion, unitChangesSince: store.unitChangesSince,
      all: store.all, one: store.one, put: store.put, transaction: store.transaction, removeBuild: store.removeBuild },
    getSettings: () => settings, getNativeRevision: () => nativeRevision,
    requiredProject, availableProject, updateProject, readProjectLcfMode, building, buildControllers, cleaning,
    isPreparing: id => preparing.has(id), hasActiveJobs: projectId => [...active.values()].some(job => job.projectId === projectId),
    retryBuild: input => api.buildProject(input),
    workerCall, getLab, loadScripts, loadImages, materializeSource: nativeTools.materializeSource, runtimeVerifier,
    validateTextTranslation, assistanceProjection, storageFailure, storageFailureMessage,
    addIssue, resolveIssues, errorMessage, now, emit,
  });
  const { saveText, setWolfExportDecision, exportPackage, importPackage, versionCarryover } = createServiceEditing({
    dataDir, store, isBusy: id => preparing.has(id) || building.has(id) || cleaning.has(id),
    getSettings: () => settings, availableProject, requiredProject, getCachedTextSnapshot: id => textSnapshots.get(id), textSnapshot,
    buttonOptions, validateTextTranslation, commitUnit, updateProject, workerCall, discardArtifact,
    addIssue, resolveIssues, now, emit, wake,
  });

  async function openVoiceRecord(project, unit) {
    const sourceContext = unit?.context?.sourceContext;
    const origin = confirmedSourceFact(sourceContext, 'origin');
    if (origin?.basis !== 'host-record-resource' || !confirmedSourceFact(sourceContext, 'recordLocator')) return undefined;
    const { carrier, member, engine } = sourceContext.origin;
    const { carrierHash } = origin.locator;
    for (const gameDir of technicalReadRoots(project)) {
      let bytes;
      try {
        bytes = engine === 'ZIP' ? (await nativeTools.readVerifiedArchiveMembers({
          gameDir, workDir: path.join(project.workspaceDir, 'record-evidence'),
          sourceView: { container: { file: carrier, format: 'zip' }, archiveHash: carrierHash }, files: [member],
        })).get(member) : await readFile(await checkedAdapterPath(gameDir, member));
      } catch { continue; }
      if (!bytes || sha256(bytes) !== origin.resourceHash) continue;
      const input = { bytes, file: member, carrier, carrierHash, engine, projectId: project.id };
      const reader = createRecordSourceReader(input), evidence = reader?.readEvidence(sourceContext);
      if (evidence !== undefined) return { input, shapeHash: reader.shapeHash, evidence };
    }
  }

  async function readRecordEvidence(project, unit) {
    return (await openVoiceRecord(project, unit))?.evidence;
  }

  function roleFields(evidence, kind) {
    if (evidence === undefined) return [];
    const usable = value => typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' && Boolean(value.trim());
    if (kind === 'table') return evidence.filter(({ value }) => usable(value))
      .map(({ header, value }) => ({ kind: 'column', key: header, value }));
    const fields = [], pending = [['', evidence]];
    while (pending.length) {
      const [key, value] = pending.pop();
      if (key && usable(value)) fields.push({ kind: 'pointer', key, value });
      if (value && typeof value === 'object') for (const [field, child] of Object.entries(value).reverse()) {
        pending.push([`${key}/${field.replaceAll('~', '~0').replaceAll('/', '~1')}`, child]);
      }
    }
    return fields;
  }

  const voiceConflict = message => Object.assign(new Error(message), { code: 'VOICE_MEMORY_CONFLICT' });
  const invalidRoleFields = () => voiceConflict('请选择当前记录中已核实的角色列或字段');
  const changedVoiceRecord = () => voiceConflict('当前记录依据已变化，请重新选择原句');
  const voiceRecordKinds = new Set(['table-display', 'text', 'dialogue']);

  async function prepareRecordRoleMap(project, claim) {
    const unit = typeof claim?.unitId === 'string' ? store.unit(project.id, claim.unitId) : undefined;
    if (!voiceRecordKinds.has(unit?.kind)) throw invalidRoleFields();
    if (claim.expectedUnitRevision !== undefined && claim.expectedUnitRevision !== unit.revision) throw changedVoiceRecord();
    const record = await openVoiceRecord(project, unit);
    if (!record) throw changedVoiceRecord();
    const { input, shapeHash, evidence } = record;
    const { carrier, carrierHash, file: member } = input;
    const fields = roleFields(evidence, unit.context.sourceContext.recordLocator.kind);
    const selectors = Object.entries(claim.roles ?? {});
    if (!selectors.some(([role]) => role === 'speaker')) throw invalidRoleFields();
    const roles = Object.fromEntries(selectors.map(([role, selected]) => {
      if (!['speaker', 'addressee', 'block', 'branch'].includes(role) || !selected || Object.keys(selected).length !== 1) throw invalidRoleFields();
      const field = fields.find(({ kind, key }) => selected[kind] === key);
      if (!field) throw invalidRoleFields();
      return [role, { [field.kind]: field.key }];
    }));
    const map = { version: 1, projectId: project.id, carrier, carrierHash, member, shapeHash, roles, anchorUnitId: unit.id,
      confirmation: { kind: 'human', actor: 'human:local', source: 'workbench' } };
    const reader = createRecordSourceReader({ ...input, roleMaps: [map] });
    const snapshot = textSnapshot(project.id), records = [];
    for (const row of snapshot.units) {
      const context = row.context?.sourceContext, locator = confirmedSourceFact(context, 'recordLocator');
      if (!locator || locator.locator.carrier !== carrier || locator.locator.carrierHash !== carrierHash || locator.locator.member !== member
        || !voiceRecordKinds.has(row.kind) || !row.context.adaptationLocator) continue;
      const projected = reader.contextFor({ locator: row.context.adaptationLocator, source: voiceSourceText(row) });
      if (projected?.facts.recordLocator?.proofHash === locator.proofHash && confirmedSourceFact(projected, 'speaker')) {
        records.push([row.id, { sourceHash: row.sourceHash, locatorProof: locator.proofHash, context: projected }]);
      }
    }
    const bindings = Object.fromEntries(records);
    if (!Object.hasOwn(bindings, unit.id)) throw invalidRoleFields();
    return { map: { ...map, records: bindings }, unit, structureVersion: snapshot.structureVersion };
  }

  function voiceMemoryView(project, targetLanguage) {
    const partition = readVoiceMemory(project, targetLanguage);
    return clone({ ...partition, targetLanguage, roleMaps: partition.roleMaps.map(({ records: _records, ...map }) => map) });
  }

  const api = {
    async readVoiceMemory({ projectId, targetLanguage }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      await refreshProjectVoice(projectId, targetLanguage, { includeCandidates: true });
      return voiceMemoryView(requiredProject(projectId), targetLanguage);
    },
    async readVoiceSource({ projectId, unitId, targetLanguage }) {
      const project = availableProject(projectId), unit = store.unit(projectId, unitId);
      if (!unit) return undefined;
      targetLanguage ??= voiceLanguage(project);
      const picked = describeVoiceSource(project, unit, targetLanguage), context = unit.context?.sourceContext;
      if (!voiceRecordKinds.has(unit.kind) || !confirmedSourceFact(context, 'recordLocator')) return picked;
      const record = await openVoiceRecord(project, unit);
      const { roleMaps } = readVoiceMemory(project, targetLanguage), map = recordVoiceMap(roleMaps, unit);
      const fresh = record !== undefined;
      const roleMap = map && { id: map.id, revision: map.revision, roles: map.roles,
        state: fresh && voiceSourceContext(unit, roleMaps) !== context ? 'confirmed' : 'stale' };
      return { ...picked, ...(!fresh ? { speaker: undefined, addressee: undefined, scopes: { speaker: [], relationship: [] } } : {}),
        record: { carrier: context.origin.carrier, member: context.origin.member, fresh,
          fields: roleFields(record?.evidence, context.recordLocator.kind), ...(roleMap ? { roleMap } : {}) } };
    },
    async readVoiceEvidence({ projectId, targetLanguage, cardId, evidenceIndex = 0 }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      const card = readVoiceMemory(project, targetLanguage).cards.find(item => item.id === cardId);
      const evidence = card?.evidence[evidenceIndex];
      if (!evidence) return undefined;
      const unit = store.unit(projectId, evidence.unitId);
      const fresh = await voiceSourceFresh(project, unit, { openRecord: true });
      const current = requiredProject(projectId);
      const unchanged = readVoiceMemory(current, targetLanguage).cards.find(item => item.id === cardId)?.revision === card.revision;
      return { evidence: clone(evidence), fresh: fresh && unchanged && voiceEvidenceFresh(current,
        { cardId, evidenceIndex, targetLanguage }, voiceUnitOptions(projectId, targetLanguage)) };
    },
    async changeVoiceMemory({ projectId, targetLanguage, expectedRevision, action, cardId, claim }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      const partition = readVoiceMemory(project, targetLanguage);
      const prior = partition.cards.find(card => card.id === cardId);
      const evidence = action === 'revoke' ? [] : claim?.bindings ?? claim?.evidence ?? prior?.evidence ?? [];
      const unitIds = Array.isArray(evidence) ? evidence.flatMap(item => typeof item?.unitId === 'string' ? [item.unitId] : []) : [];
      const verifiedRoleMap = action === 'confirmRoleMap' ? await prepareRecordRoleMap(project, claim) : undefined;
      const checked = unitIds.length ? await verifyVoiceUnits(project, unitIds, { openRecord: true }) : new Map();
      const result = store.transaction(projectId, () => {
        const current = availableProject(projectId);
        if (verifiedRoleMap && (store.unit(projectId, verifiedRoleMap.unit.id)?.revision !== verifiedRoleMap.unit.revision
          || textSnapshot(projectId).structureVersion !== verifiedRoleMap.structureVersion)) throw changedVoiceRecord();
        const unitOptions = voiceUnitOptions(projectId, targetLanguage);
        const voiceMemory = changeVoiceMemory(current, { targetLanguage, expectedRevision, action, cardId, claim, actor: 'human:local' },
          { ...unitOptions, verifiedRoleMap: verifiedRoleMap?.map, verifyEvidence: unit => {
            const result = checked.get(unit.id);
            return result?.fresh && unit.revision === result.unit.revision && unit.sourceHash === result.unit.sourceHash
              && sha256(voiceContext(unit)) === sha256(voiceContext(result.unit));
          } });
        const next = verifiedRoleMap ? refreshVoiceMemory({ ...current, voiceMemory }, unitOptions) : voiceMemory;
        return voiceMemoryView(updateProject(projectId, { voiceMemory: next }), targetLanguage);
      });
      wake();
      return result;
    },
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
      if (pointer && (['scene', 'consistency', 'resolve', 'commit'].includes(pointer.phase) && (!pointer.sceneProgress || !pointer.progress || project.status !== 'running')
        || pointer.committedAt && (!pointer.sceneProgress || !pointer.progress))) {
        saveReviewProgress(projectId, await loadRound(projectId), pointer.phase !== 'committed');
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
    async readRecordEvidence({ projectId, unitId }) {
      return readRecordEvidence(availableProject(projectId), store.unit(projectId, unitId));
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
        const round = await loadRound(projectId);
        if (requiredProject(projectId).textRound?.path !== pointer.path || requiredProject(projectId).textRound?.id !== round.id) return { total: 0, units: [], sceneReview: { state: 'changed', committed: false } };
        if (!round.format) return { total: 0, units: [], sceneReview: { state: 'none', committed: false } };
        const committed = Boolean(pointer.committedAt ?? round.committedAt);
        const tasks = store.tasks(projectId, { reviewRoundId: round.id, sceneResultsOnly: true });
        const query = search.toLowerCase();
        const units = sceneReviewView(round, tasks, !committed && textSnapshot(projectId).units, project.nameGlossary, voiceSelector(projectId, round.targetLanguage),
          { project, openIssueIds: () => issueUnitIds(openUnitIssues(projectId)) }).units.filter(unit => !query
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
        textRequestBudget: normalizeTextRequestBudget(input.textRequestBudget ?? settings.textRequestBudget, { auto: true }) };
      const persistConnection = async (incoming, previous) => {
        const result = { baseUrl: normalizeBaseUrl(incoming?.baseUrl), model: String(incoming?.model ?? '').trim(), ...reasoningPreference(incoming), ...connectionCapacity(incoming) };
        if (incoming?.protocol !== undefined && !MODEL_CONNECTION_PROTOCOLS.includes(incoming.protocol)) throw new Error('模型 API 协议不受支持');
        const protocol = resolveConnectionProtocol({ ...result, protocol: incoming?.protocol });
        if (incoming?.protocol || protocol === 'anthropic') result.protocol = protocol;
        if (typeof incoming?.presetId === 'string' && incoming.presetId.trim()) result.presetId = incoming.presetId.trim();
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
        } else if (previous?.keyCipher && sameModelOrigin(result.baseUrl, previous.baseUrl)) result.keyCipher = previous.keyCipher;
        return result;
      };
      next.connection = await persistConnection(input.connection, settings.connection);
      next.roles = {};
      for (const role of roles) next.roles[role] = { useShared: input.roles?.[role]?.useShared !== false, connection: await persistConnection(input.roles?.[role]?.connection ?? defaultConnection(), settings.roles[role].connection) };
      next.pauseOnLocalFailure = Boolean(input.pauseOnLocalFailure);
      next.processImages = Boolean(input.processImages);
      next.proofreading = input.proofreading !== false;
      next.translationStyle = normalizeTranslationStyle(input.translationStyle ?? settings.translationStyle) ?? '';
      next.targetLanguage = input.targetLanguage?.trim() || defaultTargetLanguage;
      next.fontPath = typeof input.fontPath === 'string' ? input.fontPath : '';
      settings = next; configureRequestSlots(settings.concurrency); store.put('settings', settings); emit(); wake(); return publicSettings(settings);
    },
    async listModels({ role = 'shared', ...input } = {}) {
      if (role !== 'shared' && !roles.includes(role)) return { ok: false, message: '模型连接角色无效' };
      return listModelsForConnection(input, role === 'shared' ? settings.connection : configuredConnection(role), secrets);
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
        const note = result.reasoningFallback === 'low' ? '已自动切换为最低推理模式'
          : result.reasoningFallback === 'legacy-enabled' ? '已自动切换为兼容推理模式'
          : result.reasoningFallback === 'omit' ? '接口拒绝了推理参数，已改用模型默认设置' : undefined;
        return { ok: true, message: wire ? '接口连接与短文字交稿测试通过' : '接口连接与基础返回测试通过', ...(note && { note }) };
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
    async startProject({ projectId, mode, retryAdaptation = false, allowTextBudgetIncrease = [] }) {
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      let project = availableProject(projectId);
      const requestedWindow = project.runConfig?.windowId;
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
      while (requiredProject(projectId).runConfig?.windowId === requestedWindow
          && ([...active.values()].some(job => job.projectId === projectId) || building.has(projectId))) await new Promise(resolve => setTimeout(resolve, 10));
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      if (requiredProject(projectId).runConfig?.windowId !== requestedWindow) return detail(projectId);
      assertReviewRoundIdentity(requiredProject(projectId), () => store.tasks(projectId));
      if ((!project.adaptationDeferred && project.adaptationRequest?.kind === 'incremental-recheck')
          || (retryAdaptation && project.adaptationRequest && (project.runConfig?.extractionOnly || !configuredConnection('translation').model || !store.counts(projectId).total))) {
        const technical = clone(configuredConnection('technical'));
        await connectionFor('technical', technical);
        updateProject(projectId, { status: 'running', stage: '正在提取文字', lastError: undefined,
          runConfig: { extractionOnly: true, targetLanguage: settings.targetLanguage, textRequestBudget: project.runConfig?.textRequestBudget, connections: { technical } } });
        await plan(projectId); wake(); return detail(projectId);
      }
      const reviewOnly = ['proofreading', 'review-issues'].includes(mode);
      const proofreading = reviewOnly || (mode !== 'translation' && settings.proofreading);
      if (!reviewOnly) await connectionFor('translation');
      if (proofreading || mode === 'repair') await connectionFor('proofreading');
      if (project.adaptationRequest && !project.adaptationDeferred) await connectionFor('technical');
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
      const started = store.transaction(projectId, () => {
        const previous = requiredProject(projectId);
        if (previous.status === 'running' || previous.runConfig?.windowId !== requestedWindow) return false;
        assertReviewRoundIdentity(previous, () => store.tasks(projectId));
        const windowId = randomUUID();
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
        for (const task of store.tasks(projectId, { statuses: ['skipped', 'failed', 'paused', 'queued', 'stale'] })) {
          if (resuming && mode !== 'repair' && !languageChanged && task.status === 'skipped') {
            const connectionRole = task.role === 'proofreading' ? 'translation' : task.role;
            const selected = settings.roles[connectionRole]?.useShared ? settings.connection : settings.roles[connectionRole]?.connection;
            const sameConnection = sha256([task.connection?.baseUrl, task.connection?.model, task.connection?.keyCipher, ...modelConnectionIdentityFields(task.connection)])
              === sha256([selected?.baseUrl, selected?.model, selected?.keyCipher, ...modelConnectionIdentityFields(selected)]);
            if (sameConnection && (task.reviewRoundId || task.unitIds.every(id => store.unit(projectId, id)?.status !== 'pending'))) continue;
          }
          store.putTask(projectId, { ...clearTextRecovery(task), textRecoveryWindowId: windowId,
            status: ['glossary', 'glossary-repair'].includes(task.kind) ? 'cancelled' : 'paused' });
        }
        updateProject(projectId, { status: 'running', stage: { all: '翻译与校对', translation: '翻译', proofreading: '校对', 'review-issues': '定向重审疑点', repair: '定向补漏' }[mode], lastError: undefined, targetLanguage: settings.targetLanguage,
          semanticPreparation: languageChanged ? undefined : project.semanticPreparation,
          textRound: resuming ? previous.textRound : undefined,
          nameGlossary: glossary, runConfig: { windowId, runId: resuming ? project.runConfig?.runId ?? randomUUID() : randomUUID(),
            reviewRoundId: resuming ? previous.textRound?.id ?? null : null, mode, ...(scopeUnitIds ? { scopeUnitIds } : {}), targetLanguage: settings.targetLanguage, translationStyle: settings.translationStyle || '', proofreading, processImages: settings.processImages,
            lowRiskMenuReviewPercent: mode === 'all' ? menuReviewPercent(resuming ? project.runConfig?.lowRiskMenuReviewPercent : settings.lowRiskMenuReviewPercent) : 0,
            textRequestBudget: runTextRequestBudget(settings.textRequestBudget, requiredProject(projectId).runConfig?.textRequestBudget, { allowIncrease: allowTextBudgetIncrease }), connections: Object.fromEntries(roles.map(role => [role, clone(configuredConnection(role))])) } });
        return true;
      });
      if (!started) return detail(projectId);
      textRecovery.delete(projectId); refusals.set(projectId, 0);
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
        versionCarryover.removeProject(projectId);
        store.removeProject(projectId);
        progressSnapshots.delete(projectId);
        fontCoverage.delete(projectId);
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
    ...versionCarryover.commands,
    saveText,
    setWolfExportDecision,
    exportPackage,
    importPackage,
    buildProject,
    // 按需清单：UI 点“查看完整清单”时才调用，构建路径的返回值里已经带了同一份报告。
    async completionReport({ projectId }) {
      const project = availableProject(projectId);
      const units = store.units(projectId);
      const glossary = project.nameGlossary?.entries
        ?? (units.length ? scanTerminology(units, undefined, project.targetLanguage ?? settings.targetLanguage).entries : []);
      const latest = store.latestBuild(projectId);
      const report = buildCompletionReport(units, { glossary, issues: store.all('issues', projectId), builds: latest ? [latest] : [] });
      const textUsage = store.textRequestUsage(projectId);
      textUsage.referenceEstimate = await loadReferenceEstimate(store.textRequestEntries(projectId), path.join(project.workspaceDir, 'requests'));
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
    cleanupProject,
    exportRelease,
    recordRuntimeObservation,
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
      projectSnapshots.clear(); textSnapshots.clear(); storyCache.clear(); roundCache.clear(); roundChecks.clear(); lockedNameScans.clear(); voiceResourceReads.clear();
      progressSnapshots.clear();
      fontCoverage.clear();
      reviewWrites.clear();
      nativeTools.release();
      versionCarryover.close();
      store.close();
    },
  };
  for (const method of ['buildProject', 'exportPackage', 'importPackage', 'exportRelease', 'scanRecollection', 'saveText', 'readRecordEvidence',
    'readVoiceMemory', 'readVoiceSource', 'readVoiceEvidence', 'changeVoiceMemory']) {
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
    if (!project.unavailable && project.voiceMemory) await refreshProjectVoice(project.id, undefined, { includeCandidates: true });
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
