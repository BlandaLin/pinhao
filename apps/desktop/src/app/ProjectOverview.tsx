import { tr, uiMessage, uiLocale } from "../../shared/ui-language.js";
import {
  BookOpenText,
  CircleAlert,
  FolderOpen,
  Gamepad2,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  Trash2,
} from "lucide-react";
import type { EngineCapability, ProjectDetail, ProjectImport, ProjectSummary, TextRequestBudget } from "../../../../packages/contracts/index";
import { api, errorMessage } from "../api";
import { Button, Heading, Status } from "../components";
import type { WolfLocation } from "../WolfEncodingIssues";
import {
  NameCheckSummary,
  ResourceCoverageSummary,
  TechnicalPublicationStatus,
  ProgressPanel,
  readProgress,
  sceneReviewProgressLabel,
} from "../status";
import EngineLabel from "../EngineLabel";
import { canCheckOmissions, primaryProjectAction, requestProjectWork, technicalNeeds, textResumeOptions } from "../technical-action";
import type { Action } from "./action";
import { stageLabels, type Page } from "./navigation";
import { LcfVersion } from "./LcfVersion";
import { ProjectVersionCarryover } from "./ProjectVersionCarryover";

const taskStatuses: Record<string, string> = {
  queued: tr("待执行"),
  pending: tr("待执行"),
  running: tr("处理中"),
  done: tr("完成"),
  completed: tr("完成"),
  succeeded: tr("完成"),
  failed: tr("失败"),
  paused: tr("暂停"),
  cancelled: tr("已暂停"),
  skipped: tr("待重试"),
  stale: tr("待重新处理"),
};
const adaptationStops: Record<string, string> = {
  "output-truncated": tr("模型的本次回复达到长度上限，已完成的结果和进度已保存。"),
  length: tr("模型的本次回复达到长度上限，已完成的结果和进度已保存。"),
  "no-progress": tr("连续尝试后，部分游戏文件仍未通过检查。"),
  "repair-limit": tr("本轮已达到自动重试次数上限，已完成的结果和进度已保存。"),
  "step-limit": tr("本轮已达到处理步数上限，剩余文字可继续提取。"),
  "request-timeout": tr("本轮模型请求超时，当前进度已保存"),
  timeout: tr("本轮模型请求超时，当前进度已保存"),
  "pending-resources": tr("部分游戏文件仍需处理，已提取的文字已保存。"),
  "model-finished": tr("模型已结束本次处理，剩余文字可继续提取。"),
  cancelled: tr("文字提取已暂停，当前进度已保存。"),
  verified: tr("文字已通过检查并加入工作台。"),
  error: tr("部分游戏文件处理出错，可展开查看具体原因。"),
};

export default function ProjectOverview({
  project, registeredProjects, textRequestBudget, engine, active, busy, action, setPage, importProject, onDelete, onRequestExecution,
}: {
  project: ProjectDetail;
  registeredProjects: ProjectSummary[];
  textRequestBudget?: TextRequestBudget;
  engine?: EngineCapability;
  active: boolean;
  busy: string;
  action: Action;
  setPage: (page: Page, location?: WolfLocation) => void;
  importProject: (input: ProjectImport) => Promise<void>;
  onDelete: () => void;
  onRequestExecution: () => void;
}) {
  const progress = readProgress(project);
  const resumeOptions = textResumeOptions(project, textRequestBudget);
  const reviewing = Boolean(progress?.review && !progress.finished);
  const adaptation = project.adaptation;
  const primaryAction = primaryProjectAction(project);
  const hostVerificationBlocked = project.adaptationPending &&
    (adaptation?.stopReasonCode === "HOST_VERIFICATION_BLOCKED" || Boolean(technicalNeeds(project).length));
  const adaptationBlocked = project.adaptationPending &&
    (adaptation?.blocked || adaptation?.retryable === false && !adaptation.continuationNeeded);
  const continueAvailable = project.adaptationPending && project.canContinueAvailableText && project.total > 0;
  const retryReady = project.adaptationPending && adaptation?.retryContextChanged;
  const adaptationPaused = project.adaptationPending && adaptation?.status === "cancelled";
  const stopReason = adaptation?.reason || adaptationStops[adaptation?.stopReason ?? ""] || adaptation?.stopReason || adaptation?.error || project.lastError ||
    (adaptationBlocked ? tr("当前技术处理缺少继续所需的条件，已有候选与证据已保存。") : "");
  const productionStopReason = project.adaptationPending ? stopReason : project.lastError;
  const pauseSummary = hostVerificationBlocked ? tr("当前程序尚不能完成这些资源的回写验证，候选和证据已保存。") : adaptationStops[adaptation?.stopReasonCode ?? adaptation?.stopReason ?? ""] ||
    tr("部分游戏文件仍需处理，当前进度已保存。");
  const adaptationAction = primaryAction === "settings" ? tr("检查模型设置") : primaryAction === "blocked" ? tr("需要补充条件") : adaptation?.continuationNeeded || retryReady ? tr("继续提取文字") : adaptation?.retryable || adaptation?.status === "needs-review" ? tr("重试文字提取") : tr("继续提取文字");

  return (
    <>
      <Heading
        title={project.name}
        description={tr("查看制作进度，继续或暂停任务。")}
      >
        <Status value={project.status} />
        <Button
          variant="danger"
          disabled={Boolean(busy)}
          onClick={onDelete}
        >
          <Trash2 size={16} />
          {tr("删除项目")}
        </Button>
      </Heading>
      <section className="overview-hero">
        <div className="hero-content">
          <span className="tag gold">
            <EngineLabel engine={project.engine} label={engine?.name} />
          </span>
          <h2>{active && <LoaderCircle size={23} className="spin" aria-hidden="true" />}{uiMessage(stageLabels[project.stage] || project.stage)}</h2>
          {reviewing && <ProgressPanel progress={progress} compact />}
          <p>
            {project.lcfSelectionRequired
              ? project.lcfNeedsNewProject ? tr("请选择游戏版本，另建工程核对提取结果。") : tr("请选择与游戏一致的版本，再提取文字。")
              : project.status === "ready" && project.stage === "已找到多语言文字表"
              ? tr("点击“继续提取文字”，让技术助手检查游戏使用哪种语言，再提取对应文字。")
              : active
              ? tr("正在制作，进度自动保存。")
              : project.status === "paused"
                ? project.adaptationPending
                  ? tr("提取已暂停。点击继续处理剩余文件。")
                  : tr("成果已保存。点击继续制作。")
                : project.status === "completed" && project.builds.length > 0
                  ? project.builds.at(-1)?.launchPath
                    ? tr("成品已生成。打开成品检查游戏。")
                    : tr("文件已生成，启动程序尚未识别。请打开目录查看。")
                : tr("翻译并校对文字，然后生成汉化版。")}
          </p>
          {project.adaptationDeferred && (
            <div className="banner technical-deferred" role="status">
              <BookOpenText size={18} />
              <span>{tr("制作范围：已提取文字，其余资源保留原文。")}</span>
            </div>
          )}
          {!active && (productionStopReason || retryReady) && (
            <div className={`banner technical-stop ${retryReady || adaptationPaused ? "technical-ready" : "error"}`} role="status">
              {retryReady ? <Play size={18} /> : adaptationPaused ? <Pause size={18} /> : <CircleAlert size={18} />}
              <span>
                <strong>{retryReady ? tr("可以继续提取文字") : project.adaptationPending ? tr("文字提取已暂停") : tr("制作已暂停")}</strong>
                {retryReady ? <>
                  <span>{tr("点击“继续提取文字”处理剩余文件。")}</span>
                  {productionStopReason && <details><summary>{tr("上次暂停原因")}</summary><p>{errorMessage(productionStopReason)}</p></details>}
                </> : <>
                  <span>{project.adaptationPending ? pauseSummary : errorMessage(productionStopReason)}</span>
                  {project.adaptationPending && productionStopReason && uiMessage(productionStopReason) !== pauseSummary && <details><summary>{tr("查看暂停原因")}</summary><p>{errorMessage(productionStopReason)}</p></details>}
                  {project.adaptationPending && <span>{hostVerificationBlocked
                    ? tr("资源验证条件未满足，请查看下方记录。")
                    : primaryAction === "settings" ? tr("检查模型设置，保存后重试。")
                    : primaryAction === "blocked" ? tr("请先处理下方问题，再继续制作。")
                    : tr`点击“${adaptationAction}”，从保存的进度继续。`}</span>}
                </>}
                {continueAvailable && <span>{tr("也可先处理已提取文字，其余资源保留原文。")}</span>}
              </span>
            </div>
          )}
          {project.engine === "RPG Maker 2000/2003" && (
            <LcfVersion key={project.id} project={project} disabled={Boolean(active || busy)}
              onRetry={(lcfEngine) => void action("lcf-retry", () => api.retryAdaptation({ projectId: project.id, lcfEngine }))}
              onImport={(lcfEngine) => void importProject({ gameDir: project.gameDir, lcfEngine })} />
          )}
          <TechnicalBlockers project={project} />
          {!active && adaptation && <AdaptationOutcome adaptation={adaptation} coverage={project.coverage} />}
          <div className="button-row">
            {active ? (
              <Button
                variant="primary"
                busy={busy === "pause"}
                disabled={Boolean(busy)}
                onClick={() =>
                  void action(
                    "pause",
                    () => project.status === "preparing"
                      ? api.cancelProject({ projectId: project.id })
                      : api.pauseProject({ projectId: project.id }),
                    tr("进度已保存，任务已暂停"),
                  )
                }
              >
                <Pause size={17} />
                {project.status === "preparing" ? tr("取消导入") : tr("暂停制作")}
              </Button>
            ) : !project.lcfSelectionRequired && (
              <Button
                variant={continueAvailable || project.status === "completed" && project.builds.length > 0 ? "secondary" : "primary"}
                busy={busy === "start"}
                disabled={Boolean(busy) || primaryAction === "blocked"}
                onClick={() => primaryAction === "settings"
                  ? setPage("settings")
                  : void action("start", () => requestProjectWork(api, project, textRequestBudget))}
              >
                <Play size={17} />
                {project.adaptationPending
                  ? adaptationAction
                  : project.status === "paused" ||
                project.status === "failed"
                  ? tr("继续制作")
                  : project.status === "completed"
                    ? tr("继续翻译与校对")
                    : tr("开始翻译与校对")}
              </Button>
            )}
            {!active && continueAvailable && (
              <Button
                variant="primary"
                busy={busy === "continue-available"}
                disabled={Boolean(busy)}
                onClick={() => void action("continue-available", () => api.continueAvailableText({ projectId: project.id, ...resumeOptions }))}
              >
                <Play size={17} />{tr("先处理已提取文字")}
              </Button>
            )}
            {!active && (project.adaptationDeferred && project.adaptationAvailable || canCheckOmissions(project)) && (
              <Button
                busy={busy === "retry-adaptation"}
                disabled={Boolean(busy)}
                onClick={() => void action("retry-adaptation", () => api.retryAdaptation({ projectId: project.id }))}
              >
                <RefreshCw size={17} />{canCheckOmissions(project) ? tr("检查遗漏文字") : tr("提取剩余文字")}
              </Button>
            )}
            {project.status === "completed" && project.builds.length > 0 && (
              <Button variant="primary" onClick={() => setPage("release")}>
                <Gamepad2 size={17} />{project.builds.at(-1)?.launchPath ? tr("查看成品与试玩") : tr("查看输出文件")}
              </Button>
            )}
            {!active && !project.adaptationPending && /预算|上限|币种|计费资料|budget|limit|billing/i.test(productionStopReason ?? "") && (
              <Button onClick={() => setPage("settings")}>
                <Settings2 size={17} />
                {tr("打开预算设置")}
              </Button>
            )}
            <Button onClick={() => setPage("workbench")}>
              <BookOpenText size={17} />
              {tr("打开文字工作台")}
            </Button>
          </div>
        </div>
        <div className="paper-stack" aria-hidden="true">
          <div className="paper rear" />
          <div className="paper">
            <span>{tr("物语")}</span>
            <i />
            <i />
            <i />
            <b>{tr("译")}</b>
          </div>
        </div>
      </section>
      {(project.coverage || project.adaptation || project.workspaceExecution || project.nativeDependencyFailure) && (
        <section className="panel" aria-label={tr("文字提取与文件检查")}>
          <div className="panel-heading">
            <h2>{tr("文字提取与文件检查")}</h2>
            <span className="muted">{tr("查看已提取的文字与仍需检查的游戏文件")}</span>
          </div>
          <ResourceCoverageSummary coverage={project.coverage} />
          <TechnicalPublicationStatus project={project} />
          {project.nativeDependencyFailure && (
            <div role="status" className="technical-progress">
              <p><strong>{tr("原生工具暂时不可用")}</strong></p>
              <p>{uiMessage(project.nativeDependencyFailure.message)}</p>
              <p className="muted">{tr("请修复工具文件或重新完整解压程序，再继续制作。")}</p>
            </div>
          )}
          {project.adaptation && (
            <div role="status" className="technical-progress">
              <p>
              {project.adaptationDeferred ? tr("已提取文字继续制作，其余内容保留原文") : project.adaptation.status === "verified" ? tr("文字已通过检查并加入工作台") : project.adaptation.status === "copying" ? tr("正在准备游戏文件副本") : project.adaptation.status === "running" ? tr("正在检查游戏文件并处理文字提取问题") : project.adaptation.status === "cancelled" ? tr("文字提取已暂停") : tr("剩余文字待提取")}
              {project.adaptation.reused && tr(" · 使用已保存的处理方案")}
              {project.adaptation.totalJobs !== undefined && tr` · 已处理 ${project.adaptation.processedJobs ?? project.adaptation.completedJobs ?? 0} / ${project.adaptation.totalJobs} 项`}
              {project.adaptation.verifiedJobs !== undefined && tr` · 通过 ${project.adaptation.verifiedJobs} 项`}
              {Boolean(project.adaptation.resolvedJobs) && tr` · 已核对 ${project.adaptation.resolvedJobs} 项`}
              {project.adaptation.pendingJobs !== undefined && tr` · 待处理 ${project.adaptation.pendingJobs} 项`}
              </p>
              {project.adaptationDeferred && stopReason && <p className="muted">{tr("剩余文字处理记录：")}{uiMessage(stopReason)}</p>}
              {active && <AdaptationOutcome adaptation={project.adaptation} coverage={project.coverage} />}
              {Boolean(project.adaptation.jobs?.some(job => job.status === "needs-review" || job.status === "failed" || job.status === "blocked" || job.status === "cancelled")) && (
                <details className="technical-jobs">
                  <summary>{tr("待处理的文件与原因")}</summary>
                  <ul>
                    {project.adaptation.jobs?.filter(job => job.status === "needs-review" || job.status === "failed" || job.status === "blocked" || job.status === "cancelled").map(job => (
                      <li key={job.id}>
                        <strong>{job.resource || job.files?.join("、") || tr("游戏文件处理任务")}</strong>
                        <span>{errorMessage(job.reason || adaptationStops[job.stopReason ?? ""] || tr("游戏文件检查待完成"))}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <details className="technical-jobs">
            <summary>{tr("技术脚本执行 ·")} {project.workspaceExecution?.granted ? tr("本项目已授权") : tr("使用内置工具")}</summary>
            <p className="muted">{tr("技术脚本默认在游戏工作副本中运行，拥有当前 Windows 用户的文件与网络权限。主程序不向脚本传入 API 密钥。")}</p>
            <div className="button-row">
              {project.workspaceExecution?.granted ? <Button disabled={Boolean(busy) || active}
                title={active ? tr("暂停当前任务后可以撤销脚本执行授权") : tr("撤销后继续使用内置工具与轻量适配器")}
                busy={busy === "workspace-execution"}
                onClick={() => void action("workspace-execution", () => api.setWorkspaceExecution({ projectId: project.id, granted: false }), tr("本项目的脚本执行授权已撤销"))}
              >{tr("撤销脚本执行授权")}</Button> : <Button disabled={Boolean(busy)} onClick={onRequestExecution}>{tr("允许本项目运行技术脚本")}</Button>}
            </div>
          </details>
        </section>
      )}
      <section className="panel">
        <div className="panel-heading">
          <h2>{tr("分阶段制作")}</h2>
          <span className="muted">
            {[
              `${tr("待翻译")} ${(project.pending || 0).toLocaleString(uiLocale)}`,
              `${tr("已翻译")} ${(project.translated || 0).toLocaleString(uiLocale)}`,
              progress?.sceneProgress ? sceneReviewProgressLabel(progress.sceneProgress) : "",
              tr`已定稿 ${(project.proofread ?? 0).toLocaleString(uiLocale)}`,
            ].filter(Boolean).join(" · ")}
          </span>
        </div>
        <NameCheckSummary project={project} />
        {Boolean(project.needsEvidence) && <p className="muted">
          {tr("有")} {(project.needsEvidence || 0).toLocaleString(uiLocale)} {tr("条文字有疑点。请在工作台查看，或选择“定向重审疑点”。")}
        </p>}
        {project.adaptationPending && !project.publication?.materialReady && <p className="muted">
          {continueAvailable
            ? tr("可先处理已提取文字，剩余资源稍后处理。")
            : project.total === 0
              ? tr("尚无可翻译文字，请先继续提取。")
              : tr("文字尚未通过回写检查，请先继续提取。")}
        </p>}
        <div className="button-row spaced">
          {([
            ["translation", tr("翻译待处理文字"), tr("翻译等待处理的文字，然后生成汉化版")],
            ["proofreading", tr("全量校对当前译文"), tr("逐句核对可审译文，包括同组复用校对与低风险跳过的位置，然后生成汉化版")],
            ["repair", tr("重试问题文字"), tr("重新处理翻译或校对失败的文字，以及人名和术语不一致的文字")],
            ["review-issues", tr("定向重审疑点"), tr("只检查未解决的疑点和关联文字")],
          ] as const).map(([mode, label, title]) => (
            <Button key={mode} title={project.adaptationPending ? tr("请继续提取，或先处理已提取文字") : title}
              disabled={Boolean(busy) || active || project.total === 0 || project.adaptationPending}
              busy={busy === mode}
              onClick={() => void action(mode, () => api.startProject({ projectId: project.id, mode, ...resumeOptions }))}
            >
              {mode === "repair" ? <RefreshCw size={16} /> : <Play size={16} />}
              {label}
            </Button>
          ))}
        </div>
        {project.reviewRound?.stage === "translation" && <p className="muted">
          {tr("本轮翻译进行中，完成后开始校对。")}
        </p>}
      </section>
      <section className="summary-grid">
        <div className="stat">
          <span>{tr("文字条目")}</span>
          <strong>{project.total.toLocaleString(uiLocale)}</strong>
          <small>{tr("已提取文字总数")}</small>
        </div>
        <div className="stat">
          <span>{tr("已处理")}</span>
          <strong>{project.done.toLocaleString(uiLocale)}</strong>
          <small>{tr("译文已保存")}</small>
        </div>
        <div className="stat">
          <span>{tr("待重试文字")}</span>
          <strong>{project.skipped.toLocaleString(uiLocale)}</strong>
          <small>{tr("上次处理失败的文字")}</small>
        </div>
        <div className="stat">
          <span>{tr("生成结果")}</span>
          <strong>{project.builds.length}</strong>
          <small>{tr("在“成品与导出”查看")}</small>
        </div>
      </section>
      <ProjectVersionCarryover key={project.id} project={project} registeredProjects={registeredProjects}
        onLocate={unitId => setPage("workbench", { unitId })} />
      <div className="overview-columns">
        <section className="panel">
          <div className="panel-heading">
            <h2>{tr("制作进度")}</h2>
            <span className="muted">
              {project.taskTotal ?? project.tasks.length} {tr("个制作任务")}
            </span>
          </div>
          {!reviewing && <ProgressPanel progress={progress} />}
          <div className="task-list">
            {project.tasks.length ? (
              project.tasks
                .slice(-8)
                .reverse()
                .map((task) => (
                  <div className="task-row" key={task.id}>
                    <span className={`task-dot ${task.status}`} />
                    <div>
                      <strong>
                        {task.role === "translation"
                          ? tr("翻译")
                          : task.role === "proofreading"
                            ? tr("校对润色")
                            : tr("文字提取与文件处理")}
                      </strong>
                      <small>
                        {task.error ? errorMessage(task.error) :
                          tr`${task.role === "technical" ? tr("游戏文件处理") : tr`${task.unitIds.length} 条文字`} · 已尝试 ${task.attempts} 次`}
                      </small>
                      {task.progress && (
                        <small>
                          {typeof task.progress.textCharacters === "number"
                            ? tr`已收到正文 ${task.progress.textCharacters.toLocaleString(uiLocale)} 字${task.progress.reasoningCharacters ? tr` · 推理 ${task.progress.reasoningCharacters.toLocaleString(uiLocale)} 字` : ""}`
                            : tr`已收到回复片段 ${task.progress.receivedCharacters.toLocaleString(uiLocale)} 字（历史记录未分项）`}
                          {tr` · 本批回复已保存 ${task.progress.checkpointed.toLocaleString(uiLocale)}/${task.progress.requested.toLocaleString(uiLocale)} 条`}
                        </small>
                      )}
                    </div>
                    <span className="tag">
                      {taskStatuses[task.status] || tr("查看处理记录")}
                    </span>
                  </div>
                ))
            ) : (
              <p className="muted spaced">
                {tr("尚无制作任务。")}
              </p>
            )}
          </div>
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h2>{tr("项目文件")}</h2>
            <FolderOpen size={18} />
          </div>
          <dl className="project-paths">
            <dt>{tr("游戏目录")}</dt>
            <dd>{project.gameDir}</dd>
            <dt>{tr("工作目录")}</dt>
            <dd>{project.workspaceDir}</dd>
            <dt>{tr("最近更新")}</dt>
            <dd>
              {new Date(project.updatedAt).toLocaleString(uiLocale)}
            </dd>
          </dl>
          <Button
            onClick={() =>
              void action("open-work", () =>
                api.openPath({ path: project.workspaceDir }),
              )
            }
          >
            {tr("打开工作目录")}
          </Button>
          {project.builds.length > 0 && (
            <Button onClick={() => setPage("release")}>{tr("查看成品")}</Button>
          )}
        </section>
      </div>
    </>
  );
}

export function TechnicalBlockers({ project }: { project: ProjectDetail }) {
  const requirements = technicalNeeds(project);
  if (!requirements.length) return null;
  return <details className="technical-jobs technical-requirements">
    <summary>{tr("查看待补条件（")}{requirements.length} {tr("项）")}</summary>
    <ul>{requirements.map(({ jobId, resource, candidateId, validationId, need }) => <li key={`${jobId ?? "project"}:${need.requirementRef}`}>
      <strong>{resource || tr("游戏资源验证")}</strong>
      <p>{need.kind === "FORMAT_SOURCE_STALE" ? tr("来源或验证条件已变化，需要按当前资源重新验证。")
        : need.kind.startsWith("FORMAT_") ? tr("缺少文字定位、资源结构或回写验证支持。") : tr("验证条件未满足，详见技术详情。")}</p>
      <small>{tr("候选：")}{candidateId ?? tr("已保留")} {tr("· 验证：")}{validationId ?? tr("已保留")}</small>
      <details><summary>{tr("技术详情")}</summary><p>{need.kind} · {need.requirementRef}</p>
        {need.nextActions?.map((action, index) => <p key={index}>{uiMessage(action)}</p>)}</details>
    </li>)}</ul>
  </details>;
}

export function AdaptationOutcome({ adaptation, coverage }: { adaptation: NonNullable<ProjectDetail["adaptation"]>; coverage?: ProjectDetail["coverage"] }) {
  const facts = [
    adaptation.addedUnits !== undefined ? tr`本次新增文字 ${adaptation.addedUnits.toLocaleString(uiLocale)} 条` : "",
    adaptation.integratedUnits !== undefined ? tr`累计补充文字 ${adaptation.integratedUnits.toLocaleString(uiLocale)} 条` : "",
    adaptation.remainingCandidates !== undefined ? tr`待甄别候选 ${adaptation.remainingCandidates.toLocaleString(uiLocale)} 项${coverage?.truncated ? tr("（扫描尚未完整）") : ""}` : "",
  ].filter(Boolean);
  return facts.length > 0 ? <div className="technical-outcome"><p>{facts.join(" · ")}</p>
    {Boolean(adaptation.remainingCandidates) && <small>{tr("候选通过文字与回写检查后加入工作台。")}</small>}</div> : null;
}
