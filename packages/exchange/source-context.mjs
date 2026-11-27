// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';

export const SOURCE_CONTEXT_VERSION = 1;
const fields = ['origin', 'blockKey', 'recordKey', 'recordLocator', 'ordinal', 'nodePath', 'controlType', 'scriptPath', 'method',
  'speaker', 'addressee', 'branchPath', 'choice', 'edges', 'formatBranch'];
const states = new Set(['confirmed', 'hint', 'unknown']);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const position = value => Number.isSafeInteger(value) && value >= 0;
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

const originFields = ['engine', 'carrier', 'member', 'objectKey'];
const identityFields = ['namespace', 'key', 'label', 'scope'];
const select = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
const complete = (value, keys) => record(value) && keys.every(key => text(value[key]));

function factValue(field, value) {
  switch (field) {
    case 'origin': return complete(value, originFields) ? select(value, originFields) : undefined;
    case 'speaker': case 'addressee': return complete(value, identityFields) ? select(value, identityFields) : undefined;
    case 'ordinal': return position(value) ? value : undefined;
    case 'recordLocator': {
      if (value?.kind === 'table' && complete(value, ['key', 'keyColumn', 'sourceColumn', 'targetColumn'])
          && [value.ordinal, value.column, value.byteStart, value.byteEnd].every(position) && value.byteEnd >= value.byteStart) {
        return select(value, ['kind', 'key', 'keyColumn', 'sourceColumn', 'targetColumn', 'ordinal', 'column', 'byteStart', 'byteEnd']);
      }
      if (value?.kind === 'json' && typeof value.pointer === 'string' && typeof value.recordPointer === 'string'
          && (typeof value.position === 'string' || position(value.position))) {
        return select(value, ['kind', 'pointer', 'recordPointer', 'position']);
      }
      return undefined;
    }
    case 'branchPath': return Array.isArray(value) && value.length ? canonical(value) : undefined;
    case 'choice': return record(value) && Object.keys(value).length ? canonical(value) : undefined;
    case 'edges': return Array.isArray(value) && value.length && value.every(edge =>
      complete(edge, ['kind', 'fromRecordKey', 'targetRecordKey']))
      ? value.map(edge => select(edge, ['kind', 'fromRecordKey', 'targetRecordKey'])) : undefined;
    case 'formatBranch': return value?.type === 'plural' && text(value.label) ? { type: value.type, label: value.label } : undefined;
    default: return text(value) ? value : undefined;
  }
}

const proofDigest = (origin, field, value, { basis, locator, resourceHash, state }) =>
  digest([SOURCE_CONTEXT_VERSION, origin, field, value ?? null, basis, locator, resourceHash, state]);

/** Install facts from a native manifest row and a host-selected resource digest. */
export function buildNativeSourceContext(descriptor, resourceHash) {
  const origin = factValue('origin', descriptor?.origin);
  if (!origin || !hex(resourceHash)) return undefined;
  const result = { version: SOURCE_CONTEXT_VERSION }, facts = {};
  for (const field of fields) {
    const raw = descriptor.facts?.[field];
    const state = raw?.state ?? 'confirmed';
    if (!text(raw?.basis) || !record(raw.locator) || !Object.keys(raw.locator).length || !states.has(state)) continue;
    const value = state === 'unknown' ? undefined : factValue(field, descriptor[field]);
    if (state !== 'unknown' && value === undefined) continue;
    if (value !== undefined) result[field] = value;
    const fact = { basis: raw.basis, locator: canonical(raw.locator), resourceHash, state };
    facts[field] = { ...fact, proofHash: proofDigest(origin, field, value, fact) };
  }
  if (facts.origin?.state !== 'confirmed') return undefined;
  return { ...result, facts };
}

export function confirmedSourceFact(sourceContext, field) {
  if (sourceContext?.version !== SOURCE_CONTEXT_VERSION || !fields.includes(field)) return undefined;
  const fact = sourceContext.facts?.[field];
  const value = factValue(field, sourceContext[field]);
  if (fact?.state !== 'confirmed' || value === undefined || !hex(fact.resourceHash) || !hex(fact.proofHash)
    || !text(fact.basis) || !record(fact.locator)) return undefined;
  return fact.proofHash === proofDigest(sourceContext.origin, field, value, fact) ? fact : undefined;
}

/** Resolve the same physical and branch boundary for the graph, batching and near references. */
export function sourceBoundary(unit) {
  const sourceContext = unit?.context?.sourceContext;
  if (sourceContext?.version !== SOURCE_CONTEXT_VERSION) return null;
  const originProof = confirmedSourceFact(sourceContext, 'origin');
  const origin = originProof && sourceContext.origin;
  const location = origin ? { origin: select(origin, originFields) } : {};
  if (hex(originProof?.locator.carrierHash)) location.carrierHash = originProof.locator.carrierHash;
  if (origin && confirmedSourceFact(sourceContext, 'blockKey')) location.blockKey = sourceContext.blockKey;
  else if (origin && confirmedSourceFact(sourceContext, 'recordKey')) location.recordKey = sourceContext.recordKey;
  else location.unit = unit.id;
  const branchFields = ['branchPath', 'choice', 'edges'];
  const branchKnown = Boolean(origin) && branchFields.every(field => {
    const fact = sourceContext.facts?.[field];
    return fact ? Boolean(confirmedSourceFact(sourceContext, field)) && !fact.locator.unresolved?.length : !Object.hasOwn(sourceContext, field);
  });
  const branchKey = branchKnown ? JSON.stringify(canonical(sourceContext.branchPath ?? [])) : null;
  return { location, blockKey: JSON.stringify(location), branchKey, branchKnown, sourceContext };
}
