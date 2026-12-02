import { tr } from "../../shared/ui-language.js";
import { useEffect, useState } from "react";
import type { ProjectDetail, ProjectSummary, VersionCarryoverPage, VersionCarryoverSummary } from "../../../../packages/contracts/index";
import { api, errorMessage } from "../api";
import { Button } from "../components";
import { CarryoverItemText, carryoverSourceLabel } from "./CarryoverItemText";

export function ProjectVersionCarryover({ project, registeredProjects, onLocate }: {
  project: ProjectDetail;
  registeredProjects: ProjectSummary[];
  onLocate: (unitId: string) => void;
}) {
  const [summary, setSummary] = useState<VersionCarryoverPage>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const projectId = project.id;
  const versions = JSON.stringify([project.textVersion ?? project.updatedAt,
    registeredProjects.filter(item => item.id !== projectId).map(item => [item.id, item.textVersion ?? item.updatedAt]), refresh]);

  useEffect(() => {
    if (typeof api.versionCarryoverDetails !== "function") return;
    let active = true;
    void api.versionCarryoverDetails({ projectId, limit: 0 }).then(result => {
      if (active) { setSummary(result); setError(""); }
    }, failure => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [projectId, versions]);

  if (!summary?.binding && !summary?.summaries.length && !error) return null;
  return <section className="panel">
    <div className="panel-heading">
      <h2>{tr("沿用旧版译文")}</h2>
      <Button variant="ghost" onClick={() => setRefresh(value => value + 1)}>{tr("刷新旧版记录")}</Button>
    </div>
    <p className="muted">{tr("展开下方旧版记录可定位条目，在「文字工作台」逐条对照采纳。")}</p>
    {error && <p role="alert">{error}</p>}
    {summary?.summaries.map(source => <CarryoverSourceDetails key={`${source.sourceProjectId}:${source.sourceFingerprint}`}
      projectId={projectId} source={source} versions={versions} onLocate={onLocate} />)}
    {summary?.binding && !summary.summaries.length && <p>{tr("暂无旧版译文沿用记录。")}</p>}
  </section>;
}

function CarryoverSourceDetails({ projectId, source, versions, onLocate }: {
  projectId: string;
  source: VersionCarryoverSummary;
  versions: string;
  onLocate: (unitId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { sourceProjectId, sourceFingerprint } = source;
  return <details className="checks" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary title={sourceFingerprint}>
      {carryoverSourceLabel(source.sourceName, sourceFingerprint)}
      <span>{tr`待审 ${source.pending} · 已采纳 ${source.adopted} · 已拒绝 ${source.rejected} · 失效 ${source.invalid}`}</span>
    </summary>
    {open && <CarryoverSourcePage projectId={projectId} sourceProjectId={sourceProjectId}
      sourceFingerprint={sourceFingerprint} versions={versions} onLocate={onLocate} />}
  </details>;
}

const carryoverPageSize = 10;

function CarryoverSourcePage({ projectId, sourceProjectId, sourceFingerprint, versions, onLocate }: {
  projectId: string;
  sourceProjectId: string;
  sourceFingerprint: string;
  versions: string;
  onLocate: (unitId: string) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<VersionCarryoverPage>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setPage(undefined);
    setError("");
    void api.versionCarryoverDetails({ projectId, sourceProjectId, sourceFingerprint, offset, limit: carryoverPageSize }).then(result => {
      if (!active) return;
      const lastOffset = Math.max(0, Math.ceil(result.total / carryoverPageSize) - 1) * carryoverPageSize;
      if (offset > lastOffset) setOffset(lastOffset);
      else setPage(result);
    }, failure => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [projectId, sourceProjectId, sourceFingerprint, versions, offset]);

  if (error) return <p role="alert">{error}</p>;
  if (!page) return <p role="status">{tr("正在读取旧版记录…")}</p>;
  if (!page.items.length) return <p>{tr("暂无旧版译文沿用记录。")}</p>;
  const previewText = (value: string | undefined, fallback: string) => {
    const flat = (value ?? "").replace(/\s+/g, " ").trim();
    if (!flat) return fallback;
    const chars = Array.from(flat);
    return chars.length > 24 ? `${chars.slice(0, 23).join("")}…` : flat;
  };
  return <>
    <ul>{page.items.map(item => <li key={`${item.unitId}:${item.sourceUnitId ?? ""}:${item.sourceRevision ?? ""}:${item.status}`}>
      <Button variant="ghost" title={item.unitId} data-unit-id={item.unitId} onClick={() => onLocate(item.unitId)}>
        {previewText(item.sourceTranslation, item.unitId)}
      </Button>
      <CarryoverItemText item={item} />
    </li>)}</ul>
    {page.total > carryoverPageSize && <div className="button-row">
      <Button disabled={!offset} onClick={() => setOffset(offset - carryoverPageSize)}>{tr("上一页")}</Button>
      <span aria-live="polite">{Math.floor(offset / carryoverPageSize) + 1} / {Math.ceil(page.total / carryoverPageSize)}</span>
      <Button disabled={offset + carryoverPageSize >= page.total} onClick={() => setOffset(offset + carryoverPageSize)}>{tr("下一页")}</Button>
    </div>}
  </>;
}
