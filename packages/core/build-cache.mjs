import path from 'node:path';
import { sha256 } from '../exchange/index.mjs';

const schema = 'pinhao-carrier-manifest-1';
const hashPattern = /^[0-9a-f]{64}$/;
const engines = new Map([['MV', 'mv'], ['MZ', 'mv'], ['Unity', 'unity'], ['Godot', 'godot']]);

function proofRows(entries, engine) {
  if (!Array.isArray(entries)) return [];
  const records = new Map(), conflicts = new Set();
  for (const entry of entries) {
    if (typeof entry?.carrier !== 'string' || !entry.carrier.startsWith(`${engine}:`)
        || ![entry.key, entry.sha256, entry.proofSha256].every(value => typeof value === 'string' && hashPattern.test(value))) continue;
    const { carrier, key, sha256: output, proofSha256 } = entry;
    const previous = records.get(key);
    if (previous && (previous.carrier !== carrier || previous.sha256 !== output || previous.proofSha256 !== proofSha256)) {
      conflicts.add(key);
    }
    records.set(key, { carrier, key, sha256: output, proofSha256 });
  }
  return [...records.values()].filter(({ key }) => !conflicts.has(key)).sort((a, b) => a.key.localeCompare(b.key));
}

function rootHash(context, entries) {
  return sha256([schema, context, entries]);
}

export function carrierCacheOptions({ project, builds, adapterBindings, nativeRevision }) {
  const engine = engines.get(project.engine);
  if (!engine || process.env.PINHAO_DISABLE_CARRIER_CACHE === '1') return undefined;
  const context = sha256({ engine: project.engine, nativeRevision, adapterBindings,
    generation: project.publication?.generation ?? 0, compositeManifestRef: project.publication?.compositeManifestRef });
  const root = path.join(project.workspaceDir, 'cache', 'carriers-v1');
  for (let index = builds.length - 1; index >= 0; index--) {
    const manifest = builds[index].carrierCache;
    if (manifest?.schema !== schema || manifest.context !== context) continue;
    const entries = proofRows(manifest.entries, engine);
    if (entries.length !== manifest.entries?.length || rootHash(context, entries) !== manifest.rootSha256) break;
    return { root, context, engine,
      trusted: Object.fromEntries(entries.map(entry => [entry.key, [entry.sha256, entry.proofSha256]])) };
  }
  return { root, context, engine, trusted: {} };
}

export function carrierCacheManifest(options, receipts) {
  if (!options) return undefined;
  const entries = proofRows(receipts, options.engine);
  if (!entries.length) return undefined;
  const hitKeys = new Set(receipts.filter(entry => entry?.hit === true).map(entry => entry.key));
  return { schema, context: options.context, rootSha256: rootHash(options.context, entries), entries,
    hits: entries.filter(({ key }) => hitKeys.has(key)).length };
}
