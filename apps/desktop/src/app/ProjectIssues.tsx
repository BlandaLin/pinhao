import { tr } from "../../shared/ui-language.js";
import { useEffect, useState, type ReactNode } from "react";
import type { Issue, IssuePage, IssueQuery, ProjectDetail } from "../../../../packages/contracts/index";
import { api, errorMessage } from "../api";
import { Button } from "../components";
import WolfEncodingIssues, { type WolfLocation } from "../WolfEncodingIssues";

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
  const limit = filter === "wolf-encoding" ? 6 : 40;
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
