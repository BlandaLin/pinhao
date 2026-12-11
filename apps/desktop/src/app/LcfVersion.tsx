import { tr, uiMessage } from "../../shared/ui-language.js";
import { useState } from "react";
import type { LcfEngine, ProjectDetail } from "../../../../packages/contracts/index";
import { Button } from "../components";

const lcfVersionNames: Record<LcfEngine, string> = { "2k": "RPG Maker 2000", "2k3": "RPG Maker 2003" };

export function LcfVersionField({ value, onChange, allowAuto = false }: {
  value: LcfEngine | ""; onChange: (value: LcfEngine | "") => void; allowAuto?: boolean;
}) {
  return <label className="field">
    <span>{tr("RPG Maker 2000/2003 版本")}</span>
    <select value={value} onChange={event => onChange(event.target.value as LcfEngine | "")}>
      <option value="">{allowAuto ? tr("自动识别版本") : tr("请选择版本")}</option>
      <option value="2k">{lcfVersionNames["2k"]}</option>
      <option value="2k3">{lcfVersionNames["2k3"]}</option>
    </select>
  </label>;
}

export function LcfVersion({ project, disabled, onRetry, onImport }: {
  project: ProjectDetail; disabled: boolean;
  onRetry: (value: LcfEngine) => void; onImport: (value: LcfEngine) => void;
}) {
  const [choice, setChoice] = useState<LcfEngine | "">("");
  const version = project.lcfEngine && lcfVersionNames[project.lcfEngine];
  const source = project.lcfEngineSource;
  let label = tr("版本未确认");
  if (source === "legacy-unconfirmed") label = version ? tr`历史模式未确认（工作台使用 ${version}）` : tr("历史模式未确认");
  else if (version && source === "database") label = tr`${version}（原生数据库判定）`;
  else if (version && source === "explicit") label = tr`${version}（手动选择）`;
  return <details className="technical-jobs" open={project.lcfSelectionRequired || source === "unconfirmed" || source === "legacy-unconfirmed"}>
    <summary>{label}</summary>
    {project.lcfEngineEvidence && <p>{uiMessage(project.lcfEngineEvidence)}</p>}
    <LcfVersionField value={choice} onChange={setChoice} />
    <div className="button-row">
      {!project.lcfNeedsNewProject && <Button disabled={disabled || !choice} onClick={() => choice && onRetry(choice)}>{tr("按所选版本重新提取")}</Button>}
      {(project.total > 0 || project.lcfNeedsNewProject) && <Button disabled={disabled || !choice} onClick={() => choice && onImport(choice)}>
        {tr("按所选版本另建工程")}
      </Button>}
    </div>
  </details>;
}
