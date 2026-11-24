import { createHash } from 'node:crypto';
import { detectZipFile, isZipCandidate } from './archive-discovery.mjs';
import { displayCandidateIdentity } from './coverage-decisions.mjs';
import { isUnityRuntimeConfig } from './resource-routing.mjs';

const digest = source => createHash('sha256').update(source).digest('hex');
const fieldKey = (file, pointer, sourceHash) => JSON.stringify([file, pointer, sourceHash]);
const limitBytes = 64 * 1024 * 1024;

/** Coverage can request an investigation. Only a validated writer can own a field. */
export function createZipCoverage({ readZipJsonMembers, inspectJson, units, index, signal }) {
  const owned = new Map();
  for (const unit of units) {
    const context = unit.context ?? {}, locator = context.adaptationLocator ?? unit.locator;
    if (!context.carrierHash || !context.carrier || !locator?.pointer || locator.segment) continue;
    const key = JSON.stringify([context.carrier, context.carrierHash]);
    const fields = owned.get(key) ?? new Set();
    const sourceHash = typeof unit.rawSource === 'string' ? digest(unit.rawSource) : context.adaptationSourceHash ?? digest(unit.source);
    fields.add(fieldKey(locator.file, locator.pointer, sourceHash));
    owned.set(key, fields);
  }
  let opened = 0, remainingBytes = 128 * 1024 * 1024;
  return async ({ gameDir, file, target, info, sourceIndex }) => {
    if (info.size < 4 || !isZipCandidate(file)) return;
    let facts = index.zip(target, info);
    if (facts === false) return;
    if (!facts) {
      const signature = await detectZipFile(file, target, info.size, info);
      signal?.throwIfAborted();
      if (signature === undefined) throw Object.assign(new Error('未能核对当前资源的文件头'), { code: 'ARCHIVE_HEADER_UNAVAILABLE' });
      if (!signature) {
        index.want(target, info, { zip: false });
        return;
      }
    }
    const hint = { format: 'zip', evidence: 'zip-signature' };
    if (!facts) {
      if (info.size > limitBytes || info.size > remainingBytes || opened >= 16) return { hint, truncated: true };
      remainingBytes -= info.size;
      opened++;
      const archive = await readZipJsonMembers({ gameDir, container: { file, format: 'zip' }, signal });
      if (!archive) throw Object.assign(new Error('文件头与归档目录的检查结果不同，请重新核对来源'), { code: 'ARCHIVE_SOURCE_CHANGED' });
      facts = { hash: archive.archiveHash, fields: [], truncated: archive.truncated };
      for (const member of archive.members) {
        if (isUnityRuntimeConfig(member.file)) continue;
        const result = inspectJson(member.file, member.bytes);
        if (result.truncated) facts.truncated = true;
        for (const candidate of result.candidates) {
          if (facts.fields.length >= 2000) { facts.truncated = true; break; }
          facts.fields.push([member.file, candidate.locator.pointer, candidate.source]);
        }
      }
      index.want(target, info, { h: facts.hash, zip: facts });
    }
    const owner = owned.get(JSON.stringify([file, facts.hash]));
    const candidates = [];
    for (const [member, pointer, source] of facts.fields) {
      if (isUnityRuntimeConfig(member)) continue;
      if (owner?.has(fieldKey(member, pointer, digest(source)))) continue;
      const candidate = { file, sourceIndex, container: { file, format: 'zip' }, carrierHash: facts.hash,
        kind: 'json_display_pointer_candidate', classification: 'display_unresolved', source, locator: { file: member, pointer } };
      candidates.push({ ...candidate, id: displayCandidateIdentity(candidate) });
    }
    return { hint, candidates, hash: facts.hash, truncated: facts.truncated,
      members: [...new Set(candidates.map(candidate => candidate.locator.file))].slice(0, 16) };
  };
}
