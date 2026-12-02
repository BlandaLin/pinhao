import { tr } from "../../shared/ui-language.js";
import { BookOpenText, Gamepad2, LayoutDashboard, LibraryBig, Package, Settings2 } from "lucide-react";
import type { EngineCapability } from "../../../../packages/contracts/index";

export type Page =
  "overview" | "library" | "workbench" | "release" | "assist" | "settings";
export const pages = [
  { id: "overview", label: tr("制作总览"), icon: LayoutDashboard },
  { id: "library", label: tr("游戏项目"), icon: LibraryBig },
  { id: "workbench", label: tr("文字工作台"), icon: BookOpenText },
  { id: "release", label: tr("成品与导出"), icon: Package },
  { id: "assist", label: tr("游玩辅助"), icon: Gamepad2 },
  { id: "settings", label: tr("设置"), icon: Settings2 },
] as const;

export function engineFor(engines: EngineCapability[], name: string | undefined) {
  const normalize = (value: string) =>
    value.toLowerCase().replace(/rpg maker|[\s_\/-]/g, "");
  return name
    ? engines.find(
        (engine) =>
          normalize(engine.id) === normalize(name) ||
          normalize(engine.name) === normalize(name),
      )
    : undefined;
}

export const stageLabels: Record<string, string> = {
  "接口恢复后继续": tr("制作已暂停"),
  "专名接口恢复后继续": tr("制作已暂停"),
  "统一人物与术语": tr("译名与疑点复核"),
  "逐场景校对": tr("场景校对中"),
  "技术适配就绪": tr("准备继续提取文字"),
  "技术适配待处理": tr("文字提取待继续"),
  "技术适配已暂停": tr("文字提取已暂停"),
  "无改动回写验证": tr("检查文字能否正确写回游戏"),
  "首批原生回写小样": tr("检查首批译文能否写入游戏"),
  "首批原生回写待处理": tr("首批译文写入检查待继续"),
  "构建待处理": tr("汉化版生成待继续"),
  "校验与构建": tr("检查文字并生成汉化版"),
  "技术接口恢复后继续": tr("连接恢复后继续提取文字"),
  "技术方案已确认": tr("游戏文件处理方案已确认"),
  "继续原生文字制作": tr("继续制作已提取的文字"),
};
