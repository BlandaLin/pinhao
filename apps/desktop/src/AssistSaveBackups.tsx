import { tr, uiMessage, uiLocale } from "../shared/ui-language.js";
import { useState } from 'react';
import type { AssistSaveBackups } from '../../../packages/contracts/index';
import { Button, Modal } from './components';

function formatBackupSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes.toLocaleString(uiLocale)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function AssistSaveBackupDialog({ data, busy, onClose, onRestore }: {
  data: AssistSaveBackups;
  busy: boolean;
  onClose: () => void;
  onRestore: (backupId: string) => void;
}) {
  const [selected, setSelected] = useState(data.backups.find(item => item.status === 'available')?.id || '');
  const backup = data.backups.find(item => item.id === selected);
  return <Modal title={tr("恢复存档备份")} busy={busy} onClose={onClose}>
    <p className="dialog-intro">{tr("恢复目标：")}{backup?.filePath || tr('先选择一份可用备份')}</p>
    <p className="dialog-intro">{tr("请先关闭游戏。备份会恢复到原存档位置：已有文件先备份，缺失文件重新创建。恢复后在游戏中读档。")}</p>
    {data.backups.length ? <label className="field">
      <span>{tr("选择备份时间")}</span>
      <select value={selected} disabled={busy} title={backup?.id} onChange={event => setSelected(event.target.value)}>
        {data.backups.map((item, index) => <option key={item.id} value={item.id} title={item.id} disabled={item.status !== 'available'}>
          {item.createdAt ? new Date(item.createdAt).toLocaleString(uiLocale) : tr('时间未知')} · {formatBackupSize(item.bytes)} (#{index + 1}){item.status !== 'available' ? tr(' · 不可用') : ''}
        </option>)}
      </select>
    </label> : <p className="dialog-intro">{tr("当前工程还没有可恢复的存档备份。")}</p>}
    {data.backups.filter(item => item.status === 'unavailable').map(item => <p key={item.id} className="dialog-intro">{tr`不可用记录 ${item.id.slice(0, 8)}：${uiMessage(item.error) || tr('未通过备份核验')}`}</p>)}
    <div className="dialog-actions">
      <Button disabled={busy} onClick={onClose}>{tr("取消")}</Button>
      <Button variant="primary" disabled={backup?.status !== 'available' || busy} busy={busy} onClick={() => onRestore(selected)}>{tr("确认恢复")}</Button>
    </div>
  </Modal>;
}
