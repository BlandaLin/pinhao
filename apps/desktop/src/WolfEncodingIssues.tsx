import { useMemo, useState } from "react";
import type { Issue, WolfEncodingDiagnostic } from "../../../packages/contracts/index";
import { tr } from "../shared/ui-language.js";
import { Button } from "./components";

type Loss = WolfEncodingDiagnostic["characters"][number];
export interface WolfLocation {
  unitId: string;
  revision?: number;
  loss?: Loss;
}

export default function WolfEncodingIssues({ issues, onLocate }: {
  issues: Issue[];
  onLocate: (location: WolfLocation) => void;
}) {
  const [page, setPage] = useState(0);
  const rows = useMemo(() => {
    const result: { issue: Issue; detail: WolfEncodingDiagnostic; loss?: Loss }[] = [];
    for (const issue of issues) {
      const detail = issue.wolfEncoding;
      if (issue.resolvedAt || !detail) continue;
      if (detail.characters.length) {
        for (const loss of detail.characters) result.push({ issue, detail, loss });
      } else result.push({ issue, detail });
    }
    return result;
  }, [issues]);
  if (!rows.length) return null;
  const size = 6;
  const pages = Math.ceil(rows.length / size);
  const current = Math.min(page, pages - 1);
  return (
    <section className="panel wolf-encoding-issues" aria-label={tr("待处理的编码问题")}>
      <div className="panel-heading">
        <h2>{tr("待处理的编码问题")}</h2>
        <span className="tag">{tr`${rows.length} 处`}</span>
      </div>
      <p className="muted">{tr("定位到译文后，可以换词保存，或勾选沿用原句。重新生成时会逐项检查。")}</p>
      <ol start={current * size + 1}>
        {rows.slice(current * size, (current + 1) * size).map(({ issue, detail, loss }) => (
          <li key={`${issue.id}:${loss?.offset ?? "resource"}`}>
            <div>
              <strong>{loss ? tr`第 ${loss.offset + 1} 字 · ${loss.character} ${loss.codePoint}` : issue.message}</strong>
              {loss?.roundtrip && <span> · {tr`写回会变成「${loss.roundtrip}」`}</span>}
              <p>{detail.physicalFile} · {detail.encoding}</p>
              <p className="muted">{detail.location}{detail.pointer ? <> · <small><code>{detail.pointer}</code></small></> : null}</p>
            </div>
            {issue.unitId && <Button onClick={() => onLocate({ unitId: issue.unitId!, revision: issue.revision, loss })}>
              {tr("定位译文")}
            </Button>}
          </li>
        ))}
      </ol>
      {pages > 1 && <nav className="button-row" aria-label={tr("编码问题分页")}>
        <Button disabled={!current} onClick={() => setPage(current - 1)}>{tr("上一页")}</Button>
        <span aria-live="polite">{current + 1} / {pages}</span>
        <Button disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>{tr("下一页")}</Button>
      </nav>}
    </section>
  );
}
