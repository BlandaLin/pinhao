import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createStore } from './workspace-store.mjs';
import { createAdaptationBudget } from './adaptation-budget.mjs';
import { discoverAcceptedBatches } from './accepted-batches.mjs';
import { createLogStorageBudget } from './log-storage-budget.mjs';
import { ownsProjectWorkspace } from './project-layout.mjs';
import { sdkProvider, sharedCooldown } from './provider.mjs';
import { sha256 } from '../exchange/index.mjs';
import { removeArtifact } from './artifacts.mjs';
import { createRecollectionManager } from './recollection.mjs';
import { createRequestCooldown } from './request-recovery.mjs';
import { sceneReviewView } from './review-round.mjs';
import { loadTextRequestLedger } from './request-artifacts.mjs';
import { groupUnits, createRunScope } from './unit-grouping.mjs';
import { createButtonEquivalence } from './button-equivalence.mjs';
import { createServiceEditing } from './service-editing.mjs';
import { createServiceBuild } from './service-build.mjs';
import { now, createProjectState } from './service/project-state.mjs';
import {
  validateTextTranslation, isTextTask, pendingTranslation, automaticReview, reviewNeeded, createTextMaterial,
} from './service/text-material.mjs';
import { storageFailure, storageFailureMessage, createServiceIssues } from './service/failures.mjs';
import { assistanceProjection, createProjectViews } from './service/project-views.mjs';
import { publicSettings, defaultSettings, createServiceSettings } from './service/settings.mjs';
import { issueUnitIds, reviewConcernIds, createReviewPlanning } from './service/review-planning.mjs';
import { backfillNativeSyntax } from './service/source-evidence.mjs';
import { createProjectPreparation } from './service/project-preparation.mjs';
import { createProjectVoice } from './service/voice.mjs';
import { createTaskPlanning } from './service/task-planning.mjs';
import { createTextRequests } from './service/text-requests.mjs';
import { createTaskExecution } from './service/task-execution.mjs';
import { createAdaptationTasks } from './service/adaptation.mjs';
import { createImageTasks } from './service/image-tasks.mjs';
import { createSlotManager } from './service/slot-manager.mjs';
import { createRunControls } from './service/run-controls.mjs';
import { createNativeRuntime } from './service/native-runtime.mjs';

export { groupUnits, createRunScope, defaultSettings };

/** Persistent domain service. Filesystem and model transports are injected by the desktop host. */
export async function createService({ dataDir, worker, secrets, provider = sdkProvider, adaptationProvider, adapterLab, displayVerifier, formatCapabilities, coverageScanner, scriptTools, imageTools, recollectionTools, runtimeVerifier, recordRoleMapsFor, adaptationLimits = {}, defaultFontPath = '', defaultTargetLanguage = 'zh-Hans', deferCatalog = false, compactIssueDetails = false, onChanged = () => {} }) {
  if (!dataDir || typeof worker !== 'function') throw new Error('dataDir 和 worker 为必需参数');
  const technicalLimits = { maxHttpAttempts: adaptationLimits.maxHttpAttempts ?? null, maxWindows: adaptationLimits.maxWindows ?? null };
  for (const value of Object.values(technicalLimits)) if (value !== null && (!Number.isSafeInteger(value) || value < 1)) throw new Error('显式技术测试限额需要正整数');
  const enforceTechnicalLimits = Object.values(technicalLimits).some(value => value !== null);
  const adaptationWindowLimit = technicalLimits.maxWindows;
  await mkdir(dataDir, { recursive: true });
  const workspaceStore = createStore(dataDir);
  const lifecycle = { closing: false, closed: false };
  const streamId = randomUUID();
  let revision = 0;
  const emit = (scope = 'full', projectId) => {
    if (!lifecycle.closed) onChanged({ scope, ...(projectId ? { projectId } : {}), revision: ++revision });
  };
  const projectState = createProjectState({ workspaceStore, emit });
  const { store, textSnapshot, requiredProject, availableProject, projects, updateProject, commitUnit } = projectState;

  const diagnostics = await stat(path.join(dataDir, 'diagnostics.on')).then(info => info.isFile(), () => false);

  const planning = new Map();

  let scheduled = false;
  const slots = createSlotManager({ getLimit: () => getSettings().concurrency,
    isClosing: () => lifecycle.closing || lifecycle.closed, onChanged: () => emit('slots'), wake });
  const building = new Map();
  const preparing = new Map();
  const buildControllers = new Map();
  const operations = new Map();
  const cleaning = new Set();
  // Concurrent preflights share this generation until a control command revokes it.
  // Paid text and adaptation windows have their own durable identities.
  const startGenerations = new Map();
  function revokeStarts(projectId) {
    const generation = startGenerations.get(projectId);
    startGenerations.delete(projectId);
    generation?.controller.abort();
  }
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
  const errorMessage = (error) => {
    let message = error instanceof Error ? error.message : String(error);
    // Provider exceptions can echo request headers. A log never becomes a secret store.
    message = message.replace(/(?:Bearer\s+|sk-)[a-z0-9._-]+/ig, '[redacted]').replace(/(["']?(?:api.?key|authorization)["']?\s*[:=]\s*)[^,\n]+/ig, '$1[redacted]');
    for (const key of secretValues) if (key) message = message.split(key).join('[redacted]');
    return message.slice(0, 1800);
  };

  const connections = createServiceSettings({
    projectState, secrets, provider, defaultFontPath, defaultTargetLanguage, slots, secretValues, emit,
    errorMessage, wake,
  });
  const { getSettings, connectionFor } = connections;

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
  const nativeRuntime = createNativeRuntime({
    connections, projectState, dataDir, worker, adaptationProvider, adapterLab, displayVerifier,
    formatCapabilities, coverageScanner, scriptTools, imageTools, runtimeVerifier, logStorage,
  });
  const {
    applyNativeCatalog, nativeTools, getLab, loadScripts, loadImages,
    refreshVerificationCapabilities, workerCall,
  } = nativeRuntime;

  const issues = createServiceIssues({ projectState, connections, recoveryFor, emit, errorMessage });
  const { addIssue, resolveIssues } = issues;

  const views = createProjectViews({
    projectState, connections, nativeRuntime, compactIssueDetails, slots, building,
  });
  const { summary, projectContext, detail } = views;

  const recollection = createRecollectionManager({ projectFor: projectContext, worker: workerCall, connectionFor: () => connectionFor('technical'), onChanged: id => emit('project', id), tools: recollectionTools, diagnostics });
  const buttons = createButtonEquivalence({
    store: { unit: store.unit, revision: store.revision, tasks: store.tasks, putUnit: store.putUnit, transaction: store.transaction },
    getSettings, requiredProject, textSnapshot, commitUnit, pendingTranslation, validateTextTranslation,
  });
  const { buttonOptions } = buttons;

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
    await backfillNativeSyntax(project, store);
    const history = await loadTextRequestLedger(path.join(project.workspaceDir, 'requests'), { projectId: project.id });
    store.backfillTextRequests(project.id, history);
  }
  pauseInterruptedWork();
  const catalogController = new AbortController();
  const catalogReady = (async () => {
    try {
      const catalog = await workerCall('catalog', {}, catalogController.signal);
      if (lifecycle.closing || lifecycle.closed) return;
      applyNativeCatalog(catalog);
    } catch { /* Keep the host fallback when the worker cannot provide a catalog. */ }
    if (lifecycle.closing || lifecycle.closed) return;
    if (deferCatalog) emit('catalog');
  })();
  if (!deferCatalog) await catalogReady;

  const voice = createProjectVoice({ projectState, connections, nativeRuntime, lifecycle, cleaning, wake });
  const { refreshProjectVoice, voiceSelector, readRecordEvidence } = voice;

  const textMaterial = createTextMaterial({ projectState, connections, voice });

  const imageTasks = createImageTasks({
    projectState, connections, nativeRuntime, issues, lifecycle, emit, errorMessage,
  });

  const reviewPlanning = createReviewPlanning({
    projectState, connections, issues, buttons, voice, textMaterial,
    lifecycle, slots, textPausePending, errorMessage, wake, dispatchReady,
  });
  const { saveReviewProgress, loadRound, currentNameChecks, openUnitIssues } = reviewPlanning;

  const taskPlanning = createTaskPlanning({
    projectState, connections, issues, buttons, voice, textMaterial, imageTasks, reviewPlanning, planning,
    lifecycle, textPausePending, errorMessage, wake, dispatchReady,
  });
  const { plan } = taskPlanning;

  const textRequests = createTextRequests({
    projectState, connections, issues, buttons, voice, textMaterial, provider, diagnostics, slots,
    secretValues, cooldown, cooldownRemaining, recoveryFor, textPausePending, connectionKey, emit, errorMessage,
  });

  const preparation = createProjectPreparation({
    projectState, connections, nativeRuntime, issues, views, buttons, lifecycle, building, preparing, emit,
    errorMessage,
  });
  const { readProjectLcfMode, reopenWolfResources, prepareProject } = preparation;

  const adaptation = createAdaptationTasks({
    projectState, connections, nativeRuntime, issues, taskPlanning, preparation, recordRoleMapsFor,
    adaptationWindowLimit, diagnostics, lifecycle, slots, budgetFor, errorMessage, wake,
  });
  const { executeAdaptation } = adaptation;

  const { executeTask } = createTaskExecution({
    projectState, connections, issues, nativeRuntime, buttons, voice, textMaterial, textRequests,
    reviewPlanning, adaptation, imageTasks, lifecycle, slots, refusals,
    textPausePending, emit, errorMessage,
  });

  function wake() {
    if (scheduled || lifecycle.closing || lifecycle.closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      // Normal queued tasks retain admission priority; technical children fill only the spare slots.
      void pump().finally(slots.admitSurplus);
    });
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
    if (lifecycle.closed || lifecycle.closing || adaptationWakes.has(projectId)) return;
    const delay = adaptationDelays.get(projectId) ?? 2000;
    const timer = setTimeout(() => {
      adaptationWakes.delete(projectId);
      adaptationDelays.set(projectId, Math.min(30000, delay * 2));
      if (lifecycle.closed || lifecycle.closing || requiredProject(projectId).status !== 'running') { adaptationDelays.delete(projectId); return; }
      wake();
    }, delay);
    timer.unref?.();
    adaptationWakes.set(projectId, timer);
  }
  // Only a completed planning pass may expose automatic build work. Project updates
  // replace the snapshot, so a later run cannot inherit this permission.
  const plannedProjects = new WeakSet();
  let cooldownWake, wakeDeadline = Infinity;
  function cooldownRemaining(key) {
    return Math.max(cooldown.remaining(key), provider === sdkProvider ? sharedCooldown.remaining(key) : 0);
  }
  function coolingDown(task) {
    const remaining = cooldownRemaining(connections.cooldownKeyFor(task.role, task.connection));
    if (!remaining) return false;
    const deadline = Date.now() + Math.min(remaining, 2 ** 31 - 1);
    if (deadline < wakeDeadline) {
      clearTimeout(cooldownWake);
      wakeDeadline = deadline;
      cooldownWake = setTimeout(() => { wakeDeadline = Infinity; wake(); }, deadline - Date.now());
      cooldownWake.unref();
    }
    return true;
  }

  function dispatchReady() {
    if (slots.full || lifecycle.closing || lifecycle.closed) return;
    // Keep the cursor's catalog position even if its last project just paused or finished.
    slots.dispatchReady(store.ids('projects'), projectId => {
      try { return tryDispatchOne(projectId); }
      catch (error) { pausePlanning(projectId, error); return false; }
    });
  }

  function tryDispatchOne(projectId) {
    const project = requiredProject(projectId);
    if (project.status !== 'running' || textPausePending(projectId)) return false;
    const queued = store.tasks(projectId, { statuses: ['queued'] });
    const tasks = project.runConfig?.extractionOnly ? queued.filter(task => task.kind === 'adaptation') : queued;
    const lastLane = project.executionLanes?.lastServed;
    tasks.sort((left, right) => Number((left.kind === 'adaptation' ? 'technical' : 'text') === lastLane)
      - Number((right.kind === 'adaptation' ? 'technical' : 'text') === lastLane));
    for (const task of tasks) {
      if (isTextTask(task) && coolingDown(task)) continue;
      const slot = slots.tryAcquire(task, task.reviewPage && { queued: tasks, project, unitById: textSnapshot(projectId).context.unitById });
      if (!slot) continue;
      try {
        updateProject(projectId, { executionLanes: { ...requiredProject(projectId).executionLanes, lastServed: task.kind === 'adaptation' ? 'technical' : 'text' } });
        if (lifecycle.closing || lifecycle.closed || slot.signal.aborted || requiredProject(projectId).status !== 'running' || textPausePending(projectId)) {
          slot.release();
          return false;
        }
      } catch (error) {
        slot.release();
        throw error;
      }
      adaptationDelays.delete(projectId);
      void executeTask(task, slot.signal).catch((error) => {
        if (!lifecycle.closed) {
          const current = store.one('tasks', task.id) ?? task;
          store.putTask(projectId, { ...current, status: 'paused', error: errorMessage(error) });
          addIssue(projectId, 'execution', errorMessage(error), undefined, 'error'); updateProject(projectId, { status: 'paused', stage: '等待继续', lastError: errorMessage(error) });
        }
      }).finally(slot.release);
      return true;
    }
    if (tasks.length || slots.hasProject(projectId) || building.has(projectId)
        || planning.has(projectId) || !plannedProjects.has(project)) return false;
    return tryDispatchBuild(project);
  }

  function pausePlanning(projectId, error) {
    if (lifecycle.closing || lifecycle.closed) return;
    updateProject(projectId, { status: 'paused', stage: '制作进度已保存', lastError: errorMessage(error) });
    addIssue(projectId, 'planning', errorMessage(error), undefined, 'error');
    slots.cancelProject(projectId);
  }

  async function pumpProject(project) {
    const pendingPause = textPausePending(project.id);
    if (pendingPause) {
      if (!slots.hasProject(project.id)) {
        textRecovery.delete(project.id);
        updateProject(project.id, { status: 'paused', ...pendingPause });
      }
      return;
    }
    try { await plan(project.id); }
    catch (error) { pausePlanning(project.id, error); return; }
    if (lifecycle.closing) return;
    const current = requiredProject(project.id);
    if (current.status !== 'running' || textPausePending(project.id)) return;
    plannedProjects.add(current);
    dispatchReady();
  }

  async function pump() {
    if (lifecycle.closing || lifecycle.closed) return;
    await Promise.all(projects().filter(project => project.status === 'running').map(pumpProject));
  }

  function tryDispatchBuild(project) {
    if (project.adaptationRequest && !project.adaptationDeferred) { scheduleAdaptationWake(project.id); return false; }
    const mode = project.runConfig?.mode, inScope = createRunScope(project.runConfig?.scopeUnitIds);
    const proofreading = project.runConfig?.proofreading ?? getSettings().proofreading;
    const units = textSnapshot(project.id).units;
    const names = proofreading ? new Set(currentNameChecks(project, units, project.nameGlossary).map(check => check.unitId)) : new Set();
    const issues = proofreading ? reviewConcernIds(units, project.nameGlossary, openUnitIssues(project.id)) : new Set();
    const coverageOptions = proofreading ? buttonOptions(project) : undefined;
    const unfinished = units.some(unit => inScope(unit) && (automaticReview(mode) && pendingTranslation(unit)
      || proofreading && reviewNeeded(unit, mode, names, issues, coverageOptions)));
    if (unfinished) return false;
    const counts = store.counts(project.id);
    if (counts.total && counts.skipped === counts.total) {
      updateProject(project.id, { status: 'paused', stage: '文字任务待处理', lastError: '本轮文字任务均未取得有效返回。已保留基线，请检查模型后继续，或导出文字工作包。' });
      return false;
    }
    const slot = slots.tryAcquire({ id: `build:${project.id}`, projectId: project.id, kind: 'build' });
    if (!slot) return false;
    void api.buildProject({ projectId: project.id, signal: slot.signal }).catch((error) => {
      if (!lifecycle.closed && !/^WOLF_/.test(error.code)) { addIssue(project.id, 'build', errorMessage(error), undefined, 'error'); updateProject(project.id, { status: error.repairQueued ? 'running' : 'paused', stage: error.repairQueued ? '技术 Agent 正在修复构建' : '构建待处理', lastError: errorMessage(error) }); }
    }).finally(slot.release);
    return true;
  }

  const runControls = createRunControls({
    projectState, connections, nativeRuntime, issues, views, reviewPlanning, taskPlanning, adaptation,
    preparation, planning, slots, building, preparing, buildControllers, operations, cleaning, refusals,
    textRecovery, assertAdaptationAllowance, recollection, wake, clearAdaptationWake,
    revokeStarts, emit,
  });

  const { discardArtifact, buildProject, cleanupProject, exportRelease, recordRuntimeObservation, fontCoverage } = createServiceBuild({
    store: { units: store.units, unit: store.unit, unitVersion: store.unitVersion, unitChangesSince: store.unitChangesSince,
      all: store.all, one: store.one, put: store.put, transaction: store.transaction, removeBuild: store.removeBuild },
    getSettings, getNativeRevision: () => nativeRuntime.revision,
    requiredProject, availableProject, updateProject, readProjectLcfMode, building, buildControllers, cleaning,
    isPreparing: id => preparing.has(id), hasActiveJobs: slots.hasProject,
    retryBuild: input => api.buildProject(input),
    workerCall, getLab, loadScripts, loadImages, materializeSource: nativeTools.materializeSource, runtimeVerifier,
    validateTextTranslation, assistanceProjection, storageFailure, storageFailureMessage,
    addIssue, resolveIssues, errorMessage, now, emit,
  });
  const { saveText, setWolfExportDecision, exportPackage, importPackage, versionCarryover } = createServiceEditing({
    dataDir, store, isBusy: id => preparing.has(id) || building.has(id) || cleaning.has(id),
    getSettings, availableProject, requiredProject, getCachedTextSnapshot: projectState.getCachedTextSnapshot, textSnapshot,
    buttonOptions, validateTextTranslation, commitUnit, updateProject, workerCall, discardArtifact,
    addIssue, resolveIssues, now, emit, wake,
  });

  const api = {
    ...voice.commands,

    async setAssistEnabled({ projectId, enabled }) {
      requiredProject(projectId);
      if (typeof enabled !== 'boolean') throw new Error('请选择开启或关闭实时辅助');
      updateProject(projectId, { assistEnabled: enabled });
      return detail(projectId);
    },
    async setWorkspaceExecution({ projectId, granted }) {
      const project = requiredProject(projectId);
      if (typeof granted !== 'boolean') throw new Error('请选择允许或撤销本地技术脚本执行');
      if (!granted && (project.status === 'running' || slots.hasProject(projectId))) throw new Error('请先暂停项目，等待技术脚本结束后撤销授权');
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
    async snapshot() { return { changeCursor: { streamId, revision }, projects: projects().map(summary), settings: publicSettings(getSettings()), engines: nativeRuntime.engines }; },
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
        inFlight: slots.projectTasks(project.id).length });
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
      if (lifecycle.closing || lifecycle.closed) throw new Error('工作台正在关闭');
      const project = await store.reconnectProject({ workspaceDir });
      const id = project.id;
      if (preparing.has(id) || building.has(id) || cleaning.has(id) || slots.hasProject(id) || [...operations.values()].some(job => job.projectId === id)) throw new Error('该工程正在处理中，请暂停后重新打开');
      projectState.invalidateSnapshots(id);
      views.forgetProject(id);
      pauseInterruptedWork(id);
      await backfillTextEvidence(requiredProject(id));
      await readProjectLcfMode(requiredProject(id));
      await reopenWolfResources(requiredProject(id));
      emit('catalog');
      return detail(id);
    },
    async beginProject(input) {
      return new Promise((resolve, reject) => { void prepareProject(input, undefined, resolve).catch(reject); });
    },
    ...connections.commands,
    ...runControls,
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
        views.forgetProject(projectId);
        fontCoverage.delete(projectId);
        if (removeWorkspace && !containsOutput) {
          const result = await removeArtifact(project.workspaceDir, path.dirname(project.workspaceDir), { protectSaves: true });
          if (!result.removed) retained.add(project.workspaceDir);
        } else retained.add(project.workspaceDir);
        projectState.forgetProject(projectId);
        reviewPlanning.forgetProject(projectId);
        refusals.delete(projectId); emit('catalog');
        return { deleted: true, retainedPaths: [...retained] };
      } finally { cleaning.delete(projectId); }
    },
    ...versionCarryover.commands,
    saveText,
    setWolfExportDecision,
    exportPackage,
    importPackage,
    buildProject,
    ...views.commands,
    cleanupProject,
    exportRelease,
    recordRuntimeObservation,
    async close() {
      if (lifecycle.closed) return;
      lifecycle.closing = true;
      for (const projectId of startGenerations.keys()) revokeStarts(projectId);
      textRecovery.clear();
      clearAdaptationWakes();
      clearTimeout(cooldownWake);
      catalogController.abort();
      await catalogReady;
      recollection.close();
      for (const project of projects()) if (project.status === 'running') updateProject(project.id, { status: 'paused', stage: '等待继续' });
      slots.cancelAll();
      for (const job of preparing.values()) job.controller.abort();
      for (const controller of buildControllers.values()) controller.abort();
      if (nativeRuntime.loadedLab) await (await nativeRuntime.loadedLab)?.closeExecution?.();
      await worker.closeExecution?.();
      // Wait for transports to finish their cancellation handlers before closing SQLite.
      const deadline = Date.now() + 5000;
      while ((slots.count || building.size || preparing.size || operations.size) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      await Promise.allSettled([...planning.values()]);
      lifecycle.closed = true;
      projectState.clear();
      reviewPlanning.clear();
      voice.clear();
      views.clear();
      fontCoverage.clear();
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
  for (const method of ['startProject', 'continueAvailableText', 'retryAdaptation']) {
    api[method] = async input => {
      const { projectId } = input;
      if (lifecycle.closing) throw new Error('工作台正在关闭');
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后开始');
      // Register before the catalog wait so every overlapping start can be revoked.
      let generation = startGenerations.get(projectId);
      if (!generation) {
        generation = { controller: new AbortController(), pending: 0 };
        startGenerations.set(projectId, generation);
      }
      generation.pending++;
      const { signal } = generation.controller;
      try {
        if (deferCatalog) await catalogReady;
        signal.throwIfAborted();
        return await runControls[method](input, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        // Pause/cancel can return current detail. Close/delete may have released SQLite.
        if (lifecycle.closing || cleaning.has(projectId) || !store.one('projects', projectId)) throw signal.reason;
        return detail(projectId);
      } finally {
        if (--generation.pending === 0 && startGenerations.get(projectId) === generation) startGenerations.delete(projectId);
      }
    };
  }
  if (deferCatalog) for (const method of ['createProject', 'beginProject', 'buildProject']) {
    const execute = api[method];
    api[method] = async input => {
      await catalogReady;
      if (lifecycle.closing || lifecycle.closed) throw new Error('工作台正在关闭');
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
    if (task) {
      // Startup recovery runs serially before the service accepts commands.
      const slot = slots.tryAcquire(task);
      if (!slot) throw new Error('无法为技术成果恢复取得任务名额');
      try { await executeAdaptation({ ...task, reconciliationOnly: true }, slot.signal); }
      finally { slot.release(); }
    }
  }
  return api;
}
