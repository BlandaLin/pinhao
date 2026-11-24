import path from 'node:path';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isTextSearchResource } from '../technical/resource-routing.mjs';

const defaults = {
  limit: 12,
  maxFiles: 5000,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
};

const escapeCandidates = clue => {
  const value = String(clue);
  return [...new Set([
    value,
    value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t'),
  ])].filter(Boolean);
};

/**
 * Locate source files that contain one of the reported missing lines.
 *
 * This is a host-side orientation search, not proof: the technical agent still has
 * to read the file and establish the display consumer. Results are relative to the
 * scanned roots, in discovery order, so the caller can put them at the front of the
 * adaptation assignment.
 */
export async function findMissingClueFiles({ roots = [], clues = [], ...options } = {}) {
  const bounds = { ...defaults, ...options };
  if (!Array.isArray(roots) || !roots.length || !Array.isArray(clues) || !clues.length) return [];
  const needles = [...new Set(clues.flatMap(escapeCandidates))].map(value => value.toLowerCase());
  if (!needles.length) return [];
  const found = [], seenRoots = new Set();
  let files = 0, bytesScanned = 0, full = false;
  const signal = bounds.signal;
  for (const root of roots) {
    if (full) break;
    if (!root) continue;
    let canonical;
    try { canonical = await realpath(root); } catch { continue; }
    if (seenRoots.has(canonical.toLowerCase())) continue;
    seenRoots.add(canonical.toLowerCase());
    const info = await stat(canonical).catch(() => null);
    if (!info?.isDirectory()) continue;
    const pending = [canonical];
    while (pending.length && !full) {
      signal?.throwIfAborted();
      const directory = pending.shift();
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
      const priority = name => {
        const extension = path.extname(name).toLowerCase();
        if (['.tres', '.tscn', '.gd', '.json', '.txt', '.csv', '.tsv'].includes(extension)) return 0;
        return isTextSearchResource(name) ? 1 : 2;
      };
      entries.sort((left, right) => priority(left.name) - priority(right.name) || left.name.localeCompare(right.name, 'en'));
      for (const entry of entries) {
        if (full) break;
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.cache') continue;
        if (entry.isSymbolicLink()) continue;
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) { pending.push(target); continue; }
        if (!entry.isFile()) continue;
        const relative = path.relative(canonical, target).replaceAll('\\', '/');
        if (!relative || relative.startsWith('..') || !isTextSearchResource(relative)) continue;
        if (++files > bounds.maxFiles) { full = true; break; }
        const fileInfo = await stat(target).catch(() => null);
        if (!fileInfo?.isFile() || fileInfo.size > bounds.maxFileBytes) continue;
        if (bytesScanned + fileInfo.size > bounds.maxTotalBytes) { full = true; break; }
        let value;
        try { value = await readFile(target); } catch { continue; }
        bytesScanned += value.length;
        if (value.includes(0)) continue;
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(value); } catch { continue; }
        const lower = text.toLowerCase();
        if (!needles.some(needle => lower.includes(needle))) continue;
        if (!found.includes(relative)) found.push(relative);
        if (found.length >= bounds.limit) { full = true; break; }
      }
    }
  }
  return found;
}
