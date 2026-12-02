import { tr, uiMessage, uiLocale } from "../../shared/ui-language.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  CircleAlert,
  FileArchive,
  FolderOpen,
  Package,
  Play,
  RefreshCw,
  Smartphone,
  Trash2,
} from "lucide-react";
import type { Build, Issue, ProjectDetail } from "../../../../packages/contracts/index";
import { api, errorMessage, nativeDesktop } from "../api";
import { Button, Heading, Modal, PathField } from "../components";
import { IssuePages, ProjectWolfEncodingIssues } from "./ProjectIssues";
import type { WolfLocation } from "../WolfEncodingIssues";
import { CompletionCard, completionFrom, requestCompletionReport, type CompletionInfo } from "../status";
import { joiplayArchivePath, releaseArchivePath } from "../release";
import { canCheckOmissions } from "../technical-action";
import type { Action } from "./action";

const issueCategories: Record<string, string> = {
  adapter: tr("引擎适配"),
  "technical-review": tr("文字提取检查记录"),
  "image-text": tr("待检查的图片文字"),
  translation: tr("翻译任务"),
  proofreading: tr("校对任务"),
  build: tr("成品构建"),
  validation: tr("文字校验"),
  conflict: tr("译文冲突"),
  adaptation: tr("文字提取记录"),
  "adaptation-recipe": tr("文字处理方案"),
  "coverage-deferred": tr("剩余文字处理记录"),
  coverage: tr("文字提取检查"),
  "cache-cleanup": tr("缓存清理记录"),
  "name-glossary": tr("人名与术语检查"),
  "technical-plan": tr("游戏文件处理方案"),
  "native-sample": tr("首批译文写入检查"),
  "wolf-encoding": tr("资源文字编码"),
  "image-redraw": tr("图片文字修改记录"),
  "merge-conflict": tr("工作包译文冲突"),
  "text-question": tr("待确认的译文"),
};

const checkStatuses: Record<string, string> = {
  passed: tr("通过"),
  pass: tr("通过"),
  ok: tr("通过"),
  pending: tr("待检查"),
  failed: tr("失败"),
  warning: tr("待确认"),
  skipped: tr("已保留"),
};

export default function Release({
  project,
  onLocate,
  onOpenAssist,
  busy,
  action,
  onError,
  error,
}: {
  project: ProjectDetail;
  onLocate: (location: WolfLocation) => void;
  onOpenAssist: () => void;
  busy: string;
  action: Action;
  error: string;
  onError: (failure: unknown) => void;
}) {
  const [outputDir, setOutputDir] = useState("");
  const [archive, setArchive] = useState(false);
  const [rgssMode, setRgssMode] = useState<"original" | "loose" | undefined>();
  useEffect(() => setRgssMode(undefined), [project.id, project.assistEnabled]);
  const [cleanup, setCleanup] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [lastExport, setLastExport] = useState<{
    projectId: string;
    path: string;
    target?: "joiplay";
    warnings?: string[];
  } | null>(null);
  const [completion, setCompletion] = useState<{
    projectId: string;
    value: CompletionInfo;
  } | null>(null);
  const [completionLoad, setCompletionLoad] = useState({ loading: false, error: "" });
  const currentProjectId = useRef(project.id);
  currentProjectId.current = project.id;
  useEffect(() => {
    currentProjectId.current = project.id;
    return () => { currentProjectId.current = ""; };
  }, [project.id]);
  const latest = project.builds.at(-1);
  useEffect(() => {
    let current = true;
    setCompletion(null);
    setCompletionLoad({ loading: Boolean(latest?.id), error: "" });
    if (latest?.id) void requestCompletionReport({ projectId: project.id }).then(result => {
      if (!current) return;
      if (result.report) setCompletion({ projectId: project.id, value: result.report });
      setCompletionLoad({ loading: false, error: "" });
    }).catch(failure => {
      if (current) setCompletionLoad({ loading: false, error: errorMessage(failure) });
    });
    return () => { current = false; };
  }, [project.id, latest?.id]);
  const { outstandingTotal, outstanding, information, resolved } = project.issueSummary;
  async function share(event: FormEvent) {
    event.preventDefault();
    if (!filePath.trim()) return;
    const result = await action(
      "release",
      () =>
        api.exportRelease({
          projectId: project.id,
          filePath: filePath.trim(),
          buildId: latest?.id,
        }),
      tr("分享包已生成"),
    );
    if (result) {
      setLastExport({ projectId: project.id, path: result.path });
      setArchive(false);
    }
  }
  async function runBuild() {
    const result = await action(
      "build",
      () =>
        api.buildProject({
          projectId: project.id,
          outputParent: outputDir.trim() || undefined,
          ...(project.rgssArchiveVersion === 3 ? { rgssArchiveMode: rgssMode } : {}),
        }),
      tr("游戏文件已生成，请查看成品检查"),
    );
    const report = completionFrom(result);
    if (report) setCompletion({ projectId: project.id, value: report });
  }
  async function clean() {
    const result = await action(
      "cleanup",
      () => api.cleanupProject({ projectId: project.id }),
      tr("清理操作已完成"),
    );
    if (result) setCleanup(false);
  }
  async function exportMobile() {
    if (!latest || busy) return;
    const projectId = project.id;
    const path = await action("choose-mobile-release", () => api.chooseSaveFile({
      title: tr("导出 JoiPlay 游玩包"),
      defaultPath: joiplayArchivePath(project.name, latest.path),
      kind: "rga",
    }));
    if (!path || currentProjectId.current !== projectId) return;
    const result = await action("mobile-release", () => api.exportRelease({
      projectId,
      buildId: latest.id,
      filePath: path,
      target: "joiplay",
    }), tr("JoiPlay 包已生成，包内附使用说明和检查结果。"));
    if (result && currentProjectId.current === projectId)
      setLastExport({ projectId, path: result.path, target: "joiplay", warnings: result.warnings });
  }
  return (
    <>
      <Heading
        title={tr("成品与导出")}
        description={tr("生成独立游戏，整理公开分享所需的文件。")}
      >
        <Button
          variant="primary"
          busy={busy === "build"}
          disabled={
            Boolean(busy) ||
            project.total === 0 ||
            project.status === "preparing" ||
            project.status === "running"
          }
          onClick={() => void runBuild()}
        >
          <Package size={17} />
          {tr("生成汉化版")}
        </Button>
      </Heading>
      <ProjectWolfEncodingIssues project={project} onLocate={onLocate} />
      <section className="panel">
        <div className="panel-heading">
          <h2>{tr("成品目录")}</h2>
          <div className="button-row">
            <span className="tag gold">{!latest ? tr("尚未生成") : latest.launchPath ? tr("已找到启动入口") : tr("启动入口待确认")}</span>
            <Button
              disabled={
                Boolean(busy) || project.status === "preparing" || project.status === "running"
              }
              onClick={() => setCleanup(true)}
            >
              <Trash2 size={16} />
              {tr("清理旧成品与缓存")}
            </Button>
          </div>
        </div>
        <PathField
          label={tr("本次成品保存位置（可选）")}
          value={outputDir}
          onChange={setOutputDir}
          placeholder={tr("在此位置新建“游戏名-汉化版”文件夹；默认在工程旁边")}
          onError={onError}
        />
        {project.rgssArchiveVersion === 3 && (
          <label className="field">
            <span>{tr("VX Ace 资源交付方式")}</span>
            <select value={rgssMode ?? (project.assistEnabled === false ? "original" : "loose")}
              onChange={event => setRgssMode(event.target.value === "original" ? "original" : "loose")}>
              <option value="original">{project.assistEnabled !== false ? tr("原格式包（RGSS3A · 需先关闭实时辅助）") : tr("原格式包（RGSS3A）")}</option>
              <option value="loose">{tr("松散资源文件")}</option>
            </select>
            {project.assistEnabled !== false && (
              <div className="button-row" style={{ marginTop: 6, alignItems: "center" }}>
                <small>{tr("生成原格式包前，请在游玩辅助中关闭实时辅助。")}</small>
                <Button variant="ghost" onClick={onOpenAssist}>{tr("前往关闭实时辅助")}</Button>
              </div>
            )}
          </label>
        )}
        {latest ? (
          <>
            <div className="build-summary">
              <div>
                <strong>{tr("已更新")} {latest.changed.toLocaleString(uiLocale)} {tr("条文字")}</strong>
                <p className="path-text">{latest.path}</p>
                <small>
                  {new Date(latest.createdAt).toLocaleString(uiLocale)}
                </small>
              </div>
              <div className="button-row">
                <Button
                  onClick={() =>
                    void action("open-build", () =>
                      api.openPath({ path: latest.path }),
                    )
                  }
                >
                  <FolderOpen size={16} />
                  {tr("打开目录")}
                </Button>
                {latest.launchPath && (
                  <Button
                    variant="primary"
                    onClick={() =>
                      void action("launch", () =>
                        api.launchGame({
                          projectId: project.id,
                          buildId: latest.id,
                        }),
                      )
                    }
                  >
                    <Play size={16} />
                    {tr("启动游戏")}
                  </Button>
                )}
                <Button
                  disabled={Boolean(busy)}
                  onClick={() => {
                    setFilePath(releaseArchivePath(project.name, latest.path));
                    setArchive(true);
                  }}
                >
                  <FileArchive size={16} />
                  {tr("导出分享 ZIP")}
                </Button>
                {["MV", "MZ"].includes(project.engine.toUpperCase()) && (
                  <Button
                    busy={busy === "mobile-release" || busy === "choose-mobile-release"}
                    disabled={Boolean(busy)}
                    onClick={() => void exportMobile()}
                  >
                    <Smartphone size={16} />
                    {tr("导出 JoiPlay 游玩包")}
                  </Button>
                )}
              </div>
            </div>
            <Checks build={latest} />
            <WolfDecisionReceipt key={latest.id} build={latest} onLocate={onLocate} />
            {!latest.launchPath && <p className="muted">{tr("已生成资源或源码副本，启动程序尚未识别。请打开目录查看。")}</p>}
            {lastExport?.projectId === project.id && (
              <div className="build-summary">
                <div>
                  <strong>{lastExport.target === "joiplay" ? tr("JoiPlay 游玩包已生成") : tr("分享 ZIP 已生成")}</strong>
                  <p className="path-text">{lastExport.path}</p>
                  {lastExport.target === "joiplay" && <p className="muted">{tr("在手机上用 JoiPlay 导入此 RGA 文件。")}</p>}
                  {lastExport.warnings?.map((warning, index) => <p className="muted" key={index}>{uiMessage(warning)}</p>)}
                </div>
                {nativeDesktop && (
                  <Button onClick={() =>
                    void action("locate-release", () => api.revealPath({ path: lastExport.path }))
                  }>
                    <FolderOpen size={16} />
                    {tr("在文件夹中显示")}
                  </Button>
                )}
              </div>
            )}
          </>
        ) : (
          <p className="muted spaced">
            {tr("尚无成品。")}
          </p>
        )}
      </section>
      {completion?.projectId === project.id && (
        <CompletionCard projectId={project.id} completion={completion.value} needsAdaptation={project.coverage?.needsAdaptation || project.coverage?.stale} />
      )}
      {completionLoad.loading && <p className="muted" role="status">{tr("正在读取当前文字检查清单…")}</p>}
      {completionLoad.error && <p className="muted" role="alert">{tr("文字检查清单读取失败：")}{completionLoad.error}{tr("。重新打开此页可再次读取。")}</p>}
      <section className="panel">
        <div className="panel-heading">
          <h2>{tr("处理摘要")}</h2>
          <div className="button-row">
            <span className="tag">{outstandingTotal} {tr("项待处理")}</span>
            {(project.adaptationAvailable && project.coverage?.needsAdaptation || canCheckOmissions(project)) && (
              <Button
                busy={busy === "retry-adaptation"}
                disabled={Boolean(busy) || project.status === "preparing" || project.status === "running"}
                onClick={() => void action("retry-adaptation", () => api.retryAdaptation({ projectId: project.id }))}
              >
                <RefreshCw size={16} />{canCheckOmissions(project) ? tr("检查遗漏文字") : tr("提取剩余文字")}
              </Button>
            )}
          </div>
        </div>
        {outstanding > 0 ? (
          <IssuePages key={project.id} project={project} filter="outstanding">{issues => <IssueList issues={issues} />}</IssuePages>
        ) : !outstandingTotal && (
          <p className="muted spaced">{tr("当前待处理事项：0 项。")}</p>
        )}
        {information > 0 && <IssueHistory key={`${project.id}:information`} project={project} filter="information" />}
        {resolved > 0 && <IssueHistory key={`${project.id}:resolved`} project={project} filter="resolved" />}
      </section>
      {project.builds.length > 1 && (
        <section className="panel">
          <div className="panel-heading">
            <h2>{tr("历史成品")}</h2>
          </div>
          {project.builds
            .slice(0, -1)
            .reverse()
            .map((build) => (
              <div className="history-row" key={build.id}>
                <div>
                  <strong>
                    {new Date(build.createdAt).toLocaleString(uiLocale)}
                  </strong>
                  <p className="path-text">{build.path}</p>
                  <WolfDecisionReceipt build={build} onLocate={onLocate} />
                </div>
                <Button
                  onClick={() =>
                    void action("open-history", () =>
                      api.openPath({ path: build.path }),
                    )
                  }
                >
                  {tr("打开")}
                </Button>
              </div>
            ))}
        </section>
      )}
      {archive && (
        <Modal
          title={tr("导出分享 ZIP")}
          error={error}
          onClose={() => setArchive(false)}
          busy={busy === "release"}
        >
          <form onSubmit={(event) => void share(event)}>
            <p className="dialog-intro">
              {tr("打包游戏成品、说明和许可证。")}
            </p>
            <PathField
              label={tr("分享 ZIP 保存位置")}
              kind="save"
              value={filePath}
              onChange={setFilePath}
              onError={onError}
            />
            <div className="dialog-actions">
              <Button
                onClick={() => setArchive(false)}
                disabled={Boolean(busy)}
              >
                {tr("取消")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                busy={busy === "release"}
                disabled={!filePath.trim()}
              >
                {tr("导出分享 ZIP")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {cleanup && (
        <Modal
          title={tr("清理旧成品与缓存")}
          error={error}
          onClose={() => setCleanup(false)}
          busy={busy === "cleanup"}
        >
          <p className="dialog-intro">
            {tr("删除旧成品和临时缓存，保留最新成品、译文和检测到的存档。")}
          </p>
          <div className="dialog-actions">
            <Button onClick={() => setCleanup(false)} disabled={Boolean(busy)}>
              {tr("取消")}
            </Button>
            <Button variant="primary" onClick={() => void clean()} busy={busy === "cleanup"}>
              {tr("确认清理")}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}

function Checks({ build }: { build: Build }) {
  return (
    <details className="checks" open>
      <summary>
        {tr("成品检查")} <span>{build.checks.length} {tr("项记录")}</span>
      </summary>
      {build.checks.map((check, index) => (
        <div className="check-row" key={`${check.name}-${index}`}>
          <span className={`check-state ${check.status}`}>
            {check.status === "passed" ||
            check.status === "pass" ||
            check.status === "ok" ? (
              <Check size={16} />
            ) : (
              <CircleAlert size={16} />
            )}
          </span>
          <div>
            <strong>{uiMessage(check.name)}</strong>
            {check.detail && <p>{uiMessage(check.detail)}</p>}
          </div>
          <small>{checkStatuses[check.status] || tr("查看检查说明")}</small>
        </div>
      ))}
    </details>
  );
}

function WolfDecisionReceipt({ build, onLocate }: { build: Build; onLocate: (location: WolfLocation) => void }) {
  const [page, setPage] = useState(0);
  const decisions = build.wolfExportDecisions;
  if (!decisions?.length) return null;
  const size = 10;
  const pages = Math.ceil(decisions.length / size);
  return <details className="checks">
    <summary>{tr`此成品沿用原句 · ${decisions.length} 条`}</summary>
    {decisions.slice(page * size, (page + 1) * size).map(decision => <p className="path-text" key={decision.unitId}>
      <Button variant="ghost" onClick={() => onLocate({ unitId: decision.unitId })}>{decision.legacyId}</Button>
      {tr`版本 ${decision.revision} · 原文摘要 ${decision.sourceHash}`}
    </p>)}
    {pages > 1 && <div className="button-row">
      <Button disabled={!page} onClick={() => setPage(page - 1)}>{tr("上一页")}</Button>
      <span aria-live="polite">{page + 1} / {pages}</span>
      <Button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>{tr("下一页")}</Button>
    </div>}
  </details>;
}

function IssueHistory({ project, filter }: { project: ProjectDetail; filter: "information" | "resolved" }) {
  const [open, setOpen] = useState(false);
  return <details className="checks" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{filter === "information" ? tr("处理说明") : tr("已解决记录")} <span>{project.issueSummary[filter]} {tr("项")}</span></summary>
    {open && <IssuePages project={project} filter={filter}>{issues => <IssueList issues={issues} />}</IssuePages>}
  </details>;
}

function IssueList({ issues }: { issues: Issue[] }) {
  return (
    <div className="issue-list">
      {issues.map((issue) => (
        <div
          key={issue.id}
          className={`issue ${issue.resolvedAt ? "resolved" : issue.severity}`}
        >
          {issue.resolvedAt ? <Check size={17} /> : <CircleAlert size={17} />}
          <div>
            <strong>{issueCategories[issue.category] || tr("其他处理记录")}</strong>
            <p>{errorMessage(issue.message)}</p>
            {issue.unitId && <code>{issue.unitId}</code>}
            {issue.resolvedAt && (
              <small className="muted">
                {tr("已解决 ·")} {new Date(issue.resolvedAt).toLocaleString(uiLocale)}
              </small>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
