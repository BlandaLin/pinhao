import { createHash } from 'node:crypto';
import { detectZipFile, isMetadataTable, isZipCandidate } from './archive-discovery.mjs';
import { displayCandidateIdentity } from './coverage-decisions.mjs';
import { isUnityRuntimeConfig } from './resource-routing.mjs';
import { readTable } from './adaptation/table-format.mjs';

const digest = source => createHash('sha256').update(source).digest('hex');
const limitBytes = 64 * 1024 * 1024;
const fieldLimit = 2000;
const displayColumn = /^(?:(?:display|source)[ _-]?)?(?:text|line|dialog(?:ue)?|message|caption|subtitle|paragraph|prompt|tooltip|description)$/i;
const prose = /(?:\p{L}\p{P}{0,3}\s+\p{L}|\p{L}[.!?。！？](?:\s|$)|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2})/u;
function proseCell(text) {
  const value = text.trim();
  if (!prose.test(value) || /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u.test(value)) return false;
  if (!/[\\/]/.test(value)) return true;
  return /\s/.test(value) && !/^(?:[a-z][\w+.-]*:\/\/|\.{0,2}[\\/]|[a-z]:[\\/])/i.test(value) && !/\.\w+$/.test(value);
}

function fieldKey(locator, sourceHash) {
  if (locator?.pointer && !locator.segment) return JSON.stringify([locator.file, locator.pointer, sourceHash]);
  if (locator?.format !== 'table-cell' || !locator.table) return;
  const { delimiter, keyColumn, sourceColumn, targetColumn, key } = locator.table;
  return JSON.stringify([locator.file, delimiter, keyColumn, sourceColumn, targetColumn, key, locator.byteStart, locator.byteEnd, sourceHash]);
}

// A display-shaped column and prose support investigation. The consumer still has to
// confirm the selected field before an adapter may submit it for translation.
function inspectTable(file, bytes, limit) {
  if (bytes.some(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 || byte === 127)) return { candidates: [], truncated: true };
  let view;
  try { view = readTable({ file, bytes }); }
  catch (error) {
    if (error.code !== 'FORMAT_TABLE_INVALID') throw error;
    return { candidates: [], truncated: true };
  }
  const columns = view.header.map((name, index) => ({ name, index }));
  const display = columns.filter(column => displayColumn.test(column.name));
  if (!display.length) {
    const keyValue = columns.length === 2 && columns.some(column => /^(?:key|id|name|param(?:eter)?)$/i.test(column.name))
      && columns.some(column => /^value$/i.test(column.name));
    return { candidates: [], truncated: !keyValue && view.rows.some(row => row.some(cell => proseCell(cell.value))) };
  }
  const identity = columns.find(column => /^(?:key|id)$/i.test(column.name))
    ?? columns.find(column => /(?:[_ -](?:key|id)|(?:Key|Id|ID))$/.test(column.name));
  if (!identity) return { candidates: [], truncated: true };
  const keys = view.rows.map(row => row[identity.index].value);
  if (keys.some(key => !key.trim()) || new Set(keys).size !== keys.length) return { candidates: [], truncated: true };
  const candidates = [];
  for (const row of view.rows) for (const column of display) {
    const { value: source, byteStart, byteEnd } = row[column.index];
    // Reject bare identifiers, numbers, and paths even under a display-like header.
    if (!proseCell(source)) continue;
    if (candidates.length >= limit) return { candidates, truncated: true };
    const table = { delimiter: view.delimiter, keyColumn: identity.name, sourceColumn: column.name, targetColumn: column.name, key: row[identity.index].value };
    candidates.push({ source, locator: { file, format: 'table-cell', encoding: 'utf-8', table, byteStart, byteEnd } });
  }
  return { candidates };
}

/** Coverage can request an investigation. Only a validated writer can own a field. */
export function createZipCoverage({ readZipJsonMembers, inspectJson, units, index, signal }) {
  const owned = new Map();
  for (const unit of units) {
    const context = unit.context ?? {}, locator = context.adaptationLocator ?? unit.locator;
    if (!context.carrierHash || !context.carrier || !locator) continue;
    const sourceHash = typeof unit.rawSource === 'string' ? digest(unit.rawSource)
      : context.adaptationSourceHash ?? (typeof unit.source === 'string' ? digest(unit.source) : undefined);
    if (!sourceHash) continue;
    const position = fieldKey(locator, sourceHash);
    if (position === undefined) continue;
    const key = JSON.stringify([context.carrier, context.carrierHash]);
    const fields = owned.get(key) ?? new Set();
    fields.add(position);
    owned.set(key, fields);
  }
  let opened = 0, remainingBytes = 128 * 1024 * 1024;
  return async ({ gameDir, file, target, info, sourceIndex }) => {
    if (info.size < 4 || !isZipCandidate(file)) return;
    let facts = await index.zip(target, info);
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
      const archive = await readZipJsonMembers({ gameDir, container: { file, format: 'zip' }, expectedInfo: info, signal });
      if (!archive) throw Object.assign(new Error('文件头与归档目录的检查结果不同，请重新核对来源'), { code: 'ARCHIVE_SOURCE_CHANGED' });
      facts = { hash: archive.archiveHash, fields: [], truncated: archive.truncated };
      for (const member of archive.members) {
        if (isUnityRuntimeConfig(member.file) || isMetadataTable(member.file)) continue;
        const result = /\.(?:csv|tsv)$/i.test(member.file)
          ? inspectTable(member.file, member.bytes, fieldLimit - facts.fields.length) : inspectJson(member.file, member.bytes);
        if (result.truncated) facts.truncated = true;
        for (const candidate of result.candidates) {
          if (facts.fields.length >= fieldLimit) { facts.truncated = true; break; }
          facts.fields.push([candidate.locator, candidate.source]);
        }
      }
      index.want(target, info, { h: facts.hash, zip: facts });
    }
    const owner = owned.get(JSON.stringify([file, facts.hash]));
    const candidates = [];
    for (const [locator, source] of facts.fields) {
      if (owner?.has(fieldKey(locator, digest(source)))) continue;
      const candidate = { file, sourceIndex, container: { file, format: 'zip' }, carrierHash: facts.hash,
        kind: locator.format === 'table-cell' ? 'table_display_cell_candidate' : 'json_display_pointer_candidate',
        classification: 'display_unresolved', source, locator };
      candidates.push({ ...candidate, id: displayCandidateIdentity(candidate) });
    }
    return { hint, candidates, hash: facts.hash, truncated: facts.truncated,
      members: [...new Set(candidates.map(candidate => candidate.locator.file))].slice(0, 16) };
  };
}
