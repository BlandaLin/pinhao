import { tr, uiLocale, uiLanguage } from "../shared/ui-language.js";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Search,
  Save,
  RefreshCw,
} from "lucide-react";
import type {
  ImportResult,
  Issue,
  IssuePage,
  IssueQuery,
  ProjectDetail,
  ProjectSummary,
  TextPage,
  TextUnit,
  VersionCarryoverBinding,
  VersionCarryoverItem,
} from "../../../packages/contracts/index";
import { api, errorMessage } from "./api";
import { Button, Empty, Heading, LoadingState, Modal, PathField } from "./components";
import { ProgressPanel, ReviewCoverageStatus, readProgress, reviewCoverageLabel } from "./status";
import WolfEncodingIssues, { type WolfLocation } from "./WolfEncodingIssues";
import VoiceMemoryPanel from "./VoiceMemoryPanel";

type WorkbenchLocation = WolfLocation & { focus?: "source" };

const pageSize = 40;
const kindNames: Record<string, string> = {
  dialogue: tr("对话"),
  message: tr("对话"),
  choice: tr("选项"),
  name: tr("名称"),
  description: tr("说明"),
  script: tr("脚本显示文字"),
  database: tr("游戏资料"),
  text: tr("文字"),
  nickname: tr("称号或昵称"),
  database_nickname: tr("称号或昵称"),
  speaker: tr("说话人名称"),
  speaker_name: tr("说话人名称"),
  character_name: tr("角色名称"),
  database_name: tr("名称"),
  database_profile: tr("人物简介"),
  database_description: tr("说明"),
  map_display_name: tr("地图名称"),
  actor_attribute: tr("角色名称"),
  system_text: tr("系统文字"),
  system_type: tr("类型名称"),
  system_term: tr("系统用语"),
  display_name: tr("显示名称"),
  display_attribute: tr("显示属性"),
  script_display: tr("动态显示文字"),
  picture_text: tr("图片文字"),
};
const statusNames = {
  pending: tr("待翻译"),
  translated: tr("已翻译"),
  proofread: tr("已定稿"),
  skipped: tr("待重试"),
};

function unitListDetail(unit: TextUnit) {
  const { carrier, member } = unit.context;
  if (typeof carrier === "string" && typeof member === "string") {
    const location = `${carrier} · ${member}`;
    return unit.translation && unit.translation !== unit.source ? `${unit.source} · ${location}` : location;
  }
  return unit.translation ? unit.source : unit.id;
}

export function IssuePages({ project, filter, children }: {
  project: ProjectDetail;
  filter: NonNullable<IssueQuery["filter"]>;
  children: (issues: Issue[]) => ReactNode;
}) {
  const [requestedPage, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: IssuePage; error?: string }>();
  const { id: projectId, issueVersion } = project;
  const count = project.issueSummary[filter === "wolf-encoding" ? "wolfEncoding" : filter];
  const limit = filter === "wolf-encoding" ? 6 : pageSize;
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(count / limit) - 1));
  const offset = page * limit;
  const key = JSON.stringify([projectId, filter, issueVersion, offset, retry]);
  const current = result?.key === key ? result : undefined;
  const pages = Math.ceil((current?.data?.total ?? count) / limit);

  useEffect(() => {
    if (!count) return;
    let active = true;
    void api.listProjectIssues({ projectId, filter, offset, limit }).then(data => {
      if (!active) return;
      setPage(current => Math.min(current, Math.max(0, Math.ceil(data.total / limit) - 1)));
      setResult({ key, data });
    }, failure => {
      if (active) setResult({ key, error: errorMessage(failure) });
    });
    return () => { active = false; };
  }, [key, count, projectId, filter, offset, limit]);

  if (!count) return null;
  return <>
    {current?.data ? children(current.data.issues) : current?.error !== undefined ? (
      <div className="button-row">
        <p role="alert">{current.error}</p>
        <Button onClick={() => setRetry(value => value + 1)}>{tr("重新读取问题记录")}</Button>
      </div>
    ) : <p className="muted" role="status">{tr("正在读取问题记录…")}</p>}
    {pages > 1 && <nav className="button-row" aria-label={tr("问题记录分页")}>
      <Button disabled={!page} onClick={() => setPage(page - 1)}>{tr("上一页")}</Button>
      <span aria-live="polite">{page + 1} / {pages}</span>
      <Button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>{tr("下一页")}</Button>
    </nav>}
  </>;
}

export function ProjectWolfEncodingIssues({ project, onLocate }: {
  project: ProjectDetail;
  onLocate: (location: WolfLocation) => void;
}) {
  return <IssuePages key={project.id} project={project} filter="wolf-encoding">
    {issues => <WolfEncodingIssues issues={issues} onLocate={onLocate} />}
  </IssuePages>;
}

async function hasEncodingIssue(query: IssueQuery) {
  const { issues } = await api.listProjectIssues(query);
  return issues.length > 0;
}

export default function Workbench({
  project,
  registeredProjects = [],
  initialLocation,
  onError,
  onNotice,
  onRefresh,
  onDirtyChange,
}: {
  project: ProjectDetail;
  registeredProjects?: ProjectSummary[];
  initialLocation?: WolfLocation;
  onError: (error: unknown) => void;
  onNotice: (notice: string) => void;
  onRefresh: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [result, setResult] = useState<TextPage>({ units: [], total: 0 });
  const [search, setSearch] = useState("");
  const [exactUnitId, setExactUnitId] = useState<string>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const sourceBlock = useRef<HTMLDivElement>(null);
  const pendingLocation = useRef<WorkbenchLocation | undefined>(undefined);
  const [filter, setFilter] = useState("all");
  const [reviewRoundId, setReviewRoundId] = useState<string>();
  const [offset, setOffset] = useState(0);
  const [pageDraft, setPageDraft] = useState("0");
  const [selected, setSelected] = useState<TextUnit | null>(null);
  const [translation, setTranslation] = useState("");
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [voicePanel, setVoicePanel] = useState<{ projectId: string; unitId?: string; create?: boolean }>();
  const [carryoverPicker, setCarryoverPicker] = useState<string>();
  const [carryoverView, setCarryoverView] = useState<{ projectId: string; unitId: string }>();
  const [carryoverCheck, setCarryoverCheck] = useState(0);
  const [exchange, setExchange] = useState<"export" | "import" | null>(null);
  const [mobileEditor, setMobileEditor] = useState(false);
  const [pendingUnit, setPendingUnit] = useState<TextUnit | null>(null);
  const [reloadConfirm, setReloadConfirm] = useState(false);
  const [reload, setReload] = useState(0);
  const loadVersion = useRef(0);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const draftRef = useRef({ translation, notes });
  draftRef.current = { translation, notes };
  const projectRef = useRef(project.id);
  projectRef.current = project.id;
  const dirtyRef = useRef(false);
  const dirty =
    selected !== null &&
    (translation !== selected.translation || notes !== selected.notes);
  dirtyRef.current = dirty;
  const textVersion = project.textVersion ?? project.updatedAt;
  const decision = selected?.wolfExportDecision;
  const decisionCurrent = Boolean(decision && selected && decision.revision === selected.revision
    && decision.sourceHash === selected.sourceHash && decision.sourceFingerprint === project.sourceFingerprint);
  const viewingReview = filter === "reviewed";
  const encodingUnit = !viewingReview && project.issueSummary.wolfEncoding ? selected : null;
  const unitId = encodingUnit?.id, revision = encodingUnit?.revision, sourceHash = encodingUnit?.sourceHash;
  const { id: projectId, sourceFingerprint, issueVersion } = project;
  const encodingQuery = useMemo<IssueQuery | null>(() => unitId ? {
    projectId, filter: "wolf-encoding", unitId, revision, sourceHash, sourceFingerprint, limit: 1,
  } : null, [projectId, unitId, revision, sourceHash, sourceFingerprint]);
  const [encodingStatus, setEncodingStatus] = useState<{ query: IssueQuery; version: number; found: boolean }>();
  const currentEncodingIssue = encodingStatus?.query === encodingQuery && encodingStatus.version === issueVersion
    ? encodingStatus.found : undefined;
  const checkReplacement = Boolean((currentEncodingIssue || decision) && translation !== selected?.translation);
  const pageCount = Math.ceil(result.total / pageSize);
  const currentPage = result.total ? Math.floor(offset / pageSize) + 1 : 0;
  const viewRef = useRef("");
  viewRef.current = viewingReview ? `reviewed:${reviewRoundId ?? ""}` : "formal";
  const reviewVersion = viewingReview ? JSON.stringify(project.reviewRound) : "";
  const unfinishedReview = !project.reviewRound?.committedAt &&
    ["scene", "consistency", "resolve", "commit"].includes(project.reviewRound?.stage ?? "");

  useEffect(() => {
    if (!encodingQuery) return;
    let active = true;
    void hasEncodingIssue(encodingQuery).then(found => {
      if (active) setEncodingStatus({ query: encodingQuery, version: issueVersion, found });
    }, () => { /* Saving retries the lookup and reports any failure. */ });
    return () => { active = false; };
  }, [encodingQuery, issueVersion]);

  useEffect(() => {
    setPageDraft(String(currentPage));
  }, [currentPage]);

  useEffect(() => {
    onDirtyChange(dirty);
    function beforeUnload(event: BeforeUnloadEvent) {
      if (dirty) {
        event.preventDefault();
        event.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [dirty]);

  useEffect(() => {
    setOffset(0);
    setSelected(null);
    setVoicePanel(undefined);
    setSearch(initialLocation?.unitId ?? "");
    setExactUnitId(initialLocation?.unitId);
    pendingLocation.current = initialLocation;
    setFilter("all");
    setReviewRoundId(undefined);
    setTranslation("");
    setNotes("");
    setMobileEditor(Boolean(initialLocation));
  }, [project.id]);

  useEffect(() => {
    const version = ++loadVersion.current;
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const next = await api.listText({
          projectId: project.id,
          offset,
          limit: pageSize,
          search: search.trim(),
          filter,
          ...(exactUnitId ? { unitId: exactUnitId } : {}),
          ...(viewingReview ? { reviewRoundId } : {}),
        });
        if (version !== loadVersion.current) return;
        setResult(next);
        const finalOffset = Math.max(0, (Math.ceil(next.total / pageSize) - 1) * pageSize);
        if (offset > finalOffset) {
          setOffset(finalOffset);
          return;
        }
        const current = selectedRef.current;
        const refreshed = next.units.find((unit) => unit.id === current?.id);
        const active =
          refreshed || (!dirtyRef.current ? next.units[0] : current);
        if (active && !dirtyRef.current) {
          setSelected(active);
          setTranslation(active.translation);
          setNotes(active.notes);
        }
        if (!next.units.length && !dirtyRef.current) setSelected(null);
      } catch (error) {
        if (version === loadVersion.current) onError(error);
      } finally {
        if (version === loadVersion.current) setLoading(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      loadVersion.current++;
    };
  }, [project.id, textVersion, offset, search, exactUnitId, filter, reviewRoundId, reviewVersion, reload]);

  useEffect(() => {
    const location = pendingLocation.current;
    if (!location || location.unitId !== selected?.id) return;
    if (location.focus === "source") {
      sourceBlock.current?.focus();
      pendingLocation.current = undefined;
      return;
    }
    if (!editor.current) return;
    pendingLocation.current = undefined;
    editor.current.focus();
    const loss = location.loss;
    if (loss && location.revision === selected.revision && !dirty) {
      const index = loss.editorOffset ?? (selected.tokens.length ? undefined : loss.offset);
      const characters = Array.from(selected.translation);
      if (index !== undefined && characters[index] === loss.character) {
        const start = characters.slice(0, index).join("").length;
        editor.current.setSelectionRange(start, start + loss.character.length);
      }
    }
  }, [selected, reload]);

  function locate(location: WorkbenchLocation) {
    if (dirtyRef.current) {
      onNotice(tr("修改未保存。请先保存或读取已保存版本。"));
      return false;
    }
    pendingLocation.current = location;
    setSelected(null);
    setSearch(location.unitId);
    setExactUnitId(location.unitId);
    setFilter("all");
    setOffset(0);
    setMobileEditor(true);
    setReload(value => value + 1);
    return true;
  }

  function changeFilter(next: string) {
    if ((viewingReview || next === "reviewed") && dirty) {
      onNotice(tr("修改未保存。请先保存或读取已保存版本。"));
      return;
    }
    if (viewingReview || next === "reviewed") {
      setSelected(null);
      setTranslation("");
      setNotes("");
      setResult({ units: [], total: 0 });
      setMobileEditor(false);
    }
    if (next === "reviewed") setReviewRoundId(project.reviewRound?.id);
    if (exactUnitId) setSearch("");
    setExactUnitId(undefined);
    setFilter(next);
    setOffset(0);
    setPageDraft("1");
  }

  function viewSceneResults() {
    if (dirty) { changeFilter("reviewed"); return; }
    changeFilter("reviewed");
    setSearch("");
    setReload(value => value + 1);
  }

  function jumpPage(event: FormEvent) {
    event.preventDefault();
    if (loading || !pageCount) return;
    const value = pageDraft.trim();
    const page = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(page) || page < 1 || page > pageCount) {
      onNotice(tr`请输入 1 到 ${pageCount} 之间的整数页码`);
      return;
    }
    setPageDraft(String(page));
    setOffset((page - 1) * pageSize);
  }

  function choose(unit: TextUnit) {
    if (unit.id === selected?.id) {
      setMobileEditor(true);
      return;
    }
    if (dirty) {
      setPendingUnit(unit);
      return;
    }
    setSelected(unit);
    setTranslation(unit.translation);
    setNotes(unit.notes);
    setMobileEditor(true);
  }

  async function save(action: 'save' | 'confirm' = 'save') {
    if (!selected || saving || viewingReview) return;
    const projectId = project.id;
    const view = viewRef.current;
    const submitted = { translation, notes };
    setSaving(true);
    try {
      const validateReplacement = translation !== selected.translation && Boolean(decision
        || (currentEncodingIssue ?? (encodingQuery && await hasEncodingIssue(encodingQuery))));
      if (projectRef.current !== projectId || viewRef.current !== view) return;
      const input = {
        projectId,
        unitId: selected.id,
        translation,
        notes,
        expectedRevision: selected.revision,
        action: validateReplacement ? 'confirm' as const : action,
        ...(validateReplacement ? { checkWolfEncoding: true } : {}),
      };
      const saved = await api.saveText(input);
      if (projectRef.current !== projectId || viewRef.current !== view) return;
      if (selectedRef.current?.id === saved.id) {
        setSelected(saved);
        if (draftRef.current.translation === submitted.translation)
          setTranslation(saved.translation);
        if (draftRef.current.notes === submitted.notes) setNotes(saved.notes);
      }
      setResult((current) => ({
        ...current,
        units: current.units.map((unit) =>
          unit.id === saved.id ? saved : unit,
        ),
      }));
      onNotice(validateReplacement ? tr("替词已通过编码检查并保存。")
        : action === 'confirm' ? tr("此条已确认，关联条目的疑点未改动") : tr("译文与备注已保存。"));
      await onRefresh();
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
    }
  }
  async function readLatest() {
    if (!selected) return;
    const projectId = project.id;
    const view = viewRef.current;
    const unitId = selected.id;
    const submitted = { translation, notes };
    setLoading(true);
    try {
      const latest = await api.listText({
        projectId,
        search: unitId,
        limit: 10,
      });
      const unit = latest.units.find((item) => item.id === unitId);
      if (!unit) throw new Error(tr("未找到此条文字，请搜索原文后重新打开。"));
      if (
        projectRef.current !== projectId ||
        viewRef.current !== view ||
        selectedRef.current?.id !== unitId
      )
        return;
      setSelected(unit);
      if (draftRef.current.translation === submitted.translation)
        setTranslation(unit.translation);
      if (draftRef.current.notes === submitted.notes) setNotes(unit.notes);
      setReloadConfirm(false);
      setReload((value) => value + 1);
    } catch (error) {
      onError(error);
    } finally {
      if (viewRef.current === view) setLoading(false);
    }
  }

  async function setUseSource(useSource: boolean) {
    if (!selected || saving || dirty || viewingReview) return;
    const projectId = project.id;
    const view = viewRef.current;
    setSaving(true);
    try {
      const saved = await api.setWolfExportDecision({ projectId, unitId: selected.id, expectedRevision: selected.revision, useSource });
      if (projectRef.current !== projectId || viewRef.current !== view) return;
      if (selectedRef.current?.id === saved.id && selectedRef.current.revision === saved.revision) setSelected(saved);
      setResult(current => ({ ...current, units: current.units.map(unit =>
        unit.id === saved.id && unit.revision === saved.revision ? saved : unit) }));
      onNotice(useSource ? tr("已保存沿用原句的导出决定。") : tr("已撤销沿用原句的导出决定。"));
      await onRefresh();
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
    }
  }

  const progress = readProgress(project);
  const selectedCoverage = selected && !viewingReview ? reviewCoverageLabel(selected) : "";
  const carryoverAvailable = typeof api.versionCarryoverDetails === "function";
  const comparingCarryover = !viewingReview && carryoverView?.projectId === projectId && carryoverView.unitId === selected?.id;
  return (
    <>
      <Heading
        title={tr("文字工作台")}
        description={tr("查看上下文，编辑译文，导入或导出文字工作包。")}
      >
        {carryoverAvailable && <Button onClick={() => setCarryoverPicker(projectId)}>{tr("指定旧版本")}</Button>}
        <Button onClick={() => setVoicePanel({ projectId, unitId: viewingReview || loading ? undefined : selected?.id })}>
          {tr("人物用语卡")}
        </Button>
        <Button onClick={() => setExchange("import")}>
          <ArrowDownToLine size={16} />
          {tr("导入文字工作包")}
        </Button>
        <Button onClick={() => setExchange("export")}>
          <ArrowUpFromLine size={16} />
          {tr("导出文字工作包")}
        </Button>
      </Heading>
      <ProgressPanel progress={progress} compact onViewSceneReview={viewSceneResults} />
      {!progress && <ReviewCoverageStatus coverage={project.reviewCoverage} />}
      <ProjectWolfEncodingIssues project={project} onLocate={locate} />
      <div className="workbench-toolbar">
        <label className="search-field">
          <Search size={17} />
          <input
            aria-label={tr("搜索文字")}
            value={search}
            onChange={(event) => {
              setExactUnitId(undefined);
              setSearch(event.target.value);
              setOffset(0);
              setPageDraft("1");
            }}
            placeholder={tr("搜索原文、译文或条目编号")}
          />
        </label>
        <select
          aria-label={tr("筛选文字状态")}
          value={filter}
          onChange={(event) => changeFilter(event.target.value)}
        >
          <option value="all">{tr("全部文字")}</option>
          <option value="pending">{tr("待翻译")}</option>
          <option value="translated">{tr("已翻译")}</option>
          <option value="reviewed">{tr("场景已审")}</option>
          <option value="proofread">{tr("已定稿")}</option>
          <option value="needs_evidence">{tr("待核对疑点")}</option>
          <option value="skipped">{tr("待重试")}</option>
          <option value="changed">{tr("已修改")}</option>
        </select>
        <span className="muted">{result.total.toLocaleString(uiLocale)} {tr("条")}</span>
      </div>
      {viewingReview && <p className="workbench-view-note" role="status">
        <strong>{tr("场景已审")}</strong>{" · "}
        {tr("场景校对记录只读。已定稿的译文见“已定稿”。")}
        <Button variant="ghost" onClick={() => changeFilter("all")}>{tr("返回全部文字")}</Button>
      </p>}
      {project.total === 0 ? (
        project.status === "preparing" || project.status === "running" ? (
          <LoadingState title={tr("正在提取文字")} detail={tr("提取进度见“制作总览”。")} />
        ) : (
          <Empty title={tr("当前项目已提取 0 条文字")}>
            {tr("文字提取状态见“制作总览”。")}
          </Empty>
        )
      ) : (
        <div className={`workbench-grid ${mobileEditor ? "show-editor" : ""}`}>
          <section
            className="unit-list"
            aria-label={tr("文字条目列表")}
            aria-busy={loading}
          >
            {result.units.length ? (
              result.units.map((unit) => (
                <button
                  className={`unit-item ${selected?.id === unit.id ? "selected" : ""}`}
                  onClick={() => choose(unit)}
                  key={unit.id}
                >
                  <div>
                    <span className="tag">
                      {kindNames[unit.kind] || tr("其他游戏文字")}
                    </span>
                    <small
                      className={
                        unit.status === "pending" ? "muted" : "accent-text"
                      }
                    >
                      {viewingReview ? tr("场景已审") : reviewCoverageLabel(unit) || statusNames[unit.status]}
                    </small>
                  </div>
                  <strong>
                    {unit.translation || unit.source || tr("空文字条目")}
                  </strong>
                  <p>{unitListDetail(unit)}</p>
                </button>
              ))
            ) : (
              <div className="list-empty" role="status">
                {loading && <LoaderCircle size={18} className="spin" aria-hidden="true" />}
                {loading ? tr("正在检索文字…")
                  : filter === "proofread" && project.proofread === 0 && unfinishedReview ? <>
                    <strong>{tr("本轮校对尚未完成")}</strong>
                    <p>{tr("可先查看已保存的场景审阅记录。")}</p>
                    <Button onClick={viewSceneResults}>{tr("查看场景审阅结果")}</Button>
                  </> : viewingReview && result.sceneReview?.state === "changed" ? <>
                    <strong>{tr("已开始新一轮校对")}</strong>
                    <p>{tr("当前查看的轮次已结束，请重新选择本轮结果。")}</p>
                    <Button onClick={viewSceneResults}>{tr("查看本轮场景结果")}</Button>
                  </> : viewingReview ? (search.trim()
                    ? tr("没有符合搜索条件的场景审阅结果，请调整搜索词。")
                    : tr("尚无场景审阅记录。"))
                  : tr("找到 0 条文字。请调整搜索词或筛选条件。")}
              </div>
            )}
            <form className="pagination" aria-label={tr("文字列表分页")} onSubmit={jumpPage} noValidate>
              <Button
                aria-label={tr("上一页")}
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - pageSize))}
              >
                <ChevronLeft size={17} />
              </Button>
              <label className="page-jump-label">
                <span>{tr("第")}</span>
                <input
                  aria-label={tr("跳转页码")}
                  inputMode="numeric"
                  value={pageDraft}
                  disabled={loading || !pageCount}
                  onChange={(event) => setPageDraft(event.target.value)}
                />
                <span>/ {pageCount} {tr("页")}</span>
              </label>
              <Button type="submit" disabled={loading || !pageCount}>{tr("跳转")}</Button>
              <Button
                aria-label={tr("下一页")}
                disabled={offset + pageSize >= result.total || loading}
                onClick={() => setOffset(offset + pageSize)}
              >
                <ChevronRight size={17} />
              </Button>
              {loading && <span className="pagination-status" role="status">{tr("正在加载…")}</span>}
            </form>
          </section>
          <section className="unit-editor">
            {selected ? (
              <>
                <div className="editor-topline">
                  <button
                    className="mobile-back button ghost"
                    onClick={() => setMobileEditor(false)}
                  >
                    <ChevronLeft size={16} />
                    {tr("返回列表")}
                  </button>
                  <div>
                    <span className="tag gold">
                      {kindNames[selected.kind] || tr("其他游戏文字")}
                    </span>
                    <small>{tr("版本")} {selected.revision}</small>
                    {carryoverAvailable && !viewingReview && <Button variant="ghost" aria-expanded={comparingCarryover}
                      onClick={() => setCarryoverView(comparingCarryover ? undefined : { projectId, unitId: selected.id })}>
                      {tr("对照旧版定稿")}
                    </Button>}
                    {selected.review?.status !== "needs_evidence" && selectedCoverage && <small>{selectedCoverage}</small>}
                    {!viewingReview && selected.review?.status === "needs_evidence" && <small>{tr("此条有疑点。请修改后确认，或到总览重审疑点。")}</small>}
                  </div>
                  {!viewingReview && <Button
                    variant="primary"
                    disabled={!dirty}
                    busy={saving}
                    onClick={() => void save()}
                  >
                    <Save size={16} />
                    {checkReplacement ? tr("校验并保存替词") : tr("保存译文")}
                  </Button>}
                  {!viewingReview && <Button
                    variant="ghost"
                    title={tr("将此条译文和备注更新为已保存的最新版本")}
                    disabled={saving || loading}
                    onClick={() =>
                      dirty ? setReloadConfirm(true) : void readLatest()
                    }
                  >
                    <RefreshCw size={15} />
                    <span className="reload-text">{tr("读取已保存版本")}</span>
                  </Button>}
                  {!viewingReview && <Button
                    variant="ghost"
                    disabled={saving || loading}
                    onClick={() => void save('confirm')}
                  >
                    {tr("确认此条已核对")}
                  </Button>}
                </div>
                {comparingCarryover && <CarryoverComparison key={`${projectId}:${selected.id}`}
                  projectId={projectId} unitId={selected.id} targetVersion={textVersion} check={carryoverCheck}
                  registeredProjects={registeredProjects} disabled={dirty || saving || loading}
                  onDecided={async status => {
                    if (projectRef.current !== projectId) return;
                    if (status === "adopted") setReload(value => value + 1);
                    onNotice(status === "adopted" ? tr("已沿用为本版译文，核对后可定稿。") : tr("已记录不沿用的决定。"));
                    await onRefresh();
                  }}
                />}
                <div className="source-block" ref={sourceBlock} tabIndex={-1}>
                  <div className="source-block-head">
                    <div>
                      <h2>{tr("原文")}</h2>
                      <span className="unit-id">{selected.id}</span>
                    </div>
                    {!viewingReview && selected.kind === "dialogue" && <Button variant="ghost"
                      disabled={loading || saving} onClick={() => setVoicePanel({ projectId, unitId: selected.id, create: true })}>
                      {tr("从原句建卡")}
                    </Button>}
                  </div>
                  <p>{selected.source || tr("（空）")}</p>
                </div>
                <label className="field translation-field">
                  <span>
                    {viewingReview ? tr("场景校对译文") : tr("当前译文")}{" "}
                    {dirty && <small className="accent-text">{tr("本次修改待保存")}</small>}
                  </span>
                  <textarea
                    ref={editor}
                    aria-label={viewingReview ? tr("场景校对译文") : tr("当前译文")}
                    readOnly={viewingReview}
                    value={translation}
                    onChange={(event) => setTranslation(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        (event.ctrlKey || event.metaKey) &&
                        event.key === "Enter"
                      ) {
                        event.preventDefault();
                        void save();
                      }
                    }}
                    rows={7}
                    placeholder={tr("在这里填写译文")}
                  />
                </label>
                {!viewingReview && (currentEncodingIssue || decision) && (
                  <div className="wolf-export-decision">
                    <label>
                      <input type="checkbox" checked={decisionCurrent}
                        disabled={saving || loading || dirty || (!currentEncodingIssue && !decisionCurrent)}
                        onChange={event => void setUseSource(event.target.checked)} />
                      {tr("本次沿用原句")}
                    </label>
                    <p>{tr("勾选后，成品在此处使用原文，工作台保留当前译文。修改译文后需重新确认。")}</p>
                    {decision && <p>{tr`已记录版本 ${decision.revision} · ${new Date(decision.decidedAt).toLocaleString(uiLocale)}`}
                      {!decisionCurrent && <> · {tr("此决定已失效。重新生成可检查当前译文。")}</>}
                    </p>}
                  </div>
                )}
                {selected.tokens.length > 0 && (
                  <div className="token-strip">
                    <span>{tr("译文中按原顺序保留以下符号")}</span>
                    {selected.tokens.map((token, index) => (
                      <code key={`${token}-${index}`}>{token}</code>
                    ))}
                  </div>
                )}
                <label className="field">
                  <span>{tr("译者备注")}</span>
                  <textarea
                    aria-label={tr("译者备注")}
                    readOnly={viewingReview}
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    rows={2}
                    placeholder={tr("术语、疑点或校对说明")}
                  />
                </label>
                <details className="context-block" open>
                  <summary>{tr("上下文与位置")}</summary>
                  <Context value={selected.context} />
                </details>
                <div className="editor-footnote">
                  <Check size={14} />{viewingReview ? tr("场景记录只读。编辑译文请切换到“全部文字”。")
                    : <>{tr("Ctrl + Enter 保存译文与备注。")}
                      {selected.context.syncGroup ? tr("保存会同步关联位置的译文，备注仅限此条。") : ""}</>}
                </div>
              </>
            ) : (
              <Empty title={tr("选择一条文字")}>{tr("点击文字列表中的条目，查看原文和上下文。")}</Empty>
            )}
          </section>
        </div>
      )}
      {carryoverPicker === projectId && <CarryoverPicker key={projectId}
        projectId={projectId} registeredProjects={registeredProjects} onClose={() => setCarryoverPicker(undefined)}
        onBound={() => { setCarryoverPicker(undefined); setCarryoverCheck(value => value + 1); void onRefresh(); }}
      />}
      {voicePanel?.projectId === projectId && <VoiceMemoryPanel
        key={projectId}
        projectId={projectId}
        projectVersion={project.updatedAt}
        selectedUnitId={voicePanel.unitId}
        createOnOpen={voicePanel.create}
        onClose={() => setVoicePanel(undefined)}
        onLocate={unitId => locate({ unitId, focus: "source" })}
      />}
      {exchange && (
        <Exchange
          mode={exchange}
          project={project}
          onClose={() => setExchange(null)}
          onError={onError}
          onNotice={onNotice}
          onImported={async () => {
            setReload((value) => value + 1);
            await onRefresh();
          }}
        />
      )}
      {pendingUnit && (
        <Modal title={tr("切换前处理本次修改")} onClose={() => setPendingUnit(null)}>
          <p className="dialog-intro">
            {tr("当前修改未保存。切换将丢弃修改。")}
          </p>
          <div className="dialog-actions">
            <Button onClick={() => setPendingUnit(null)}>{tr("继续编辑")}</Button>
            <Button
              variant="danger"
              onClick={() => {
                setSelected(pendingUnit);
                setTranslation(pendingUnit.translation);
                setNotes(pendingUnit.notes);
                setMobileEditor(true);
                setPendingUnit(null);
              }}
            >
              {tr("放弃修改并切换")}
            </Button>
          </div>
        </Modal>
      )}
      {reloadConfirm && (
        <Modal
          title={tr("读取已保存版本")}
          onClose={() => setReloadConfirm(false)}
          busy={loading}
        >
          <p className="dialog-intro">
            {tr("读取最新译文与备注，将丢弃当前未保存的修改。")}
          </p>
          <div className="dialog-actions">
            <Button onClick={() => setReloadConfirm(false)} disabled={loading}>
              {tr("继续编辑")}
            </Button>
            <Button
              variant="primary"
              busy={loading}
              onClick={() => void readLatest()}
            >
              {tr("放弃修改并读取")}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}

function CarryoverPicker({ projectId, registeredProjects, onClose, onBound }: {
  projectId: string;
  registeredProjects: ProjectSummary[];
  onClose: () => void;
  onBound: () => void;
}) {
  const [binding, setBinding] = useState<VersionCarryoverBinding | null>();
  const [sourceId, setSourceId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const sources = registeredProjects.filter(item => item.id !== projectId);

  useEffect(() => {
    mounted.current = true;
    void api.versionCarryoverDetails({ projectId, limit: 0 }).then(result => {
      if (!mounted.current) return;
      setBinding(result.binding);
      setSourceId(result.binding?.sourceProjectId ?? "");
    }, failure => { if (mounted.current) setError(errorMessage(failure)); });
    return () => { mounted.current = false; };
  }, [projectId]);

  async function bind(sourceProjectId: string | null) {
    setBusy(true);
    setError("");
    try {
      await api.bindVersionCarryover({ projectId, sourceProjectId });
      if (mounted.current) onBound();
    } catch (failure) {
      if (!mounted.current) return;
      const code = (failure as { code?: string } | null)?.code;
      setError(code === "INVALID_CARRYOVER_BINDING" ? tr("请选择不同且仍可访问的已登记旧版本工程。")
        : code === "CARRYOVER_WORKSPACE_IDENTITY" ? tr("工程位置或数据库身份已改变，请重新连接工程。") : errorMessage(failure));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <Modal title={tr("指定旧版本")} busy={busy} error={error} onClose={onClose}>
    <p>{tr("请选择同一款游戏的旧版工程。确认后可逐条对照和沿用人工确认的译文。")}</p>
    <label className="field">
      <span>{tr("旧版本工程")}</span>
      <select value={sourceId} disabled={busy || binding === undefined} onChange={event => setSourceId(event.target.value)}>
        <option value="">{tr("选择已登记的工程")}</option>
        {binding && !sources.some(item => item.id === binding.sourceProjectId) &&
          <option value={binding.sourceProjectId} disabled>{tr("已绑定的旧版工程无法访问")}</option>}
        {sources.map(item => <option value={item.id} key={item.id}>{item.name} · {item.gameDir}</option>)}
      </select>
    </label>
    <div className="button-row">
      <Button variant="primary" busy={busy} disabled={binding === undefined || !sources.some(item => item.id === sourceId)
        || sourceId === binding?.sourceProjectId} onClick={() => void bind(sourceId)}>{tr("确认旧版本")}</Button>
      {binding && <Button disabled={busy} onClick={() => void bind(null)}>{tr("取消旧版绑定")}</Button>}
    </div>
  </Modal>;
}

const carryoverReasons: Record<string, string> = {
  unbound: tr("请先指定同一款游戏的旧版工程。"),
  'source-unavailable': tr("暂时无法读取旧版工程。"),
  'source-stale': tr("旧版定稿或来源证据已变化，请重新核对。"),
  'no-source': tr("没有找到证据完整的旧版人工定稿。"),
  'source-missing': tr("没有找到证据完整的旧版人工定稿。"),
  'semantic-mismatch': tr("两版的文字用途、角色、分支或上下文不同，或缺少对应证据。"),
  'binding-mismatch': tr("两版的控制符或格式参数无法逐项对应。"),
  'target-ineligible': tr("本版文字已有编辑、锁定或定稿记录。"),
  'target-edited': tr("本版文字已有编辑、锁定或定稿记录。"),
  'target-busy': tr("本版文字正在处理或等待补充证据。"),
  'terminology-conflict': tr("旧版译文与本版适用术语或锁定名称冲突。"),
  ambiguous: tr("找到多条旧版候选，需要人工核对。"),
  'sync-group': tr("关联位置中有文字无法沿用，需一起核对。"),
  'target-changed': tr("本版文字已变化，请重新对照。"),
  'target-unavailable': tr("暂时无法写入本版工程。"),
};

export function carryoverReason(reason?: string) {
  return (reason && carryoverReasons[reason]) || tr("当前证据不足，无法沿用。");
}

export function carryoverSourceLabel(name?: string, _fingerprint?: string) {
  return name || tr("旧版本");
}

export function CarryoverItemText({ item }: { item: VersionCarryoverItem }) {
  const status = {
    pending: tr("待审"),
    adopted: tr("已采纳"),
    rejected: tr("已拒绝"),
    invalid: tr("来源已失效"),
    blocked: tr("无法沿用"),
  }[item.status];
  const metaTitle = [item.sourceFingerprint, item.sourceRevision !== undefined ? tr`旧版修订 ${item.sourceRevision}` : ""].filter(Boolean).join(" · ");
  return <>
    <p title={metaTitle || undefined}><strong>{status}</strong>{(item.sourceName || item.sourceFingerprint) && <> · {carryoverSourceLabel(item.sourceName, item.sourceFingerprint)}</>}</p>
    {item.sourceTranslation !== undefined && <div className="source-block">
      <h2>{tr("旧版译文")}</h2><p>{item.sourceTranslation}</p>
    </div>}
    {item.status === "invalid" && <p>{tr("本版已沿用的译文仍然保留。")}</p>}
    {(item.reason || item.status === "blocked") && <p>{carryoverReason(item.reason)}</p>}
  </>;
}

function CarryoverComparison({ projectId, unitId, targetVersion, check, registeredProjects, disabled, onDecided }: {
  projectId: string;
  unitId: string;
  targetVersion: number | string;
  check: number;
  registeredProjects: ProjectSummary[];
  disabled: boolean;
  onDecided: (status: "adopted" | "rejected") => Promise<void>;
}) {
  const [preview, setPreview] = useState<{ item?: VersionCarryoverItem; bound: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const mounted = useRef(false);
  const otherVersions = registeredProjects.filter(item => item.id !== projectId)
    .map(item => `${item.id}:${item.textVersion ?? item.updatedAt}`).join("|");

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setPreview(undefined);
    void api.previewVersionCarryover({ projectId, unitId, limit: 1 }).then(result => {
      if (active) setPreview({ item: result.items[0], bound: !!result.binding });
    }, failure => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [projectId, unitId, targetVersion, otherVersions, check, refresh]);

  async function decide(action: "apply" | "reject") {
    const token = preview?.item?.token;
    if (!token || disabled || busy) return;
    setBusy(true);
    setError("");
    const input = { projectId, unitId, token };
    try {
      const result = await (action === "apply" ? api.applyVersionCarryover(input) : api.rejectVersionCarryover(input));
      if (result.status !== "blocked") await onDecided(result.status);
      else if (mounted.current) setError(carryoverReason(result.reason));
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      if (mounted.current) { setBusy(false); setRefresh(value => value + 1); }
    }
  }

  return <section className="wolf-export-decision" aria-label={tr("对照旧版定稿")}>
    {error && <p role="alert">{error}</p>}
    <div aria-live="polite">
      {preview?.item ? <CarryoverItemText item={preview.item} /> : preview ?
        <p>{carryoverReason(preview.bound ? "no-source" : "unbound")}</p> : !error && <p>{tr("正在核对旧版定稿…")}</p>}
    </div>
    <div className="button-row">
      {preview?.item?.status === "pending" && preview.item.token && <>
        <Button variant="primary" disabled={disabled} busy={busy} onClick={() => void decide("apply")}>{tr("采纳旧版译文")}</Button>
        <Button disabled={disabled || busy} onClick={() => void decide("reject")}>{tr("不沿用")}</Button>
      </>}
      <Button variant="ghost" disabled={busy} onClick={() => { setError(""); setRefresh(value => value + 1); }}>
        {tr("刷新旧版记录")}
      </Button>
    </div>
  </section>;
}

function Context({ value }: { value: Record<string, unknown> }) {
  const entries = Object.entries(value);
  if (!entries.length)
    return (
      <p className="muted spaced">{tr("此条无额外上下文。")}</p>
    );
  const labels: Record<string, string> = {
    file: value.member && value.carrier ? tr("工作文件") : tr("原文所在文件"),
    carrier: tr("游戏资源包"),
    member: tr("包内文件"),
    path: tr("位置"),
    map: tr("地图"),
    event: tr("事件"),
    speaker: tr("说话人"),
    scene: tr("场景"),
    before: tr("前文"),
    after: tr("后文"),
    branch: tr("分支"),
    page: tr("事件页"),
    previous: tr("前文"),
    next: tr("后文"),
    route: tr("路线"),
    command: tr("事件指令"),
    record: tr("记录编号"),
    field: tr("显示字段"),
    line: tr("行号"),
    column: tr("列号"),
    index: tr("序号"),
    label: tr("场景标签"),
    node: tr("场景节点"),
    property: tr("属性名称"),
    attribute: tr("属性名称"),
    code: tr("事件指令编号"),
    indent: tr("事件指令层级"),
    syncGroup: tr("需使用相同译文的关联组"),
    adaptationLocator: tr("补充文字在文件中的位置"),
    adaptationSourceHash: tr("原文内容校验值"),
    controlFingerprint: tr("控制符校验值"),
    protectedControlSyntax: tr("需保留的控制符规则"),
  };
  return (
    <dl className="context-values">
      {entries.map(([key, content]) => (
        <div key={key}>
          <dt>{labels[key] || key}</dt>
          <dd>
            {typeof content === "string" || typeof content === "number"
              ? String(content)
              : JSON.stringify(content, null, 2)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Exchange({
  mode,
  project,
  onClose,
  onError,
  onNotice,
  onImported,
}: {
  mode: "export" | "import";
  project: ProjectDetail;
  onClose: () => void;
  onError: (error: unknown) => void;
  onNotice: (notice: string) => void;
  onImported: () => Promise<void>;
}) {
  const [path, setPath] = useState(
    mode === "export"
      ? `${project.workspaceDir}\\${project.name}${uiLanguage === "en" ? "-text-package.zip" : "-文字工作包.zip"}`
      : "",
  );
  const [profile, setProfile] = useState<"json" | "text">("json");
  const [taskStage, setTaskStage] = useState<'translation' | 'proofreading'>(
    ['proofreading', 'review-issues'].includes(project.runMode ?? 'all') ? 'proofreading' : 'translation',
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [localError, setLocalError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!path.trim()) return;
    setBusy(true);
    setLocalError("");
    try {
      if (mode === "export") {
        await api.exportPackage({
          projectId: project.id,
          filePath: path.trim(),
          profile,
          taskStage,
        });
        onNotice(tr`文字工作包已保存到 ${path.trim()}`);
        onClose();
      } else {
        const imported = await api.importPackage({
          projectId: project.id,
          filePath: path.trim(),
        });
        setResult(imported);
        await onImported();
        onNotice(
          imported.conflicts.length
            ? tr`工作包有 ${imported.conflicts.length} 条冲突，本次整包暂不导入。请核对下方差异后重新导入。`
            : tr`已导入 ${imported.accepted} 条，沿用当前内容 ${imported.unchanged} 条。`,
        );
      }
    } catch (error) {
      setLocalError(errorMessage(error));
      onError(error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={mode === "export" ? tr("导出文字工作包") : tr("导入文字工作包")}
      error={localError}
      onClose={onClose}
      busy={busy}
    >
      <form onSubmit={(event) => void submit(event)}>
        <p className="dialog-intro">
          {mode === "export"
            ? tr("导出 ZIP 工作包，包含原文、译文和上下文，供外部翻译或校对。")
            : tr("选择处理后的 ZIP。译文或备注冲突时整包不导入，核对修改后重试。")}
        </p>
        <PathField
          label={mode === "export" ? tr("工作包保存位置") : tr("处理后的工作包")}
          kind={mode === "export" ? "save" : "package"}
          value={path}
          onChange={setPath}
          onError={onError}
        />
        {mode === "export" && (
          <label className="field">
            <span>{tr("本次工作阶段")}</span>
            <select aria-label={tr("工作包阶段")} value={taskStage}
              onChange={event => setTaskStage(event.target.value as 'translation' | 'proofreading')}>
              <option value="translation">{tr("初翻：填写目标文字的译文")}</option>
              <option value="proofreading">{tr("校对：审阅已有译文")}</option>
            </select>
            <small>{tr("导出不调用模型。校对包只包含已有译文。")}</small>
          </label>
        )}
        {mode === "export" && (
          <label className="field">
            <span>{tr("文字编辑格式")}</span>
            <select
              value={profile}
              onChange={(event) =>
                setProfile(event.target.value as "json" | "text")
              }
            >
              <option value="json">{tr("JSON（按字段填写译文和备注）")}</option>
              <option value="text">{tr("纯文字（在文本文件中填写译文）")}</option>
            </select>
          </label>
        )}
        {result && (
          <div className="import-result">
            <p>
              {tr("已导入")} <strong>{result.accepted}</strong> {tr("条，沿用当前内容")}{" "}
              <strong>{result.unchanged}</strong> {tr("条，需核对冲突")}{" "}
              <strong>{result.conflicts.length}</strong> {tr("条。")}{result.conflicts.length > 0 && tr("工作包未导入，项目未改动。请核对下方译文和备注差异，统一修改后重新导入。")}
            </p>
            {result.conflicts.map((conflict) => (
              <details key={conflict.id}>
                <summary>{conflict.id}</summary>
                <p>
                  <b>{tr("导出时的译文：")}</b>
                  {conflict.baseline}
                </p>
                <p>
                  <b>{tr("项目当前译文：")}</b>
                  {conflict.current}
                </p>
                <p>
                  <b>{tr("工作包内的新译文：")}</b>
                  {conflict.returned}
                </p>
              </details>
            ))}
          </div>
        )}
        <div className="dialog-actions">
          <Button onClick={onClose} disabled={busy}>
            {result ? tr("完成") : tr("取消")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!path.trim()}
          >
            {mode === "export" ? tr("导出工作包") : tr("校验并导入")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
