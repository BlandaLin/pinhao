import { tr, uiMessage } from "../../shared/ui-language.js";
import { ChevronRight, FolderOpen, Gamepad2, Plus } from "lucide-react";
import type { Snapshot } from "../../../../packages/contracts/index";
import { Button, Empty, Heading, Progress, Status } from "../components";
import EngineLabel from "../EngineLabel";
import { engineFor, stageLabels } from "./navigation";

export default function ProjectLibrary({ snapshot, projectId, busy, onCreate, onReconnect, onSelect }: {
  snapshot: Snapshot;
  projectId: string;
  busy: string;
  onCreate: () => void;
  onReconnect: () => void;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <Heading
        title={tr("游戏项目")}
        description={tr("拖入游戏文件夹或启动程序。")}
      >
        <Button disabled={Boolean(busy)} onClick={onReconnect}>
          <FolderOpen size={17} />
          {tr("打开已有工程")}
        </Button>
        <Button variant="primary" onClick={onCreate}>
          <Plus size={17} />
          {tr("导入游戏")}
        </Button>
      </Heading>
      {snapshot.projects.length ? (
        <div className="project-grid">
          {snapshot.projects.map((item) => (
            <button
              key={item.id}
              className={`project-card ${item.id === projectId ? "selected" : ""}`}
              onClick={() => onSelect(item.id)}
            >
              <div className="project-card-top">
                <div className="game-tile">
                  <Gamepad2 size={27} />
                </div>
                <Status value={item.status} />
              </div>
              <h2>{item.name}</h2>
              <span className="muted">
                <EngineLabel engine={item.engine} label={engineFor(snapshot.engines, item.engine)?.name} />
              </span>
              <p className="path-text" title={item.gameDir}>
                {item.gameDir}
              </p>
              <Progress
                total={item.total}
                done={item.done}
                skipped={item.skipped}
              />
              <div className="project-card-footer">
                {uiMessage(stageLabels[item.stage] || item.stage)}
                <ChevronRight size={15} />
              </div>
            </button>
          ))}
        </div>
      ) : (
        <Empty
          title={tr("开始你的第一个汉化项目")}
          action={
            <Button variant="primary" onClick={onCreate}>
              <Plus size={17} />
              {tr("导入游戏目录")}
            </Button>
          }
        >
          {tr("选择游戏，整理文字，再交付可独立游玩的汉化版。")}
        </Empty>
      )}
    </>
  );
}
