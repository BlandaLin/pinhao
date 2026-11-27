// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseExpressionAt } from 'acorn';
import { buildNativeSourceContext, confirmedSourceFact, SOURCE_CONTEXT_VERSION } from '../../exchange/source-context.mjs';
import { embeddedText, jsonPointerParts } from '../embedded-text.mjs';
import { decodeGameJsonText } from '../game-json.mjs';
import { checkedPath, relativeFile } from './paths.mjs';
import { createTableRecordReader } from './table-format.mjs';

const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = value => hashBytes(JSON.stringify(value));
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const key = value => text(value) || Number.isFinite(value);
const roles = new Set(['speaker', 'addressee', 'block', 'branch']);
const extension = file => /\.(csv|tsv|json)$/i.exec(file)?.[1].toLowerCase();
const pointer = parts => parts.length ? '/' + parts.map(value => value.replaceAll('~', '~0').replaceAll('/', '~1')).join('/') : '';
const partsOf = value => value === '' ? [] : jsonPointerParts(value);
const own = (value, part) => value && typeof value === 'object' && Object.hasOwn(value, part)
  && (!Array.isArray(value) || /^(0|[1-9]\d*)$/.test(part)) ? value[part] : undefined;
const at = (value, parts) => parts.reduce(own, value);

function uniqueIndex(records, read) {
  const index = new Map();
  for (const record of records) {
    const value = read(record);
    if (!key(value) || index.has(value)) return undefined;
    index.set(value, record);
  }
  return index;
}

function tableReader(bytes, file) {
  const { header, delimiter, rows, resolve } = createTableRecordReader({ bytes, file });
  const indexes = new Map();
  const column = selector => object(selector) && typeof selector.column === 'string' ? header.indexOf(selector.column) : -1;
  return {
    shapeHash: hash(['table', delimiter, header]),
    locate(locator) {
      const { source, ordinal, targetColumn: column, cells } = resolve(locator);
      const { key, keyColumn, sourceColumn, targetColumn } = locator.table;
      if (!text(key)) return;
      const position = { kind: 'table', key, keyColumn, sourceColumn, targetColumn, ordinal, column,
        byteStart: cells[column].byteStart, byteEnd: cells[column].byteEnd };
      return { source, recordKey: key, ordinal, objectKey: JSON.stringify(['table', keyColumn]), position, cells };
    },
    reopen(position) {
      if (position.kind !== 'table') return;
      return this.locate({ file, format: 'table-cell', encoding: 'utf-8', byteStart: position.byteStart, byteEnd: position.byteEnd,
        table: { delimiter, key: position.key, keyColumn: position.keyColumn, sourceColumn: position.sourceColumn, targetColumn: position.targetColumn } });
    },
    acceptsKey(selector, record) { return column(selector) >= 0 && selector.column === record.position.keyColumn; },
    resolveRole(selector, record) {
      const index = column(selector);
      if (index < 0) return;
      const value = record.cells[index].value, location = { column: index, header: header[index],
        byteStart: record.cells[index].byteStart, byteEnd: record.cells[index].byteEnd };
      if (!Object.hasOwn(selector, 'reference')) return { value, location };
      const target = column(selector.reference);
      if (target < 0) return;
      if (!indexes.has(target)) indexes.set(target, uniqueIndex(rows, row => row[target].value));
      const match = indexes.get(target)?.get(value);
      if (match) return { value, location: { ...location, reference: { column: target, header: header[target],
        byteStart: match[target].byteStart, byteEnd: match[target].byteEnd } }, namespace: ['table-key', header[target]] };
    },
    evidence(record) {
      return record.cells.map(({ value, byteStart, byteEnd }, column) => ({ column, header: header[column], value, byteStart, byteEnd }));
    },
  };
}

function strictJson(bytes) {
  const { text } = decodeGameJsonText(bytes);
  const document = JSON.parse(text);
  // JSON.parse keeps only the last value. Inspect decoded lexical property names before trusting its result.
  const pending = [parseExpressionAt(text, 0, { ecmaVersion: 'latest' })];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'ArrayExpression') for (const element of node.elements) pending.push(element);
    if (node.type !== 'ObjectExpression') continue;
    const names = new Set();
    for (const property of node.properties) {
      const name = property.key.value;
      if (names.has(name)) throw new Error('JSON property is duplicated');
      names.add(name);
      pending.push(property.value);
    }
  }
  return document;
}

function jsonShape(node) {
  if (Array.isArray(node)) return ['array', node.map(jsonShape)];
  if (object(node)) return ['object', Object.keys(node).sort().map(name => [name, jsonShape(node[name])])];
  return node === null ? 'null' : typeof node;
}

function jsonReader(bytes, file) {
  const document = strictJson(bytes), indexes = new Map();
  const unique = (collection, field) => {
    const address = JSON.stringify([collection, field]);
    if (!indexes.has(address)) {
      const rows = at(document, partsOf(collection));
      const fieldParts = jsonPointerParts(field);
      indexes.set(address, Array.isArray(rows) ? uniqueIndex(rows.entries(), ([, row]) => at(row, fieldParts)) : undefined);
    }
    return indexes.get(address);
  };
  return {
    shapeHash: hash(['json', jsonShape(document)]),
    locate(locator) {
      if (locator.file !== file) return;
      const parts = jsonPointerParts(locator.pointer), recordParts = parts.slice(0, -1);
      const row = at(document, recordParts), field = parts.at(-1), value = own(row, field);
      if (typeof value !== 'string') return;
      const source = locator.segment ? embeddedText(value, locator.segment) : value;
      const recordPointer = pointer(recordParts), position = Array.isArray(row) ? Number(field) : field;
      const collectionParts = recordParts.slice(0, -1), collection = pointer(collectionParts);
      const inCollection = recordParts.length > 0 && Array.isArray(at(document, collectionParts));
      const ordinal = inCollection ? Number(recordParts.at(-1)) : Array.isArray(row) ? position : Object.keys(row).indexOf(field);
      return { source, row, collection: inCollection ? collection : undefined, recordKey: JSON.stringify(['json', recordPointer]),
        ordinal, objectKey: JSON.stringify(['json', inCollection ? collection : '']),
        position: { kind: 'json', pointer: locator.pointer, recordPointer, position } };
    },
    reopen(position) {
      if (position.kind === 'json') return this.locate({ file, pointer: position.pointer });
    },
    acceptsKey(selector, record) {
      if (!object(selector)) return false;
      const value = at(record.row, jsonPointerParts(selector.pointer));
      if (!key(value)) return false;
      if (record.collection === undefined) return !Object.hasOwn(selector, 'collection');
      return (!Object.hasOwn(selector, 'collection') || selector.collection === record.collection)
        && Boolean(unique(record.collection, selector.pointer)?.has(value));
    },
    resolveRole(selector, record) {
      if (!object(selector)) return;
      const roleParts = jsonPointerParts(selector.pointer), value = at(record.row, roleParts);
      const location = { pointer: pointer([...partsOf(record.position.recordPointer), ...roleParts]) };
      if (!Object.hasOwn(selector, 'reference')) return { value, location };
      const reference = selector.reference;
      if (!object(reference)) return;
      const match = unique(reference.collection, reference.pointer)?.get(value);
      if (match) return { value, location: { ...location, reference: { pointer: pointer([
        ...partsOf(reference.collection), String(match[0]), ...jsonPointerParts(reference.pointer)]) } },
        namespace: ['json-key', reference.collection, reference.pointer] };
    },
    evidence(record) { return structuredClone(record.row); },
  };
}

function verifiedRoles(reader, roleMap, record) {
  if (!roleMap) return [];
  const { confirmation, roles: selections } = roleMap;
  if (roleMap.version !== 1 || confirmation?.kind !== 'human' || !text(confirmation.actor) || !text(confirmation.source)
      || !object(selections) || !Object.keys(selections).length || Object.keys(selections).some(role => !roles.has(role))) return [];
  if (Object.hasOwn(roleMap, 'recordKey') && !reader.acceptsKey(roleMap.recordKey, record)) return [];
  const selected = Object.entries(selections).map(([role, selector]) => [role, reader.resolveRole(selector, record)]);
  return selected.every(([, result]) => key(result?.value)) ? selected : [];
}

/** A role map is passed by the host confirmation channel, never copied from a unit or a recipe. */
export function createRecordSourceReader({ bytes, file, carrier = file, carrierHash, engine, projectId, roleMaps, expectedResourceHash }) {
  const format = extension(file);
  if (!format) return undefined;
  const resourceHash = hashBytes(bytes);
  if (expectedResourceHash !== undefined && expectedResourceHash !== resourceHash) return undefined;
  carrierHash ??= resourceHash;
  if (!digest(carrierHash)) return undefined;
  const identity = { carrier, carrierHash, member: file };
  let reader;
  try { reader = format === 'json' ? jsonReader(bytes, file) : tableReader(bytes, file); }
  catch { /* Invalid records receive only the verified physical source identity. */ }
  const shapeHash = reader?.shapeHash;
  const matching = text(projectId) && shapeHash && Array.isArray(roleMaps) ? roleMaps.filter(map => map?.projectId === projectId
    && map.carrier === carrier && map.carrierHash === carrierHash && map.member === file && map.shapeHash === shapeHash) : [];
  const roleMap = matching.length === 1 ? matching[0] : undefined;
  const originFor = record => ({ engine: engine ?? format.toUpperCase(), carrier, member: file, objectKey: record?.objectKey ?? format });
  const physicalFact = (basis, locator) => ({ basis, locator });
  return {
    shapeHash,
    contextFor(unit) {
      let record;
      try { record = reader?.locate(unit.locator); } catch { /* A guest locator can be stale or ambiguous. */ }
      if (record?.source !== (unit.rawSource ?? unit.source)) record = undefined;
      const origin = originFor(record), facts = { origin: physicalFact('host-record-resource', identity),
        branchPath: { ...physicalFact('host-record-branch-unresolved', identity), state: 'unknown' } };
      const descriptor = { origin, facts };
      if (record) {
        const locator = { ...identity, ...record.position, shapeHash };
        Object.assign(descriptor, { recordKey: record.recordKey, ordinal: record.ordinal, recordLocator: record.position });
        for (const field of ['recordKey', 'ordinal', 'recordLocator']) facts[field] = physicalFact('host-record-bytes', locator);
        facts.branchPath = { ...physicalFact('host-record-branch-unresolved', locator), state: 'unknown' };
        let selected;
        try { selected = verifiedRoles(reader, roleMap, record); } catch { selected = []; }
        const block = selected.find(([role]) => role === 'block');
        for (const [role, { value, location, namespace }] of selected) {
          const field = role === 'block' ? 'blockKey' : role === 'branch' ? 'branchPath' : role;
          descriptor[field] = role === 'block' ? JSON.stringify(['role-map', value]) : role === 'branch' ? [value] : {
            namespace: JSON.stringify(['role-map', projectId, carrier, file, namespace ?? 'literal']),
            key: JSON.stringify(value), label: String(value), scope: namespace ? 'resource' : block ? 'block' : 'record',
          };
          const { kind, actor, source } = roleMap.confirmation;
          facts[field] = physicalFact('human-role-map-host-readback', { ...locator, role, field: location,
            projectId, confirmation: { kind, actor, source } });
        }
      }
      return buildNativeSourceContext(descriptor, resourceHash);
    },
    readEvidence(sourceContext) {
      const fact = confirmedSourceFact(sourceContext, 'recordLocator');
      if (fact?.resourceHash !== resourceHash || !confirmedSourceFact(sourceContext, 'origin')) return undefined;
      const position = sourceContext.recordLocator;
      try {
        const record = reader?.reopen(position);
        const origin = originFor(record);
        if (record && Object.keys(origin).every(field => origin[field] === sourceContext.origin[field])
            && fact.locator.carrierHash === carrierHash
            && Object.keys(record.position).every(field => record.position[field] === position[field])) return reader.evidence(record);
      } catch { /* A stale or mismatched locator cannot open evidence. */ }
    },
  };
}

/** Read only previously selected resources, comparing each reread to its validated baseline digest. */
export async function readRecordSourceContexts({ projectId, units, sourceDir, sourceRoots, sourceView, memberBytes, resourceHashes, roleMaps, signal }) {
  const contexts = new Map();
  if (sourceView && sourceView.container?.format !== 'zip') return contexts;
  const byFile = Map.groupBy(units.filter(unit => extension(unit.locator?.file)), unit => unit.locator.file);
  for (const [file, selected] of byFile) {
    signal?.throwIfAborted();
    for (const unit of selected) contexts.set(unit.id, { version: SOURCE_CONTEXT_VERSION, facts: {} });
    const expected = Object.hasOwn(resourceHashes ?? {}, file) && resourceHashes[file];
    if (!digest(expected) || sourceView && !digest(sourceView.archiveHash)) continue;
    let bytes;
    try {
      relativeFile(file);
      const root = sourceRoots ? sourceRoots.get(file) : sourceDir;
      bytes = sourceView ? memberBytes?.get(file) : root && await readFile(await checkedPath(root, file), { signal });
    } catch { signal?.throwIfAborted(); }
    if (!bytes) continue;
    const reader = createRecordSourceReader({ bytes, file, carrier: sourceView?.container.file, carrierHash: sourceView?.archiveHash,
      engine: sourceView ? 'ZIP' : undefined, projectId, roleMaps, expectedResourceHash: expected });
    if (reader) for (const unit of selected) contexts.set(unit.id, reader.contextFor(unit));
  }
  return contexts;
}
