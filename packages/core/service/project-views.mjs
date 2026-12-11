import path from 'node:path';
import { scanTerminology } from '../glossary.mjs';
import { lcfFamily, lcfFields, hasLcfSupplements } from '../lcf-version.mjs';
import { estimateProgress, hasStalledTask, progressLine } from '../progress.mjs';
import { buildCompletionReport, completionReportText } from '../completion-report.mjs';
import { loadReferenceEstimate } from '../reference-pricing.mjs';
import { languageReviewStage } from './project-preparation.mjs';

export const assistanceProjection = (project, installation) => {
  const capability = project.inventory?.capabilities;
  if (!installation) return typeof capability?.assist === 'boolean'
    ? { supported: capability.assist, modes: capability.assistModes ?? [], detail: capability.assistDetail } : undefined;
  if (['disabled', 'install_failed'].includes(installation.status) && typeof capability?.assist === 'boolean') {
    return { ...installation, supported: capability.assist, modes: capability.assist ? capability.assistModes ?? [] : [] };
  }
  return installation;
};

export function createProjectViews({
  projectState, connections, nativeRuntime, compactIssueDetails, slots, building,
}) {
  const { store, requiredProject, availableProject } = projectState;
  const { getSettings } = connections;
  const { adaptationRetryContext } = nativeRuntime;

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
  const progressSnapshot = id => {
    const version = store.unitVersion(id);
    const cached = progressSnapshots.get(id);
    if (cached?.version === version) return cached;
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
    const snapshot = { version, units, positions };
    progressSnapshots.set(id, snapshot);
    return snapshot;
  };
  // skipped 在两个模块里口径相反（progress 算进 done，完整清单单列），模块本身不改，只在文本层补一句说明。
  const progressText = progress => {
    const line = progressLine(progress), skipped = progress?.phases?.skipped ?? 0;
    return skipped ? `${line} · 其中 ${skipped} 条已跳过` : line;
  };
  const progressFor = (project, tasks, taskStats) => {
    const snapshot = progressSnapshot(project.id);
    const now = Date.now();
    const phase = project.textRound?.phase, runMode = project.runConfig?.mode;
    const proofreadingEnabled = project.runConfig?.proofreading ?? getSettings().proofreading;
    // taskStats has stable identity until the store invalidates its task projection.
    const inputs = [taskStats, phase, project.status, runMode, proofreadingEnabled, hasStalledTask(taskStats, now)];
    if (!snapshot.inputs || inputs.some((value, index) => value !== snapshot.inputs[index])) {
      const estimated = estimateProgress(snapshot.units, tasks, { now, taskStats, phase,
        projectStatus: project.status, runMode, proofreadingEnabled });
      snapshot.estimate = { ...estimated, partial: false, line: progressText(estimated) };
      snapshot.inputs = inputs;
    }
    const result = structuredClone(snapshot.estimate);
    if (result.etaAt !== null) result.etaAt = new Date(now + result.etaMs).toISOString();
    return result;
  };
  // 运行态投影：技术适配作业与翻译/校对任务合并成同一个形状，界面只读这一份，不再各自拼装。
  const runtimeFor = (project, tasks, { summaryOnly = false } = {}) => {
    const list = tasks ?? [];
    const { counts } = store.taskStats(project.id);
    const runtime = { active: slots.count, limit: getSettings().concurrency,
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
    const taskStats = store.taskStats(id);
    const laneCounts = taskStats.lanes;
    const progress = progressFor(project, taskView?.tasks ?? taskRecords, taskStats);
    const assistance = assistanceProjection(project, builds.at(-1)?.assistance);
    const adaptation = project.adaptationProgress?.blocked && project.adaptationRequest?.retryContext !== adaptationRetryContext(project)
      ? { ...project.adaptationProgress, blocked: false, retryable: true, retryContextChanged: true } : project.adaptationProgress;
    return { ...summary(project), assistEnabled: project.assistEnabled !== false, runtime: runtimeFor(project, taskView?.tasks ?? taskRecords, { summaryOnly }),
      reviewCoverage: store.counts(id, { reviewCoverage: true }).reviewCoverage,
      ...(project.wolfNative ? { sourceFingerprint: project.sourceFingerprint } : {}),
      ...(project.runConfig?.textRequestBudget ? { textRequestBudget: project.runConfig.textRequestBudget } : {}),
      ...(() => {
        const awaiting = store.textRequestAwaiting(id).map(entry => entry.requestId);
        return awaiting.length ? { awaitingTextRequests: awaiting } : {};
      })(),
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

  const commands = {
    // 按需清单：UI 点“查看完整清单”时才调用，构建路径的返回值里已经带了同一份报告。
    async completionReport({ projectId }) {
      const project = availableProject(projectId);
      const units = store.units(projectId);
      const glossary = project.nameGlossary?.entries
        ?? (units.length ? scanTerminology(units, undefined, project.targetLanguage ?? getSettings().targetLanguage).entries : []);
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
  };

  return { summary, projectContext, detail, commands,
    forgetProject: id => progressSnapshots.delete(id),
    clear: () => progressSnapshots.clear(),
  };
}
