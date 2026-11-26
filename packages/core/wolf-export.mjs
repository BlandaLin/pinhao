import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../exchange/index.mjs';
import { wolfRejectedTranslations } from '../technical/adaptation/native-failure.mjs';

export const wolfFailure = (code, message) => Object.assign(new Error(message), { code });

export function activeWolfDecision(unit, project) {
  const decision = unit.wolfExportDecision;
  if (decision?.action === 'use-source' && decision.revision === unit.revision && decision.sourceHash === unit.sourceHash
      && decision.sourceFingerprint === project.sourceFingerprint) return decision;
}

const pointer = path => '/' + path.map(segment => String(segment).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');

export async function bindWolfRejections(error, workspaceDir, units) {
  const rows = wolfRejectedTranslations(error);
  const manifest = JSON.parse(await readFile(path.join(workspaceDir, 'manifest.json'), 'utf8'));
  const byId = new Map(units.map(unit => [unit.legacyId, unit]));
  if (!rows) throw wolfFailure('WOLF_ENCODING_EVIDENCE_INVALID', '原生编码报告不完整，请重新核对工作台与原生资源。');
  return rows.map(row => {
    const unit = byId.get(row.legacyId), native = manifest.units?.[row.legacyId];
    if (!unit || !native || native.id !== row.legacyId || unit.sourceHash !== sha256(native.source)
        || unit.context.file !== row.file || native.file !== row.file || JSON.stringify(native.targets) !== JSON.stringify(row.targets)
        || !native.targets.some(target => pointer(target) === row.pointer)) {
      throw wolfFailure('WOLF_ENCODING_EVIDENCE_INVALID', '原生定位与工作台源文不一致，请重新核对工程。');
    }
    return { row, unit };
  });
}
