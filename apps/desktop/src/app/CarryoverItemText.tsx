import { tr } from "../../shared/ui-language.js";
import type { VersionCarryoverItem } from "../../../../packages/contracts/index";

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
