import path from 'node:path';
import { lstat, open } from 'node:fs/promises';
import { isPrivateGamePath } from '../core/private-paths.mjs';

const zipSuffixes = new Set(['', '.zip', '.pak', '.bin', '.dat']);
export const isZipCandidate = file => zipSuffixes.has(path.posix.extname(file).toLowerCase()) && !isPrivateGamePath(file);

const metadataTablePath = /(?:^|\/)(?:configs?|configurations?|settings?|parameters?|licen[cs]es?|copying|notices?|third[-_ ]?party(?:[-_ ]?notices?)?|readme|changelog|docs?)(?:[._ /-]|$)/i;
export const isMetadataTable = file => /\.(?:csv|tsv)$/i.test(file) && metadataTablePath.test(file);

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** A failed or unstable read gives no verdict. Only the indexer can confirm a ZIP signature. */
export async function detectZipFile(file, absolutePath, size, expectedInfo) {
  if (!isZipCandidate(file) || size < 4) return false;
  let handle;
  try {
    const info = expectedInfo ?? await lstat(absolutePath);
    if (!info.isFile()) return;
    handle = await open(absolutePath, 'r');
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(info, opened)) return;
    const bytes = Buffer.alloc(4);
    const { bytesRead } = await handle.read(bytes, 0, 4, 0);
    if (bytesRead !== 4 || (expectedInfo && !sameFile(opened, await handle.stat()))) return;
    return [0x504b0304, 0x504b0506].includes(bytes.readUInt32BE());
  } catch { return; }
  finally { await handle?.close(); }
}
