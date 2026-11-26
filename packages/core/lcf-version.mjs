import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const lcfFamily = 'RPG Maker 2000/2003';

export const hasLcfSupplements = project => Boolean(project.publication?.compositeManifestRef || project.acceptance || project.imageBinding);

export function checkLcfEngine(value) {
  if (value !== '2k' && value !== '2k3') throw Object.assign(new Error('LCF 版本无效，请选择 RPG Maker 2000 (2k) 或 2003 (2k3)'), { code: 'LCF_ENGINE_INVALID' });
  return value;
}

export function lcfFields(record) {
  return { lcfEngine: record.lcfEngine, lcfEngineSource: record.lcfEngineSource, lcfEngineEvidence: record.lcfEngineEvidence };
}

export function explicitLcfEngine(project) {
  return project?.requestedLcfEngine ?? (project?.lcfEngineSource === 'explicit' ? project.lcfEngine : undefined);
}

export function matchesLcfMode(project, extraction) {
  if (project?.engine !== lcfFamily) return true;
  const explicit = explicitLcfEngine(project);
  const expected = explicit ?? project.lcfEngine;
  if (!['2k', '2k3'].includes(expected) || extraction.lcfEngine !== expected) return false;
  if (explicit) return extraction.lcfEngineSource === 'explicit';
  return extraction.lcfEngineSource === 'database'
    || project.lcfEngineSource === 'legacy-unconfirmed' && extraction.lcfEngineSource === 'legacy-unconfirmed';
}

export async function frozenLcfMode(workbenchDir) {
  const record = JSON.parse(await readFile(path.join(workbenchDir, 'technical', 'product-source.json'), 'utf8'));
  if (record.engine !== lcfFamily) throw new Error('LCF 工作台的冻结引擎记录不匹配');
  const hasMode = Object.hasOwn(record, 'lcfEngine');
  const lcfEngine = hasMode ? checkLcfEngine(record.lcfEngine) : '2k3';
  const lcfEngineSource = hasMode && Object.hasOwn(record, 'lcfEngineSource') ? record.lcfEngineSource : 'legacy-unconfirmed';
  if (!['explicit', 'database', 'legacy-unconfirmed'].includes(lcfEngineSource)) throw new Error('LCF 工作台的判定来源无效');
  return { lcfEngine, lcfEngineSource, lcfEngineEvidence: lcfEngineSource === 'legacy-unconfirmed' ? undefined : record.lcfEngineEvidence };
}
