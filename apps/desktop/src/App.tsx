import { tr, uiMessage } from "../shared/ui-language.js";
import { lazy, startTransition, Suspense, useEffect, useRef, useState, type DragEvent } from "react";
import appMetadata from "../package.json";
import {
  Check,
  ChevronRight,
  CircleAlert,
  FolderOpen,
  HelpCircle,
  LoaderCircle,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  Upload,
  X,
} from "lucide-react";
import type { ProjectDetail, ProjectImport, Snapshot } from "../../../packages/contracts/index";
import { api, errorMessage, nativeDesktop } from "./api";
import { Button, Empty, LoadingState, Modal } from "./components";
import type { WolfLocation } from "./WolfEncodingIssues";
import WelcomeGuide, { hasSeenWelcome, rememberWelcome } from "./WelcomeGuide";
import { useTheme } from "./theme";
import EngineLabel from "./EngineLabel";
import { createChangeTracker, createRefreshQueue } from "./refresh-queue";
import CreateProject from "./app/CreateProject";
import ProjectLibrary from "./app/ProjectLibrary";
import ProjectOverview from "./app/ProjectOverview";
import { engineFor, pages, stageLabels, type Page } from "./app/navigation";

export { AdaptationOutcome, TechnicalBlockers } from "./app/ProjectOverview";
export { LcfVersion } from "./app/LcfVersion";
export { ProjectVersionCarryover } from "./app/ProjectVersionCarryover";

const SettingsPage = lazy(() => import("./Settings"));
const Workbench = lazy(() => import("./Workbench"));
const Release = lazy(() => import("./app/Release"));
const Assist = lazy(() => import("./Assist"));

export default function App() {
  const { theme, toggleTheme } = useTheme();
  const [route, setRoute] = useState<{
    page: Page;
    workbenchTarget?: { projectId: string; location: WolfLocation };
  }>({ page: "overview" });
  const { page, workbenchTarget } = route;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [guideOpen, setGuideOpen] = useState(() => !hasSeenWelcome());
  const [importDir, setImportDir] = useState("");
  const [dropRevision, setDropRevision] = useState(0);
  const [draggingGame, setDraggingGame] = useState(false);
  const [resolvingDrop, setResolvingDrop] = useState(false);
  const dragDepth = useRef(0);
  const [deleting, setDeleting] = useState<ProjectDetail | null>(null);
  const [executionProject, setExecutionProject] = useState<ProjectDetail | null>(null);
  const [removeWorkspace, setRemoveWorkspace] = useState(false);
  const [pendingPage, setPendingPage] = useState<Page | null>(null);
  const currentId = useRef(projectId);
  currentId.current = projectId;
  const refreshQueue = useRef<ReturnType<typeof createRefreshQueue> | null>(null);
  const currentPage = useRef(page);
  const snapshotKey = useRef("");
  const detailKey = useRef("");
  const detailSignature = useRef("");
  const editorDirty = useRef(false);

  function closeGuide() {
    rememberWelcome();
    setGuideOpen(false);
  }

  function setPage(next: Page, location?: WolfLocation) {
    if (next === page) {
      // A second click can keep the current page while another chunk is loading.
      setRoute(route);
      return true;
    }
    if (page === "workbench" && editorDirty.current) {
      setPendingPage(next);
      return false;
    }
    editorDirty.current = false;
    startTransition(() => setRoute({
      page: next,
      workbenchTarget: location ? { projectId, location } : undefined,
    }));
    return true;
  }

  async function loadWorkspace(force: boolean, projects: ReadonlySet<string>, changes: ReturnType<typeof createChangeTracker>) {
    try {
      const { changeCursor, ...next } = await api.snapshot();
      const missed = changes.snapshot(changeCursor);
      const key = JSON.stringify(next);
      if (key !== snapshotKey.current) { snapshotKey.current = key; setSnapshot(next); }
      const selected = next.projects.some((item) => item.id === currentId.current)
        ? currentId.current : next.projects[0]?.id;
      if (selected !== currentId.current) {
        currentId.current = selected || "";
        setProjectId(selected || "");
        setProject(null);
        detailKey.current = "";
        detailSignature.current = "";
      }
      const summaryKey = JSON.stringify(next.projects.find((item) => item.id === selected));
      const needsDetail = !["library", "settings"].includes(currentPage.current);
      if (selected && needsDetail && (force || missed || projects.has(selected) || detailKey.current !== summaryKey)) {
        const detail = await api.getProject({ projectId: selected, summaryOnly: true });
        if (!currentId.current) setProjectId(selected);
        if (!currentId.current || currentId.current === selected) {
          detailKey.current = summaryKey;
          const signature = JSON.stringify(detail);
          if (signature !== detailSignature.current) { detailSignature.current = signature; setProject(detail); }
        }
      } else if (!selected) setProject(null);
    } catch (failure) {
      detailKey.current = "";
      setError(errorMessage(failure));
    }
  }

  function refresh() {
    return refreshQueue.current?.request() ?? Promise.resolve();
  }

  useEffect(() => {
    const changes = createChangeTracker();
    const queue = createRefreshQueue((force, projects) => loadWorkspace(force, projects, changes));
    refreshQueue.current = queue;
    const unsubscribe = api.onChanged?.(change => queue.notify(changes.notification(change)));
    void queue.request();
    const timer = window.setInterval(() => queue.notify(), 2000);
    return () => {
      window.clearInterval(timer);
      unsubscribe?.();
      queue.dispose();
      refreshQueue.current = null;
    };
  }, []);

  useEffect(() => {
    setProject(null);
    detailKey.current = "";
    detailSignature.current = "";
    void refresh();
  }, [projectId]);

  useEffect(() => {
    currentPage.current = page;
    void refresh();
  }, [page]);

  async function action<T>(
    name: string,
    operation: () => Promise<T>,
    message?: string,
  ): Promise<T | undefined> {
    setBusy(name);
    setError("");
    setNotice("");
    try {
      const result = await operation();
      if (message) setNotice(message);
      await refresh();
      return result;
    } catch (failure) {
      setError(errorMessage(failure));
      if ((failure as { code?: string } | null)?.code === "WOLF_TEXT_ENCODING") await refresh();
      return undefined;
    } finally {
      setBusy("");
    }
  }

  function selectProject(id: string) {
    if (setPage("overview")) {
      currentId.current = id;
      setProjectId(id);
    }
  }
  async function importProject(input: ProjectImport) {
    const created = await action("create", () => api.beginProject(input));
    if (created) {
      currentId.current = created.id;
      setProjectId(created.id);
      setProject(created);
      setPage("overview");
      setCreating(false);
      setImportDir("");
    }
  }
  async function reconnectProject() {
    const result = await action("reconnect", async () => {
      const workspaceDir = await api.chooseDirectory({ title: tr("选择拼好工程文件夹") });
      return workspaceDir ? api.reconnectProject({ workspaceDir }) : undefined;
    });
    if (result) {
      selectProject(result.id);
      setNotice(tr("工程已打开。点击“继续制作”后调用模型。"));
    }
  }
  function fileDrag(event: DragEvent) {
    return Array.from(event.dataTransfer.types).includes("Files");
  }
  function dragEnter(event: DragEvent) {
    if (!fileDrag(event)) return;
    event.preventDefault();
    dragDepth.current++;
    setDraggingGame(true);
  }
  function dragLeave(event: DragEvent) {
    if (!fileDrag(event)) return;
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDraggingGame(false);
  }
  async function dropGame(event: DragEvent) {
    if (!fileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth.current = 0;
    setDraggingGame(false);
    if (busy === "create" || resolvingDrop) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length !== 1) {
      setError(tr("每次拖入一个游戏文件夹或启动程序"));
      return;
    }
    setResolvingDrop(true);
    try {
      if (!window.pinhao?.resolveDroppedGame) throw new Error(tr("请在桌面版中拖入游戏，或在下方填写游戏目录"));
      const selection = await window.pinhao.resolveDroppedGame(files[0]);
      setError("");
      setImportDir(selection.gameDir);
      setDropRevision((revision) => revision + 1);
      closeGuide();
      setCreating(true);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setResolvingDrop(false); }
  }
  const selected = snapshot?.projects.find((item) => item.id === projectId);
  const engine = engineFor(snapshot?.engines || [], project?.engine);
  const active =
    project?.status === "running" || project?.status === "preparing";

  const workspaceLoading = <LoadingState title={tr("正在连接工作空间")} detail={tr("正在读取项目与设置，准备你的工作空间。")} />;

  return (
    <div className="app"
      onDragEnter={dragEnter}
      onDragLeave={dragLeave}
      onDragOver={(event) => {
        if (fileDrag(event)) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }
      }}
      onDrop={(event) => void dropGame(event)}
    >
      {draggingGame && !creating && (
        <div className="game-drop-overlay" role="status">
          <Upload size={42} />
          <strong>{tr("松开以导入游戏")}</strong>
          <span>{tr("游戏文件夹、启动程序或快捷方式")}</span>
        </div>
      )}
      <aside className="sidebar">
        <button
          className="brand"
          onClick={() => setPage("overview")}
          aria-label={tr("拼好汉化首页")}
        >
          <img src="./pinhao-logo.png" className="brand-mark" alt={tr("拼好汉化")} />
          <span className="brand-copy">
            <strong>{tr("拼好汉化")}</strong>
            <small>{tr("把故事，带到眼前")}</small>
          </span>
        </button>
        <button className="project-switch" onClick={() => setPage("library")}>
          <FolderOpen size={19} />
          <span>
            <strong>{selected?.name || tr("选择一个游戏")}</strong>
            <small>
              {selected ? <EngineLabel engine={selected.engine} label={engineFor(snapshot?.engines || [], selected.engine)?.name} /> : tr("从游戏目录开始")}
            </small>
          </span>
          <ChevronRight size={15} />
        </button>
        <nav aria-label={tr("主导航")}>
          {pages.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              aria-label={label}
              className={`nav-item ${page === id ? "active" : ""}`}
              onClick={() => setPage(id)}
              aria-current={page === id ? "page" : undefined}
            >
              <Icon size={19} />
              <span>{label}</span>
              {id === "library" && Boolean(snapshot?.projects.length) && (
                <small>{snapshot?.projects.length}</small>
              )}
            </button>
          ))}
        </nav>
        <button className="nav-item tutorial-link" aria-label={tr("使用教程")} title={tr("使用教程")}
          onClick={() => setGuideOpen(true)}>
          <HelpCircle size={19} /><span>{tr("使用教程")}</span>
        </button>
        <div className="sidebar-bottom">
          <button type="button" className="theme-toggle" onClick={toggleTheme}
            aria-label={theme === "dark" ? tr("当前深夜模式，切换到日间模式") : tr("当前日间模式，切换到深夜模式")}
            title={theme === "dark" ? tr("切换到日间模式") : tr("切换到深夜模式")}>
            {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
            <span>{theme === "dark" ? tr("日间模式") : tr("深夜模式")}</span>
          </button>
          <span className="seal-line">{tr("免费开源")}</span>
          <small>{tr("拼好汉化 ·")} {appMetadata.version}</small>
        </div>
      </aside>
      <div className="workspace">
        <div className="topbar">
          <div>
            <span>{tr("工作空间")}</span>
            <ChevronRight size={14} />
            <strong>{pages.find((item) => item.id === page)?.label}</strong>
          </div>
          <button
            className="icon-button"
            title={tr("刷新项目")}
            aria-label={tr("刷新项目")}
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        <main>
          {error && (
            <div role="alert" className="banner error">
              <CircleAlert size={18} />
              <span>{error}</span>
              <button
                className="icon-button"
                aria-label={tr("关闭错误提示")}
                onClick={() => setError("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          {notice && (
            <div role="status" className="banner success">
              <Check size={18} />
              <span>{notice}</span>
              <button
                className="icon-button"
                aria-label={tr("关闭完成提示")}
                onClick={() => setNotice("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          <Suspense fallback={workspaceLoading}>
            {!snapshot ? (
              workspaceLoading
            ) : page === "library" ? (
              <ProjectLibrary
                snapshot={snapshot}
                projectId={projectId}
                busy={busy}
                onCreate={() => setCreating(true)}
                onReconnect={() => void reconnectProject()}
                onSelect={selectProject}
              />
            ) : page === "settings" ? (
              <SettingsPage
                settings={snapshot.settings}
                fonts={snapshot.fonts || []}
                busy={busy}
                onError={(failure) => setError(errorMessage(failure))}
                onSave={(settings) =>
                  action(
                    "settings",
                    () => api.saveSettings(settings),
                    tr("设置已保存"),
                  )
                }
                onTest={(role) =>
                  action(`test-${role || "shared"}`, () =>
                    api.testConnection({ role: role || "shared" }),
                  )
                }
              />
            ) : !project && projectId ? (
              <LoadingState title={tr("正在读取项目")} detail={tr("正在整理文字进度与制作记录。")} />
            ) : !project ? (
              <Empty
                title={tr("选择游戏，开始制作")}
                action={
                  !projectId && (
                    <Button variant="primary" onClick={() => setCreating(true)}>
                      <Plus size={17} />
                      {tr("导入游戏")}
                    </Button>
                  )
                }
              >
                {tr("导入游戏目录后，在这里管理翻译、校对与成品。")}
              </Empty>
            ) : page === "workbench" ? (
              <Workbench
                project={project}
                registeredProjects={snapshot?.projects}
                initialLocation={workbenchTarget?.projectId === project.id ? workbenchTarget.location : undefined}
                onError={(failure) => setError(errorMessage(failure))}
                onNotice={setNotice}
                onRefresh={refresh}
                onDirtyChange={(dirty) => {
                  editorDirty.current = dirty;
                  if (dirty) setRoute(route);
                }}
              />
            ) : page === "release" ? (
              <Release
                project={project}
                onLocate={location => setPage("workbench", location)}
                onOpenAssist={() => setPage("assist")}
                error={error}
                busy={busy}
                action={action}
                onError={(failure) => setError(errorMessage(failure))}
              />
            ) : page === "assist" ? (
              <Assist
                project={project}
                engine={engine}
                onError={(failure) => setError(errorMessage(failure))}
              />
            ) : (
              <ProjectOverview
                project={project}
                registeredProjects={snapshot.projects}
                textRequestBudget={snapshot.settings.textRequestBudget}
                engine={engine}
                active={active}
                busy={busy}
                action={action}
                setPage={setPage}
                importProject={importProject}
                onDelete={() => { setRemoveWorkspace(false); setDeleting(project); }}
                onRequestExecution={() => setExecutionProject(project)}
              />
            )}
          </Suspense>
        </main>
        <footer className="app-footer">
          <span role="status" className="workspace-status">
            {active ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <i className={snapshot ? "connected" : ""} />}
            <span className="workspace-status-text">
            {active
              ? `${project.name} · ${uiMessage(stageLabels[project.stage] || project.stage)}`
              : resolvingDrop ? tr("正在识别拖入的游戏")
              : snapshot
              ? nativeDesktop
                ? tr("项目保存在本机")
                : tr("浏览器预览")
              : tr("正在连接")}
            </span>
          </span>
          <span>{tr("拼好汉化 · 免费开源")}</span>
        </footer>
      </div>
      {snapshot && guideOpen && !creating && (
        <WelcomeGuide onClose={closeGuide} onConfigure={() => {
          closeGuide();
          setPage("settings");
        }} />
      )}
      {creating && (
        <CreateProject
          initialGameDir={importDir}
          dropRevision={dropRevision}
          dragging={draggingGame}
          busy={busy === "create"}
          error={error}
          onClose={() => { setCreating(false); setImportDir(""); setDraggingGame(false); dragDepth.current = 0; }}
          onError={(failure) => setError(errorMessage(failure))}
          onCreate={importProject}
        />
      )}
      {deleting && (
        <Modal title={tr("删除项目")} error={error} busy={busy === "delete"} onClose={() => setDeleting(null)}>
          <p className="dialog-intro">
            {tr("删除《")}{deleting.name}{tr("》的项目记录、译文、备注和修订。先停止任务，保留原游戏、成品和存档。")}
          </p>
          <label className="toggle-line">
            <input type="checkbox" checked={removeWorkspace} onChange={(event) => setRemoveWorkspace(event.target.checked)} />
            <div><strong>{tr("同时清理工作目录")}</strong><small>{tr("清理提取文件和临时缓存，保留成品和检测到的存档")}</small></div>
          </label>
          <div className="dialog-actions">
            <Button onClick={() => setDeleting(null)} disabled={Boolean(busy)}>{tr("取消")}</Button>
            <Button variant="danger" busy={busy === "delete"}
              onClick={async () => {
                const result = await action("delete", () => api.deleteProject({ projectId: deleting.id, removeWorkspace }), tr("项目记录已删除，原版游戏和已生成成品已保留"));
                if (result) {
                  setDeleting(null);
                  setPage("library");
                }
              }}
            >{tr("确认删除")}</Button>
          </div>
        </Modal>
      )}
      {executionProject && (
        <Modal title={tr("允许技术助手运行脚本")} error={error} busy={busy === "workspace-execution"} onClose={() => setExecutionProject(null)}>
          <p className="dialog-intro">{tr("为《")}{executionProject.name}{tr("》启用技术脚本，用于调查资源和编写适配器。")}</p>
          <p>{tr("脚本拥有当前 Windows 用户的文件与网络权限，默认在游戏工作副本中运行，不接收 API 密钥。仅授权此项目，暂停后可撤销。")}</p>
          <div className="dialog-actions">
            <Button disabled={Boolean(busy)} onClick={() => setExecutionProject(null)}>{tr("继续使用内置工具")}</Button>
            <Button variant="primary" busy={busy === "workspace-execution"} onClick={async () => {
              const granted = await action("workspace-execution", () => api.setWorkspaceExecution({ projectId: executionProject.id, granted: true }), tr("本项目已启用技术脚本执行"));
              if (granted) setExecutionProject(null);
            }}>{tr("授权并启用")}</Button>
          </div>
        </Modal>
      )}
      {pendingPage && (
        <Modal title={tr("处理译文修改")} onClose={() => setPendingPage(null)}>
          <p className="dialog-intro">
            {tr("当前译文有修改。请选择继续编辑，或放弃本次修改后离开。")}
          </p>
          <div className="dialog-actions">
            <Button onClick={() => setPendingPage(null)}>{tr("继续编辑")}</Button>
            <Button
              variant="danger"
              onClick={() => {
                editorDirty.current = false;
                startTransition(() => setRoute({ page: pendingPage }));
                setPendingPage(null);
              }}
            >
              {tr("放弃修改并离开")}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
