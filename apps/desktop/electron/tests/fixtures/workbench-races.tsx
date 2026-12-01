import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import type { WolfLocation } from "../../../src/WolfEncodingIssues";
import type {
  DesktopApi,
  Issue,
  ProjectDetail,
  ProjectSummary,
  TextUnit,
  VersionCarryoverBinding,
  VersionCarryoverItem,
  VersionCarryoverOutcome,
  VersionCarryoverPage,
  VoiceCard,
  VoiceEvidence,
  VoiceMemory,
  VoiceMemoryChange,
  VoiceRecordRoleMapStatus,
} from "../../../../../packages/contracts/index";

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => unknown) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (check()) return;
    await wait();
  }
  throw new Error("Editor fixture timed out");
}
const rows = ["A", "D"].map((translation, i) => ({
  id: `neutral-${i}`,
  source: `Source ${i}`,
  translation,
  notes: "",
  revision: 0,
  tokens: [],
  kind: "message",
  status: "translated",
  context: {},
})) as TextUnit[];
let pending: (() => void) | undefined;
let pendingRead: (() => void) | undefined;
let pendingPage: (() => void) | undefined;
let delayPage = false;
let listCalls = 0;
let listInputs: Parameters<DesktopApi["listText"]>[0][] = [];
let currentRows = rows;
let currentIssues: Issue[] = [];
let issueReads: Parameters<DesktopApi["listProjectIssues"]>[0][] = [];
let reviewedRows: TextUnit[] = [];
let reviewRoundId = "review-round";
let onRefresh = async () => {};
let notice = "";
let saveInputs: Parameters<DesktopApi["saveText"]>[0][] = [];
let decisionInputs: Parameters<DesktopApi["setWolfExportDecision"]>[0][] = [];
let exportInputs: Parameters<DesktopApi["exportPackage"]>[0][] = [];
const voiceSpeaker = { namespace: "actor", key: "1", label: "Ada", scope: "project" as const };
const emptyVoice = (): VoiceMemory => ({ version: 1, targetLanguage: "zh-CN", revision: 0, cards: [], roleMaps: [], history: [] });
let voiceMemory = emptyVoice();
let voiceInputs: VoiceMemoryChange[] = [];
let voiceSourceReads: Parameters<DesktopApi["readVoiceSource"]>[0][] = [];
let voiceEvidenceReads: Parameters<DesktopApi["readVoiceEvidence"]>[0][] = [];
let roleMap: VoiceRecordRoleMapStatus | undefined;
let staleEvidence = false;
const oldVersion = { id: "older-project", name: "Older Edition", gameDir: "C:\\fixture\\older-edition", textVersion: 1 } as ProjectSummary;
const oldFingerprint = "abc123def456abc123def456";
const oldTranslation = "人工核对过的旧版译文";
const sourceItem: VersionCarryoverItem = { unitId: rows[0].id, sourceName: oldVersion.name, sourceFingerprint: oldFingerprint,
  sourceUnitId: "old-unit", sourceRevision: 3, sourceTranslation: oldTranslation, status: "pending", token: "preview-token" };
let carryoverBinding: VersionCarryoverBinding | null = null;
let carryoverItem: VersionCarryoverItem | undefined;
let carryoverItems: VersionCarryoverItem[] = [];
let bindInputs: Parameters<DesktopApi["bindVersionCarryover"]>[0][] = [];
let previewInputs: Parameters<DesktopApi["previewVersionCarryover"]>[0][] = [];
let detailInputs: Parameters<DesktopApi["versionCarryoverDetails"]>[0][] = [];
let applyInputs: Parameters<DesktopApi["applyVersionCarryover"]>[0][] = [];
let rejectInputs: Parameters<DesktopApi["rejectVersionCarryover"]>[0][] = [];
let blockedApply: VersionCarryoverOutcome | undefined;
let deferPreview = false;
let releasePreview: (() => void) | undefined;

window.pinhao = {
  bindVersionCarryover: async input => {
    bindInputs.push(input);
    carryoverBinding = input.sourceProjectId ? { lineageId: "fixture-lineage", sourceProjectId: input.sourceProjectId,
      targetProjectId: input.projectId, method: "explicit", revision: 1 } : null;
    if (carryoverBinding) carryoverItem = { ...sourceItem };
    return { binding: carryoverBinding };
  },
  previewVersionCarryover: input => {
    previewInputs.push(input);
    const items = carryoverItem && carryoverItem.unitId === input.unitId ? [carryoverItem] : [];
    const page: VersionCarryoverPage = { binding: carryoverBinding, summaries: [], items, offset: 0, total: items.length };
    return deferPreview ? new Promise(resolve => { releasePreview = () => resolve(page); }) : Promise.resolve(page);
  },
  versionCarryoverDetails: async input => {
    detailInputs.push(input);
    const offset = input.offset ?? 0;
    const summaries = carryoverItems.length ? [{ sourceProjectId: oldVersion.id, sourceFingerprint: oldFingerprint, sourceName: oldVersion.name,
      pending: 8, adopted: 1, rejected: 1, invalid: 1 }] : [];
    const items = carryoverItems.slice(offset, offset + (input.limit ?? 10));
    return { binding: carryoverBinding, summaries, items, offset, total: carryoverItems.length };
  },
  applyVersionCarryover: async input => {
    applyInputs.push(input);
    if (blockedApply) return blockedApply;
    carryoverItem = { ...sourceItem, status: "adopted", token: undefined };
    currentRows = currentRows.map(row => row.id === input.unitId ? { ...row, status: "translated", translation: oldTranslation, revision: row.revision + 1 } : row);
    return { status: "adopted", count: 1 };
  },
  rejectVersionCarryover: async input => {
    rejectInputs.push(input);
    carryoverItem = { ...sourceItem, status: "rejected", token: undefined };
    return { status: "rejected", count: 1 };
  },
  listProjectIssues: async input => {
    issueReads.push(input);
    const matches = currentIssues.filter(issue =>
      !issue.resolvedAt && issue.wolfEncoding && (!input.unitId || input.unitId === issue.unitId)
      && (input.revision === undefined || input.revision === issue.revision)
      && (!input.sourceHash || input.sourceHash === issue.sourceHash)
      && (!input.sourceFingerprint || input.sourceFingerprint === issue.sourceFingerprint));
    return { total: matches.length, issues: matches.slice(input.offset, (input.offset ?? 0) + (input.limit ?? 6)) };
  },
  listText: (input) => {
    listCalls++;
    listInputs.push(input);
    if (input.unitId) {
      const units = currentRows.filter(row => row.id === input.unitId);
      return Promise.resolve({ units, total: units.length });
    }
    if (input.filter === "reviewed") {
      const changed = Boolean(input.reviewRoundId && input.reviewRoundId !== reviewRoundId);
      const search = input.search?.toLowerCase() || "";
      const matching = changed ? [] : reviewedRows.filter((row) =>
        !search || `${row.id} ${row.source} ${row.translation} ${row.notes}`.toLowerCase().includes(search));
      const start = input.offset || 0;
      const page = { units: matching.slice(start, start + (input.limit || 40)), total: matching.length,
        sceneReview: { roundId: reviewRoundId, state: changed ? "changed" as const : "saved" as const, committed: false } };
      return delayPage ? new Promise((resolve) => { pendingPage = () => resolve(page); }) : Promise.resolve(page);
    }
    if (input.search?.startsWith("neutral-"))
      return new Promise((resolve) => {
        pendingRead = () =>
          resolve({
            units: [{ ...rows[0], translation: "Latest", revision: 1 }],
            total: 1,
          });
      });
    const search = input.search?.toLowerCase() || "";
    const matching = currentRows.filter((row) =>
      (input.filter === "all" || !input.filter
        || input.filter === 'needs_evidence' && row.review?.status === 'needs_evidence'
        || (row.status === 'proofread' && row.review?.status === 'needs_evidence' ? 'translated' : row.status) === input.filter) &&
      (!search || `${row.source} ${row.translation}`.toLowerCase().includes(search)),
    );
    const start = input.offset || 0;
    const page = { units: matching.slice(start, start + (input.limit || 40)), total: matching.length };
    return delayPage
      ? new Promise((resolve) => { pendingPage = () => resolve(page); })
      : Promise.resolve(page);
  },
  saveText: (input) => {
    saveInputs.push(input);
    return new Promise((resolve) => {
      pending = () =>
        resolve({
          ...rows.find((row) => row.id === input.unitId)!,
          translation: input.translation,
          notes: input.notes,
          revision: input.expectedRevision + 1,
          locked: input.action === "confirm",
        });
    });
  },
  readVoiceMemory: async () => voiceMemory,
  readVoiceSource: async input => {
    voiceSourceReads.push(input);
    const unit = currentRows.find(row => row.id === input.unitId);
    if (!unit) return;
    return { unitId: unit.id, revision: unit.revision, source: unit.source, translation: unit.translation,
      speaker: voiceSpeaker, scopes: { speaker: ["record", "project"], relationship: [] },
      record: { carrier: "chapter-pack.zip", member: "dialogue.csv", fresh: true, roleMap,
        fields: [{ kind: "column", key: "who", value: "Ada" }, { kind: "column", key: "where", value: "Deck" }] } };
  },
  readVoiceEvidence: async input => {
    voiceEvidenceReads.push(input);
    const evidence = voiceMemory.cards.find(card => card.id === input.cardId)?.evidence[input.evidenceIndex ?? 0];
    if (evidence) return { evidence, fresh: !staleEvidence };
  },
  changeVoiceMemory: async input => {
    voiceInputs.push(input);
    if (input.expectedRevision !== voiceMemory.revision) throw new Error("Fixture received a stale ledger revision");
    const revision = voiceMemory.revision + 1;
    if (input.action === "confirmRoleMap") {
      roleMap = { id: "role-map", revision, state: "confirmed", roles: input.claim.roles };
    } else if (input.action === "create") {
      const evidence = input.claim.evidence.map((span): VoiceEvidence => {
        const unit = currentRows.find(row => row.id === span.unitId)!;
        return { ...span, source: unit.source.slice(span.start, span.end), revision: unit.revision, sourceHash: "original",
          sourceTextHash: "source-text", identityProofHash: "identity-proof",
          locator: { speaker: { slot: "speaker", basis: "fixture", location: { engine: "ZIP",
            carrier: "chapter-pack.zip", member: "dialogue.csv", objectKey: "row" }, source: { ordinal: 2 },
            resourceHash: "resource", originProofHash: "origin", proofHash: "role" }, blockKey: "block" } };
      });
      const card: VoiceCard = { id: "voice-card", revision: 1, actor: "human:local", state: "candidate",
        kind: input.claim.kind, facet: input.claim.facet, value: input.claim.value, subject: voiceSpeaker,
        scope: input.claim.scope ?? { type: "record" }, evidence };
      voiceMemory = { ...voiceMemory, cards: [card] };
    } else {
      const card = voiceMemory.cards.find(item => item.id === input.cardId)!;
      const state = { confirm: "confirmed", lock: "locked", revoke: "revoked", restore: "locked", rebind: "locked" } as const;
      voiceMemory = { ...voiceMemory, cards: [{ ...card, state: state[input.action], revision: card.revision + 1 }] };
    }
    voiceMemory = { ...voiceMemory, revision };
    return voiceMemory;
  },
  setWolfExportDecision: async input => {
    decisionInputs.push(input);
    const unit = currentRows.find(row => row.id === input.unitId)!;
    const saved = { ...unit, wolfExportDecision: input.useSource ? {
      action: "use-source" as const, revision: input.expectedRevision, sourceHash: unit.sourceHash,
      sourceFingerprint: "baseline", decidedAt: "2026-01-01T00:00:00Z",
    } : undefined };
    currentRows = currentRows.map(row => row.id === saved.id ? saved : row);
    return saved;
  },
  importPackage: async () => ({
    accepted: 0,
    unchanged: 1,
    conflicts: [{ id: "neutral-0", baseline: "A", current: "Local", returned: "Returned" }],
  }),
  exportPackage: async input => { exportInputs.push(input); return { path: input.filePath }; },
} as DesktopApi;
const { default: Workbench } = await import("../../../src/Workbench");
const { ProjectVersionCarryover } = await import("../../../src/App");
const project = {
  id: "neutral-project",
  total: 2,
  updatedAt: "neutral",
  textVersion: 1,
  issueCount: 0,
  issueVersion: 0,
  issueSummary: { outstandingTotal: 0, outstanding: 0, information: 0, resolved: 0, wolfEncoding: 0 },
} as ProjectDetail;
const container = document.createElement("div");
document.body.append(container);
let root: Root | undefined;
function render(next: ProjectDetail, initialLocation?: WolfLocation) {
  flushSync(() =>
    root!.render(
      <Workbench
        project={next}
        registeredProjects={[next, oldVersion]}
        initialLocation={initialLocation}
        onError={(error) => {
          throw error;
        }}
        onNotice={(value) => {
          notice = value;
        }}
        onRefresh={() => onRefresh()}
        onDirtyChange={() => {}}
      />,
    ),
  );
}
async function mount() {
  if (root) flushSync(() => root!.unmount());
  pending = undefined;
  pendingRead = undefined;
  pendingPage = undefined;
  delayPage = false;
  listCalls = 0;
  listInputs = [];
  currentRows = rows;
  currentIssues = [];
  issueReads = [];
  reviewedRows = [];
  reviewRoundId = "review-round";
  onRefresh = async () => {};
  notice = "";
  saveInputs = [];
  decisionInputs = [];
  exportInputs = [];
  voiceMemory = emptyVoice();
  voiceInputs = [];
  voiceSourceReads = [];
  voiceEvidenceReads = [];
  roleMap = undefined;
  staleEvidence = false;
  carryoverBinding = null;
  carryoverItem = undefined;
  carryoverItems = [];
  bindInputs = [];
  previewInputs = [];
  detailInputs = [];
  applyInputs = [];
  rejectInputs = [];
  blockedApply = undefined;
  deferPreview = false;
  releasePreview = undefined;
  root = createRoot(container);
  render(project);
  await until(
    () =>
      document.querySelector<HTMLTextAreaElement>('[aria-label="当前译文"]')
        ?.value === "A",
  );
}
function editor() {
  return document.querySelector<HTMLTextAreaElement>(
    '[aria-label="当前译文"]',
  )!;
}
async function type(value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!.call(editor(), value);
  editor().dispatchEvent(new Event("input", { bubbles: true }));
  await wait();
}
async function typeNotes(value: string) {
  const notes = document.querySelector<HTMLTextAreaElement>('[aria-label="译者备注"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(notes, value);
  notes.dispatchEvent(new Event("input", { bubbles: true }));
  await wait();
}
function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!button) throw new Error("Missing button: " + text);
  button.click();
}
async function mountVoiceRows() {
  await mount();
  currentRows = rows.map(row => ({ ...row, kind: "dialogue" }));
  render({ ...project, textVersion: 2 });
  await until(() => [...document.querySelectorAll("button")].some(button => button.textContent?.trim() === "从原句建卡"));
}
function closeVoicePanel() {
  document.querySelector<HTMLButtonElement>('dialog [aria-label="关闭对话框"]')!.click();
}
function voiceDialogContains(text: string) {
  return document.querySelector("dialog")?.textContent?.includes(text);
}
async function savePending() {
  await type("B");
  click("保存译文");
  await until(() => pending);
}
async function finish() {
  pending!();
  await until(() => notice.includes("译文与备注已保存"));
  await wait();
}

async function fill(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await wait();
}
function pageInput() {
  return document.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')!;
}
function arrow(label: string) {
  return document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
}
async function mountPages() {
  await mount();
  currentRows = Array.from({ length: 85 }, (_, index) => ({
    ...rows[index % 2], id: `page-${index}`, source: `Page source ${index}`,
    translation: `Page text ${index}`, status: index < 2 ? "proofread" : "translated",
  })) as TextUnit[];
  render({ ...project, total: 85, textVersion: 2 });
  await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 0");
}

function reviewProject(stage = "scene", reviewed = 2, id = reviewRoundId) {
  return { ...project, proofread: 0, reviewRound: { id, stage, total: 2, candidates: 1,
    progress: { total: 2, reviewed, skipped: 0 } },
    progress: { total: 2, counted: 2, done: 2, remaining: 0, percent: 100,
      phases: { pending: 0, translated: 2, proofread: 0, skipped: 0 } } } as ProjectDetail;
}
function filterText(value: string) {
  const select = document.querySelector<HTMLSelectElement>('[aria-label="筛选文字状态"]')!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function sceneEditor() {
  return document.querySelector<HTMLTextAreaElement>('[aria-label="场景校对译文"]');
}
async function mountReview(open = true) {
  await mount();
  reviewedRows = rows.map((row, index) => index ? row : { ...row, translation: "Scene saved", notes: "Saved review note" });
  render(reviewProject());
  await wait();
  if (open) {
    click("查看场景审阅结果");
    await until(() => sceneEditor()?.value === "Scene saved");
  }
}

async function mountCarryover() {
  await mount();
  currentRows = [{ ...rows[0], translation: "", status: "pending" }, rows[1]];
  render({ ...project, textVersion: 2 });
  await until(() => editor().value === "");
}

function carryoverPanel() {
  return document.querySelector('[aria-label="对照旧版定稿"]');
}

async function bindOlderProject() {
  click("指定旧版本");
  await until(() => document.querySelector<HTMLSelectElement>("dialog select:not(:disabled)"));
  const select = document.querySelector<HTMLSelectElement>("dialog select")!;
  if (select.value !== "" || [...select.options].some(option => option.value === project.id))
    throw new Error("The picker must explicitly choose a different registered project");
  select.value = oldVersion.id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  click("确认旧版本");
  await until(() => !document.querySelector("dialog"));
  if (bindInputs.length !== 1 || bindInputs[0].projectId !== project.id || bindInputs[0].sourceProjectId !== oldVersion.id)
    throw new Error("Binding must use the explicitly chosen registered project ID");
}

export async function runEditorChecks() {
  const cases = [
    [
      "workbench links an explicit older version and adopts one translation without approving it",
      async () => {
        await mountCarryover();
        click("对照旧版定稿");
        await until(() => carryoverPanel()?.textContent?.includes("请先指定同一款游戏的旧版工程"));
        if (bindInputs.length || applyInputs.length) throw new Error("Opening comparison must not bind or write");
        await bindOlderProject();
        await until(() => carryoverPanel()?.textContent?.includes(oldTranslation));
        const comparison = carryoverPanel()?.textContent ?? "";
        const comparisonTitle = carryoverPanel()?.querySelector("p[title]")?.getAttribute("title") ?? "";
        if (!comparison.includes(oldVersion.name) || !comparisonTitle.includes(oldFingerprint.slice(0, 12)) || !comparisonTitle.includes("旧版修订 3"))
          throw new Error("Old version identity and approval revision must accompany the translation");
        await type("Unsaved current draft");
        click("采纳旧版译文");
        if (applyInputs.length || editor().value !== "Unsaved current draft") throw new Error("Adoption must respect an unsaved local draft");
        await type("");
        click("采纳旧版译文");
        await until(() => editor().value === oldTranslation && carryoverPanel()?.textContent?.includes("已采纳"));
        if (applyInputs.length !== 1 || applyInputs[0].token !== sourceItem.token || applyInputs[0].unitId !== rows[0].id
          || currentRows[0].revision !== 1 || currentRows[0].status !== "translated" || saveInputs.length)
          throw new Error("Adoption must refresh the translated row once through its own command");
        carryoverItem = { ...sourceItem, status: "invalid", reason: "source-stale", token: undefined, sourceTranslation: undefined };
        click("刷新旧版记录");
        await until(() => carryoverPanel()?.textContent?.includes("来源已失效"));
        if (editor().value !== oldTranslation || currentRows[0].revision !== 1) throw new Error("Source review must preserve the adopted translation");
      },
    ],
    [
      "a rejection is explicit and survives reopening comparison and unlinking",
      async () => {
        await mountCarryover();
        await bindOlderProject();
        click("对照旧版定稿");
        await until(() => carryoverPanel()?.textContent?.includes(oldTranslation));
        click("不沿用");
        await until(() => carryoverPanel()?.textContent?.includes("已拒绝"));
        click("对照旧版定稿");
        await until(() => !carryoverPanel());
        click("对照旧版定稿");
        await until(() => carryoverPanel()?.textContent?.includes("已拒绝"));
        click("指定旧版本");
        await until(() => document.querySelector("dialog select:not(:disabled)"));
        click("取消旧版绑定");
        await until(() => bindInputs.length === 2 && !document.querySelector("dialog"));
        if (bindInputs[1].sourceProjectId !== null || rejectInputs.length !== 1 || rejectInputs[0].token !== sourceItem.token
          || applyInputs.length || editor().value || currentRows[0].revision) throw new Error("Only the explicit rejection or unlink may be stored");
      },
    ],
    [
      "comparison shows six blocked reasons and a stale apply leaves the current text untouched",
      async () => {
        await mountCarryover();
        await bindOlderProject();
        click("对照旧版定稿");
        await until(() => carryoverPanel()?.textContent?.includes(oldTranslation));
        blockedApply = { status: "blocked", reason: "source-stale", count: 0 };
        carryoverItem = { ...sourceItem, status: "blocked", reason: "source-stale", token: undefined, sourceTranslation: undefined };
        click("采纳旧版译文");
        await until(() => carryoverPanel()?.querySelector('[role="alert"]')?.textContent?.includes("旧版定稿或来源证据已变化"));
        for (const [reason, copy] of [
          ["source-unavailable", "暂时无法读取旧版工程"], ["source-stale", "旧版定稿或来源证据已变化"],
          ["semantic-mismatch", "文字用途、角色、分支或上下文不同"], ["binding-mismatch", "控制符或格式参数无法逐项对应"],
          ["target-edited", "已有编辑、锁定或定稿记录"], ["terminology-conflict", "适用术语或锁定名称冲突"],
        ]) {
          carryoverItem = { ...sourceItem, status: "blocked", reason, sourceTranslation: undefined, token: undefined };
          click("刷新旧版记录");
          await until(() => carryoverPanel()?.textContent?.includes(copy) && !carryoverPanel()?.textContent?.includes("采纳旧版译文"));
        }
        if (applyInputs.length !== 1 || rejectInputs.length || saveInputs.length || currentRows[0].revision || editor().value)
          throw new Error("Blocked comparison and stale apply must not edit the target or record a rejection");
      },
    ],
    [
      "the overview only fetches item pages after expanding a source version",
      async () => {
        await mount();
        carryoverItems = Array.from({ length: 11 }, (_, index) => ({ ...sourceItem, unitId: `candidate-${index}`,
          status: index === 10 ? "invalid" : index === 9 ? "rejected" : index === 8 ? "adopted" : "pending" }));
        let located: string | undefined;
        flushSync(() => root!.render(<ProjectVersionCarryover project={project} registeredProjects={[project, oldVersion]} onLocate={id => { located = id; }} />));
        await until(() => document.querySelector("details summary")?.textContent?.includes("待审 8 · 已采纳 1 · 已拒绝 1 · 失效 1"));
        if (detailInputs.length !== 1 || detailInputs[0].limit !== 0 || container.textContent?.includes(oldTranslation))
          throw new Error("Collapsed overview must only fetch grouped counts");
        document.querySelector<HTMLElement>("details summary")!.click();
        await until(() => document.querySelector('[data-unit-id="candidate-9"]'));
        if (detailInputs[1]?.sourceFingerprint !== oldFingerprint || detailInputs[1]?.sourceProjectId !== oldVersion.id
          || detailInputs[1]?.limit !== 10 || document.querySelector('[data-unit-id="candidate-10"]'))
          throw new Error("Expanded details must load the current source page only");
        click("下一页");
        await until(() => document.querySelector('[data-unit-id="candidate-10"]') && container.textContent?.includes("来源已失效"));
        (document.querySelector('[data-unit-id="candidate-10"]') as HTMLButtonElement).click();
        if (located !== "candidate-10" || detailInputs.at(-1)?.offset !== 10) throw new Error("Page two must locate the selected target unit");
      },
    ],
    [
      "a late old-version comparison cannot appear in another project with the same unit ID",
      async () => {
        await mountCarryover();
        await bindOlderProject();
        deferPreview = true;
        click("对照旧版定稿");
        await until(() => releasePreview);
        render({ ...project, id: "different-project" });
        releasePreview!();
        await wait();
        if (carryoverPanel() || container.textContent?.includes(oldTranslation) || applyInputs.length) throw new Error("Old comparison leaked across the project switch");
      },
    ],
    [
      "voice cards use selected source, retain drafts, and keep human translation confirmation separate",
      async () => {
        await mountVoiceRows();
        await type("Unsaved translation");
        await typeNotes("Unsaved note");
        click("从原句建卡");
        await until(() => document.querySelector("dialog input"));
        const snippet = document.querySelector<HTMLTextAreaElement>("dialog textarea")!;
        snippet.focus();
        snippet.setSelectionRange(0, 6);
        snippet.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }));
        await fill(document.querySelector<HTMLInputElement>("dialog input")!, "Dry tone");
        click("新建用语卡");
        await until(() => voiceDialogContains("待确认"));
        click("确认");
        await until(() => voiceDialogContains("已确认"));
        click("锁定");
        await until(() => voiceDialogContains("已锁定"));
        click("撤销");
        await until(() => voiceDialogContains("已撤销"));
        click("恢复");
        await until(() => document.querySelector('dialog [title="卡片版本 5"]'));
        const [create] = voiceInputs;
        const evidence = create?.action === "create" && create.claim.evidence[0];
        if (!evidence || evidence.unitId !== rows[0].id || evidence.start !== 0 || evidence.end !== 6 || evidence.expectedUnitRevision !== 0)
          throw new Error("Unexpected selected source span: " + JSON.stringify(evidence));
        if (voiceInputs.map(input => input.action).join() !== "create,confirm,lock,revoke,restore"
          || voiceInputs.some((input, index) => input.expectedRevision !== index || input.projectId !== project.id))
          throw new Error("Unexpected card mutations: " + JSON.stringify(voiceInputs));
        if (saveInputs.length || editor().value !== "Unsaved translation"
          || document.querySelector<HTMLTextAreaElement>('[aria-label="译者备注"]')?.value !== "Unsaved note")
          throw new Error("Card actions must preserve the unsaved translation and note");
        closeVoicePanel();
        click("确认此条已核对");
        await until(() => pending);
        pending!();
        await until(() => notice.includes("此条已确认"));
        if (saveInputs.length !== 1 || saveInputs[0].unitId !== rows[0].id || saveInputs[0].action !== "confirm"
          || voiceInputs.length !== 5 || voiceMemory.cards[0].state !== "locked")
          throw new Error("Translation confirmation must only send the selected translation revision");
      },
    ],
    [
      "voice source citations show provenance, find the exact row, and can be rebound when stale",
      async () => {
        await mountVoiceRows();
        click("从原句建卡");
        await until(() => document.querySelector("dialog input"));
        await fill(document.querySelector<HTMLInputElement>("dialog input")!, "Steady tone");
        click("新建用语卡");
        await until(() => voiceDialogContains("待确认"));
        click("锁定");
        await until(() => voiceDialogContains("已锁定"));
        closeVoicePanel();
        (document.querySelectorAll(".unit-item")[1] as HTMLButtonElement).click();
        await until(() => editor()?.value === "D");
        click("人物用语卡");
        await until(() => voiceDialogContains("已锁定"));
        click("查看原句依据");
        await until(() => voiceDialogContains("原句依据有效。"));
        if (!voiceDialogContains("chapter-pack.zip · dialogue.csv") || !voiceDialogContains(rows[0].source)
          || voiceEvidenceReads.at(-1)?.cardId !== "voice-card")
          throw new Error("The citation should include the original fragment and carrier/member location");
        click("跳转到原句");
        await until(() => !document.querySelector("dialog") && editor()?.value === "A" && document.activeElement?.classList.contains("source-block"));
        if (!listInputs.some(input => input.unitId === rows[0].id)) throw new Error("Citation navigation must fetch the exact unit ID");
        staleEvidence = true;
        voiceMemory = { ...voiceMemory, revision: voiceMemory.revision + 1,
          cards: voiceMemory.cards.map(card => ({ ...card, state: "stale", staleFrom: "locked", revision: card.revision + 1 })) };
        click("人物用语卡");
        await until(() => voiceDialogContains("依据已失效，请重新关联当前原句。"));
        click("查看原句依据");
        await until(() => voiceDialogContains("当前显示的是保存的片段。"));
        click("返回人物用语卡");
        await until(() => voiceDialogContains("依据已失效，请重新关联当前原句。"));
        click("重新关联原句");
        await until(() => document.querySelector("dialog textarea"));
        click("保存重新关联");
        await until(() => voiceDialogContains("已锁定"));
        if (voiceInputs.at(-1)?.action !== "rebind" || saveInputs.length) throw new Error("Evidence rebinding must use the card API");
      },
    ],
    [
      "a stale role map prompts reconfirmation of the selected source columns",
      async () => {
        await mountVoiceRows();
        roleMap = { id: "role-map", revision: 1, state: "stale", roles: {} };
        voiceMemory = { ...voiceMemory, revision: 1 };
        click("人物用语卡");
        await until(() => voiceDialogContains("角色列映射已失效"));
        click("选择角色列");
        await until(() => document.querySelectorAll("dialog select").length === 4);
        const [speaker, , block] = document.querySelectorAll<HTMLSelectElement>("dialog select");
        for (const [select, label] of [[speaker, "who"], [block, "where"]] as const) {
          select.value = [...select.options].find(option => option.textContent?.startsWith(label))!.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          await wait();
        }
        click("确认角色列");
        await until(() => voiceDialogContains("角色列已确认。"));
        const [input] = voiceInputs;
        if (input?.action !== "confirmRoleMap" || input.expectedRevision !== 1 || input.claim.unitId !== rows[0].id
          || input.claim.expectedUnitRevision !== 0 || JSON.stringify(input.claim.roles) !== '{"speaker":{"column":"who"},"block":{"column":"where"}}'
          || voiceSourceReads.at(-1)?.unitId !== rows[0].id || saveInputs.length)
          throw new Error("The role map should bind the selected record and fields without updating translations");
      },
    ],
    [
      "switching projects closes the voice panel and drops its captured source selection",
      async () => {
        await mountVoiceRows();
        click("从原句建卡");
        await until(() => document.querySelector("dialog input"));
        render({ ...project, id: "other-project", textVersion: 2 });
        await until(() => !document.querySelector("dialog"));
        render({ ...project, textVersion: 2 });
        await until(() => editor()?.value === "A");
        if (document.querySelector("dialog")) throw new Error("Returning to the project must not reopen its previous source form");
      },
    ],
    [
      "WOLF issues page individual losses and locate a supplementary character after a protected token",
      async () => {
        await mount();
        const target = { ...rows[1], revision: 8, sourceHash: "original", translation: "{{t0}}汉汉汉汉汉汉𠀀?", tokens: ["{{t0}}"] };
        currentRows = [rows[0], target];
        const characters = Array.from("汉汉汉汉汉汉𠀀", (character, i) => ({
          offset: i + 2, editorOffset: i + 6, character, codePoint: i < 6 ? "U+6C49" : "U+20000",
        }));
        const item = {
          id: "wolf-target", unitId: target.id, revision: target.revision, category: "wolf-encoding",
          sourceHash: target.sourceHash, sourceFingerprint: "baseline",
          message: "编码失败", severity: "error" as const, createdAt: "2026-01-01", wolfEncoding: {
            legacyId: "mps/second:1", file: "mps/second.json", targets: [["events", 2, "text"]],
            physicalFile: "Data/MapData/chapter2/scene.mps", pointer: "/events/2/text", location: "事件 2 · 页 1 · 命令 4",
            context: {}, encoding: "CP932", reason: "unencodable", resourceSha256: "resource", codecSha256: "codec", characters,
          },
        };
        currentIssues = [item];
        const state = { ...project, engine: "WOLF", textVersion: 2, sourceFingerprint: "baseline",
          issueCount: 1, issueVersion: 1, issueSummary: { ...project.issueSummary, outstandingTotal: 1, wolfEncoding: 1 },
        };
        render(state);
        await until(() => document.querySelectorAll(".wolf-encoding-issues li").length === 6);
        click("下一页");
        await until(() => document.querySelectorAll(".wolf-encoding-issues li").length === 1);
        const text = document.querySelector(".wolf-encoding-issues li")!.textContent!;
        for (const value of ["第 9 字", "𠀀 U+20000", item.wolfEncoding.physicalFile, item.wolfEncoding.pointer, item.wolfEncoding.location])
          if (!text.includes(value)) throw new Error("Missing WOLF location: " + value);
        click("定位译文");
        await until(() => editor()?.value === target.translation && document.activeElement === editor());
        if (listInputs.at(-1)?.unitId !== target.id || editor().value.slice(editor().selectionStart, editor().selectionEnd) !== "𠀀")
          throw new Error("The jump must select the reported code point in the correct unit");
        const box = () => document.querySelector<HTMLInputElement>(".wolf-export-decision input")!;
        await until(box);
        if (!issueReads.some(input => input.unitId === target.id && input.revision === 8
            && input.sourceHash === target.sourceHash && input.sourceFingerprint === "baseline" && input.limit === 1))
          throw new Error("Editor encoding lookup must target the selected revision");
        if (box().checked || decisionInputs.length) throw new Error("Falling back to the original must be opt-in");
        box().click();
        await until(() => box().checked && notice.includes("已保存沿用原句"));
        const [input] = decisionInputs;
        if (!input.useSource || input.expectedRevision !== 8 || input.unitId !== target.id || saveInputs.length || editor().value !== target.translation)
          throw new Error("The decision must preserve the accepted translation and address the current revision");
        flushSync(() => root!.unmount());
        root = createRoot(container);
        render(state, { unitId: target.id });
        await until(() => box()?.checked);
        if (listInputs.at(-1)?.unitId !== target.id || editor()?.value !== target.translation)
          throw new Error("A release receipt must open its exact saved unit");
        render({ ...state, sourceFingerprint: "different-baseline" });
        await until(() => !box().checked && box().disabled && document.querySelector(".wolf-export-decision")?.textContent?.includes("已失效"));
        currentRows = [rows[0], { ...currentRows[1], revision: 9 }];
        render({ ...state, textVersion: 3 });
        await until(() => !box().checked && box().disabled && document.querySelector(".wolf-export-decision")?.textContent?.includes("已失效"));
        await type("{{t0}}漢?");
        click("校验并保存替词");
        await until(() => pending);
        if (saveInputs[0].translation !== "{{t0}}漢?" || saveInputs[0].expectedRevision !== 9 ||
            !saveInputs[0].checkWolfEncoding || saveInputs[0].action !== "confirm" || decisionInputs.length !== 1)
          throw new Error("A replacement must use the normal revision-checked save");
        pending!();
        await until(() => notice.includes("替词已通过编码检查并保存"));
      },
    ],
    [
      "notes saving and explicit human confirmation carry distinct actions",
      async () => {
        await mount();
        const notes = document.querySelector<HTMLTextAreaElement>('[aria-label="译者备注"]')!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, 'Neutral unresolved identity note');
        notes.dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        click('保存译文');
        await until(() => saveInputs.length === 1);
        if (saveInputs[0].action !== 'save' || saveInputs[0].translation !== 'A') throw new Error('Notes-only save must not imply confirmation');
        await finish();
        if (!notice.includes('译文与备注已保存') || notice.includes('已校对') || notice.includes('已定稿')) throw new Error('Saving notice must not claim proofreading');
        click('确认此条已核对');
        await until(() => saveInputs.length === 2);
        if (saveInputs[1].action !== 'confirm') throw new Error('Human approval needs an explicit action');
        pending!();
        await until(() => notice.includes('此条已确认'));
      },
    ],
    [
      "saved scene reviews reuse read-only translation and notes without a second suggestions editor",
      async () => {
        await mountReview();
        if (document.querySelector('option[value="reviewed"]')?.textContent !== "场景已审" ||
          document.querySelector('option[value="proofread"]')?.textContent !== "已定稿")
          throw new Error("The filters must distinguish saved scenes from finalized translations");
        const progress = document.querySelector(".status-progress")?.textContent;
        if (!progress?.includes("场景已审 2 / 2 条") || !progress.includes("已定稿 0"))
          throw new Error("The workbench must show both the saved scene count and the finalized count");
        const fields = document.querySelectorAll<HTMLTextAreaElement>(".unit-editor textarea");
        if (fields.length !== 2 || !fields[0].readOnly || !fields[1].readOnly || fields[1].value !== "Saved review note")
          throw new Error("The existing translation and notes must show saved reviews read-only");
        if (document.querySelector(".unit-editor")?.textContent?.includes("保存译文") ||
          document.querySelector(".unit-editor")?.textContent?.includes("校对修改建议"))
          throw new Error("Saved reviews must not create an editable suggestions workflow");
        if (document.querySelectorAll(".unit-item").length !== 2)
          throw new Error("Reviewed text with no modifications must remain visible");
        sceneEditor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
        await wait();
        if (pending) throw new Error("Viewing a saved review triggered a formal text save");
        filterText("all");
        await until(() => editor()?.value === "A");
        if (editor().readOnly) throw new Error("The normal editor must remain editable");
      },
    ],
    [
      "zero completed reviews explain saved scene work even while searching and provide the existing view entry",
      async () => {
        await mountReview(false);
        filterText("proofread");
        await until(() => document.querySelector(".list-empty")?.textContent?.includes("本轮校对尚未完成"));
        await fill(document.querySelector<HTMLInputElement>('[aria-label="搜索文字"]')!, "nothing matches");
        await until(() => listInputs.at(-1)?.search === "nothing matches" &&
          document.querySelector(".unit-list")?.getAttribute("aria-busy") === "false");
        if (!document.querySelector(".list-empty")?.textContent?.includes("本轮校对尚未完成"))
          throw new Error("Searching hid the incomplete-round explanation");
        const entry = [...document.querySelectorAll<HTMLButtonElement>(".list-empty button")]
          .find(button => button.textContent?.includes("场景审阅结果"));
        if (!entry) throw new Error("The empty state must lead to already saved scene results");
        entry.click();
        await until(() => sceneEditor()?.value === "Scene saved");
      },
    ],
    [
      "entering saved scene reviews cannot discard or relabel an unsaved formal draft",
      async () => {
        await mountReview(false);
        await type("Local draft");
        click("查看场景审阅结果");
        await wait(250);
        if (editor()?.value !== "Local draft" || sceneEditor() || !notice.includes("保存"))
          throw new Error("The view entry must retain the unsaved formal draft and explain the next action");
        filterText("reviewed");
        await wait(250);
        if (editor()?.value !== "Local draft" || sceneEditor())
          throw new Error("The filter bypassed unsaved draft protection");
      },
    ],
    [
      "saved scene browsing stays on its scene and round when processing enters consistency",
      async () => {
        await mountReview();
        const before = listCalls;
        render(reviewProject("consistency", 1));
        await until(() => listCalls > before && !pageInput().disabled);
        if (sceneEditor()?.value !== "Scene saved" || listInputs.at(-1)?.filter !== "reviewed" ||
          listInputs.at(-1)?.reviewRoundId !== "review-round")
          throw new Error("A backend stage change silently replaced the chosen scene view");
      },
    ],
    [
      "a new round never silently replaces the pinned saved results",
      async () => {
        await mountReview();
        reviewRoundId = "next-review-round";
        reviewedRows = [{ ...rows[0], translation: "Next round saved" }];
        render(reviewProject("scene", 1));
        await until(() => document.querySelectorAll(".unit-item").length === 0 && pageInput().disabled);
        if (sceneEditor() || !document.querySelector(".list-empty")?.textContent?.includes("轮"))
          throw new Error("A changed round must explain why the old saved view is unavailable");
        click("查看场景审阅结果");
        await until(() => sceneEditor()?.value === "Next round saved");
        if (listInputs.at(-1)?.reviewRoundId !== reviewRoundId)
          throw new Error("Explicitly reopening must select the current round");
      },
    ],
    [
      "saved scene reviews keep the existing pagination and search behavior",
      async () => {
        await mountReview(false);
        reviewedRows = Array.from({ length: 85 }, (_, index) => ({ ...rows[index % 2], id: `saved-${index}`,
          source: `Saved source ${index}`, translation: `Saved scene text ${index}` }));
        click("查看场景审阅结果");
        await until(() => sceneEditor()?.value === "Saved scene text 0");
        await fill(pageInput(), "2");
        click("跳转");
        await until(() => sceneEditor()?.value === "Saved scene text 40");
        await fill(document.querySelector<HTMLInputElement>('[aria-label="搜索文字"]')!, "Saved scene text 82");
        await until(() => sceneEditor()?.value === "Saved scene text 82" && !pageInput().disabled);
        if (document.querySelectorAll(".unit-item").length !== 1 || pageInput().value !== "1")
          throw new Error("Saved scene search must use its own matching page count");
      },
    ],
    [
      "a late saved-review page cannot overwrite the normal formal editor",
      async () => {
        await mountReview(false);
        delayPage = true;
        click("查看场景审阅结果");
        await until(() => pendingPage);
        const oldPage = pendingPage!;
        delayPage = false;
        filterText("all");
        await until(() => editor()?.value === "A" && !editor().readOnly);
        oldPage();
        await wait();
        if (editor()?.value !== "A" || sceneEditor())
          throw new Error("A stale saved-review response contaminated the formal editor");
      },
    ],
    [
      "a late formal reload cannot corrupt same-ID saved scene text or trap the user in read-only mode",
      async () => {
        await mountReview(false);
        click("读取已保存版本");
        await until(() => pendingRead);
        click("查看场景审阅结果");
        await until(() => sceneEditor()?.value === "Scene saved");
        pendingRead!();
        await wait();
        if (sceneEditor()?.value !== "Scene saved" || document.querySelector(".translation-field small"))
          throw new Error("A formal reload contaminated the scene baseline or marked its read-only value dirty");
        click("返回全部文字");
        await until(() => editor()?.value === "A" && !editor().readOnly);
      },
    ],
    [
      "page typing is local until Enter or the jump button submits",
      async () => {
        await mountPages();
        if (pageInput().value !== "1" || !document.querySelector(".pagination")?.textContent?.includes("/ 3 页"))
          throw new Error("Pagination must display the current page and count");
        const before = listCalls;
        await fill(pageInput(), "3");
        await wait(250);
        if (listCalls !== before) throw new Error("Typing a page number sent a text query");
        pageInput().form!.requestSubmit();
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 80");
        if (listInputs.at(-1)?.offset !== 80) throw new Error("Enter did not load the requested page");
        await fill(pageInput(), "2");
        click("跳转");
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 40");
        if (listInputs.at(-1)?.offset !== 40) throw new Error("The jump button did not load page two");
      },
    ],
    [
      "arrow navigation synchronizes the page input and rejects invalid pages",
      async () => {
        await mountPages();
        arrow("下一页").click();
        await until(() => pageInput().value === "2" && !arrow("下一页").disabled);
        arrow("上一页").click();
        await until(() => pageInput().value === "1" && !arrow("下一页").disabled);
        const before = listCalls;
        for (const value of ["", "0", "4", "1.5", "abc"]) {
          notice = "";
          await fill(pageInput(), value);
          click("跳转");
          await wait();
          if (!notice.includes("1 到 3") || listCalls !== before)
            throw new Error(`Invalid page ${value} must explain the range without querying`);
        }
      },
    ],
    [
      "filtering resets the page and zero results disable jumping",
      async () => {
        await mountPages();
        await fill(pageInput(), "3");
        click("跳转");
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 80");
        const filter = document.querySelector<HTMLSelectElement>('[aria-label="筛选文字状态"]')!;
        filter.value = "proofread";
        filter.dispatchEvent(new Event("change", { bubbles: true }));
        await until(() => document.querySelectorAll(".unit-item").length === 2 && !pageInput().disabled);
        if (pageInput().value !== "1" || !document.querySelector(".pagination")?.textContent?.includes("/ 1 页"))
          throw new Error("Filtering must use the new page count");
        await fill(document.querySelector<HTMLInputElement>('[aria-label="搜索文字"]')!, "no matching source");
        await until(() => document.querySelector(".list-empty")?.textContent?.includes("找到 0 条文字"));
        if (pageInput().value !== "0" || !pageInput().disabled || !arrow("上一页").disabled || !arrow("下一页").disabled)
          throw new Error("An empty result cannot expose a navigable page");
      },
    ],
    [
      "jumping keeps unsaved translation and notes until a unit switch is confirmed",
      async () => {
        await mountPages();
        await type("Pending translation");
        const notes = document.querySelectorAll<HTMLTextAreaElement>(".unit-editor textarea")[1];
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(notes, "Pending notes");
        notes.dispatchEvent(new Event("input", { bubbles: true }));
        await wait();
        await fill(pageInput(), "2");
        click("跳转");
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 40");
        if (editor().value !== "Pending translation" || notes.value !== "Pending notes")
          throw new Error("Jumping discarded the pending editor content");
        document.querySelector<HTMLButtonElement>(".unit-item")!.click();
        await until(() => document.querySelector("dialog"));
        click("继续编辑");
        await wait();
        if (editor().value !== "Pending translation" || notes.value !== "Pending notes")
          throw new Error("Canceling the unit switch discarded the pending editor content");
      },
    ],
    [
      "background refresh keeps the unsubmitted page and stale page replies cannot win",
      async () => {
        await mountPages();
        await fill(pageInput(), "3");
        const before = listCalls;
        render({ ...project, total: 85, textVersion: 3 });
        await until(() => listCalls === before + 1 && !pageInput().disabled);
        if (pageInput().value !== "3") throw new Error("A background refresh erased the unsubmitted page");
        delayPage = true;
        click("跳转");
        await until(() => pendingPage);
        if (!pageInput().disabled || !arrow("下一页").disabled)
          throw new Error("Navigation must be disabled while a page is loading");
        const oldPage = pendingPage!;
        delayPage = false;
        await fill(document.querySelector<HTMLInputElement>('[aria-label="搜索文字"]')!, "Page source 0");
        await until(() => document.querySelectorAll(".unit-item").length === 1 && !pageInput().disabled);
        oldPage();
        await wait();
        if (pageInput().value !== "1" || document.querySelector(".unit-item strong")?.textContent !== "Page text 0")
          throw new Error("An obsolete page reply replaced the current search result");
      },
    ],
    [
      "a shrinking result returns to its final valid page",
      async () => {
        await mountPages();
        await fill(pageInput(), "3");
        click("跳转");
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Page text 80");
        currentRows = currentRows.slice(0, 41);
        render({ ...project, total: 41, textVersion: 3 });
        await until(() => pageInput().value === "2" && document.querySelector(".unit-item strong")?.textContent === "Page text 40");
        if (!arrow("下一页").disabled || listInputs.at(-1)?.offset !== 40)
          throw new Error("The list stayed beyond its final valid page");
      },
    ],
    [
      "workbench distinguishes sampled review coverage from actual review and human confirmation",
      async () => {
        await mount();
        const kinds = ['reviewed', 'representative', 'exempt', 'needs_evidence', 'human'] as const;
        currentRows = kinds.map((kind, index) => ({ ...rows[0], id: `coverage-${index}`, sourceHash: `source-${index}`,
          status: kind === 'reviewed' || kind === 'human' ? 'proofread' : 'translated',
          reviewCoverage: { kind, roundId: 'round', policyVersion: 'sampling', groupKey: 'group', representativeId: 'coverage-0',
            sourceHash: `source-${index}`, revision: 0, reason: 'fixture' },
        }));
        currentRows.push({ ...currentRows[2], id: 'stale', revision: 1 });
        render({ ...project, total: 6, textVersion: 2,
          reviewCoverage: { reviewed: 1, representative: 1, exempt: 1, needs_evidence: 1, human: 1 } });
        const labels = () => [...document.querySelectorAll('.unit-item small')].map(item => item.textContent).join(' · ');
        await until(() => labels() === '逐句校对 · 同组复用校对 · 低风险跳过 · 待确认疑点 · 人工确认 · 已翻译');
        const summary = document.querySelector('[aria-label="校对覆盖"]')?.textContent;
        if (summary !== '逐句校对 1 · 同组复用校对 1 · 低风险跳过 1 · 待确认疑点 1 · 人工确认 1') throw new Error('Coverage totals must match the disclosed categories');
        (document.querySelectorAll('.unit-item')[1] as HTMLButtonElement).click();
        await until(() => document.querySelector('.editor-topline')?.textContent?.includes('同组复用校对'));
      },
    ],
    [
      "unresolved review explains the retained text and the next user action",
      async () => {
        await mount();
        currentRows = rows.map((row, index) => index ? row : { ...row, review: { reviewId: 'neutral-review', reviewedAt: 'neutral', status: 'needs_evidence', issues: [] } });
        render({ ...project, textVersion: 2 });
        await until(() => document.querySelector('.unit-item small')?.textContent === '已审阅 · 需再核对');
        const text = document.querySelector('.editor-topline')?.textContent || '';
        if (editor().value !== currentRows[0].translation || !text.includes('疑点') || !text.includes('修改后确认') || !text.includes('总览重审疑点'))
          throw new Error('An unresolved review must say what is retained and where to act next');
      },
    ],
    [
      "external pending questions have a dedicated filter and never claim completed review",
      async () => {
        await mount();
        currentRows = rows.map((row, index) => index ? row : { ...row, status: 'proofread', review: {
          reviewId: 'external-question-neutral', reviewedAt: 'neutral', status: 'needs_evidence', issues: [],
        } });
        render({ ...project, textVersion: 2 });
        await until(() => document.querySelector('.unit-item small')?.textContent === '待确认 · 需再核对');
        filterText('needs_evidence');
        await until(() => listInputs.at(-1)?.filter === 'needs_evidence' && document.querySelectorAll('.unit-item').length === 1);
      },
    ],
    [
      "progress updates leave the text query untouched",
      async () => {
        await mount();
        for (let index = 1; index <= 3; index++) {
          render({ ...project, updatedAt: `progress-${index}` });
          await wait(250);
        }
        if (listCalls !== 1)
          throw new Error(`Progress-only updates made ${listCalls - 1} extra queries`);
      },
    ],
    [
      "a text version change refreshes saved text without a timestamp change",
      async () => {
        await mount();
        currentRows = rows.map((row, index) => index ? row : { ...row, translation: "Accepted" });
        render({ ...project, textVersion: 2 });
        await until(() => editor().value === "Accepted");
        if (listCalls !== 2) throw new Error("The text version must trigger one fresh query");
      },
    ],
    [
      "older project summaries still refresh through their timestamp",
      async () => {
        await mount();
        render({ ...project, textVersion: undefined });
        await until(() => listCalls === 2);
        currentRows = rows.map((row, index) => index ? row : { ...row, translation: "Legacy refresh" });
        render({ ...project, textVersion: undefined, updatedAt: "legacy-next" });
        await until(() => editor().value === "Legacy refresh");
      },
    ],
    [
      "a manual save refreshes the list through the returned text version",
      async () => {
        await mount();
        onRefresh = async () => {
          currentRows = rows.map((row, index) => ({
            ...row,
            translation: index ? "Linked change" : "B",
            revision: 1,
          }));
          render({ ...project, textVersion: 2 });
        };
        await savePending();
        await finish();
        await until(() => document.querySelectorAll(".unit-item strong")[1]?.textContent === "Linked change");
        if (listCalls !== 2 || editor().value !== "B")
          throw new Error("Saving must refresh linked rows without losing the saved selection");
      },
    ],
    [
      "a text version refresh retains the pending draft",
      async () => {
        await mount();
        await type("Local draft");
        currentRows = rows.map((row, index) => index ? row : { ...row, translation: "Remote change" });
        render({ ...project, textVersion: 2 });
        await until(() => document.querySelector(".unit-item strong")?.textContent === "Remote change");
        if (editor().value !== "Local draft" || !document.querySelector(".translation-field small"))
          throw new Error("A background text refresh replaced the pending draft");
      },
    ],
    [
      "a late page cannot replace same-ID text after switching projects",
      async () => {
        await mount();
        delayPage = true;
        render({ ...project, textVersion: 2 });
        await until(() => pendingPage);
        const oldPage = pendingPage!;
        delayPage = false;
        currentRows = rows.map((row, index) => index ? row : { ...row, translation: "Project B" });
        render({ ...project, id: "other-project", textVersion: 2 });
        await until(() => editor()?.value === "Project B");
        oldPage();
        await wait();
        if (editor().value !== "Project B")
          throw new Error("A stale project response replaced the same-ID selection");
      },
    ],
    [
      "typing during a save retains the newer draft",
      async () => {
        await mount();
        await savePending();
        await type("C");
        await finish();
        if (editor().value !== "C")
          throw new Error("The save response replaced the newer draft");
        if (!document.querySelector(".translation-field small"))
          throw new Error("The newer draft must remain dirty");
      },
    ],
    [
      "a completed save keeps the newly selected unit",
      async () => {
        await mount();
        await savePending();
        document.querySelectorAll<HTMLButtonElement>(".unit-item")[1].click();
        await wait();
        click("放弃修改并切换");
        await wait();
        await finish();
        if (
          editor().value !== "D" ||
          document.querySelector(".unit-id")?.textContent !== "neutral-1"
        )
          throw new Error("The save response reopened the previous unit");
      },
    ],
    [
      "reading the saved version preserves subsequent typing",
      async () => {
        await mount();
        click("读取已保存版本");
        await until(() => pendingRead);
        await type("C");
        pendingRead!();
        await wait();
        if (editor().value !== "C")
          throw new Error("The reload response replaced the newer draft");
      },
    ],
    [
      "reading a saved version keeps the newly selected unit",
      async () => {
        await mount();
        click("读取已保存版本");
        await until(() => pendingRead);
        document.querySelectorAll<HTMLButtonElement>(".unit-item")[1].click();
        await wait();
        pendingRead!();
        await wait();
        if (editor().value !== "D")
          throw new Error("The reload response reopened the previous unit");
      },
    ],
    [
      "switch confirmation explains pending translation and notes",
      async () => {
        await mount();
        await type("B");
        await typeNotes("Unsaved note");
        document.querySelectorAll<HTMLButtonElement>(".unit-item")[1].click();
        await wait();
        const dialog = document.querySelector("dialog")?.textContent || "";
        if (!dialog.includes("修改未保存") || !dialog.includes("切换将丢弃修改"))
          throw new Error("The switch prompt must explain what will be discarded");
        click("继续编辑");
        await wait();
        if (editor().value !== "B" || document.querySelector<HTMLTextAreaElement>('[aria-label="译者备注"]')?.value !== "Unsaved note")
          throw new Error("Continuing must retain the pending draft");
      },
    ],
    [
      "reload confirmation explains replacement of translation and notes",
      async () => {
        await mount();
        await type("B");
        await typeNotes("Unsaved note");
        click("读取已保存版本");
        await wait();
        const dialog = document.querySelector("dialog")?.textContent || "";
        if (!dialog.includes("最新译文与备注") || !dialog.includes("丢弃当前未保存的修改"))
          throw new Error("The reload prompt must identify both replaced fields");
        click("继续编辑");
        await wait();
        if (editor().value !== "B" || document.querySelector<HTMLTextAreaElement>('[aria-label="译者备注"]')?.value !== "Unsaved note")
          throw new Error("Canceling a reload must retain the pending draft");
      },
    ],
    [
      "export explains the package and both edit formats",
      async () => {
        await mount();
        click("导出文字工作包");
        await wait();
        const dialog = document.querySelector("dialog")?.textContent || "";
        for (const text of ["ZIP", "原文、译文和上下文", "JSON（按字段填写译文和备注）", "纯文字（在文本文件中填写译文）"])
          if (!dialog.includes(text))
            throw new Error("Missing export instruction: " + text);
      },
    ],
    [
      "offline package stage is selectable independently of JSON or text format without starting a model",
      async () => {
        await mount();
        click('导出文字工作包');
        await until(() => document.querySelector('[aria-label="工作包阶段"]'));
        const stage = document.querySelector<HTMLSelectElement>('[aria-label="工作包阶段"]')!;
        stage.value = 'proofreading'; stage.dispatchEvent(new Event('change', { bubbles: true }));
        const profile = [...document.querySelectorAll<HTMLSelectElement>('dialog select')].find(select => [...select.options].some(option => option.value === 'text'))!;
        profile.value = 'text'; profile.dispatchEvent(new Event('change', { bubbles: true }));
        await wait();
        click('导出工作包');
        await until(() => exportInputs.length === 1);
        if (exportInputs[0].taskStage !== 'proofreading' || exportInputs[0].profile !== 'text') throw new Error('Stage and format must both reach the export contract');
        await until(() => !document.querySelector('dialog'));
      },
    ],
    [
      "import conflicts explain the whole-package pause and next action",
      async () => {
        await mount();
        click("导入文字工作包");
        await wait();
        const input = document.querySelector<HTMLInputElement>("dialog .path-input input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fixture-returned.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await wait();
        click("校验并导入");
        await until(() => document.querySelector(".import-result"));
        const result = document.querySelector(".import-result")?.textContent || "";
        for (const text of ["工作包未导入", "项目未改动", "统一修改后重新导入", "导出时的译文", "项目当前译文", "工作包内的新译文"])
          if (!result.includes(text))
            throw new Error("Missing conflict instruction: " + text);
        if (!notice.includes("整包暂不导入"))
          throw new Error("The notice must not imply partial import success");
      },
    ],
  ] as const;
  const results = [];
  for (const [name, run] of cases) {
    try {
      await run();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, error: String(error) });
    }
  }
  root?.unmount();
  return results;
}
Object.assign(window, { runEditorChecks });
