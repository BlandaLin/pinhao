import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readNativeTargetManifest } from '../native-targets.mjs';
import { checkedPath } from './paths.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Bind the separately materialized reader, scene and source to the native workbench. */
export async function godotLineSources({ manifestPath, sourceRoot, files, signal }) {
  const manifest = await readNativeTargetManifest({ manifestPath, signal });
  if (!manifest) return {};
  const wanted = new Set(files), records = new Map(), hashes = new Map();
  const hashOf = async file => {
    if (!hashes.has(file)) hashes.set(file, digest(await readFile(await checkedPath(sourceRoot, file), { signal })));
    return hashes.get(file);
  };
  const info = JSON.parse(await readFile(path.join(path.dirname(manifestPath), 'technical', 'product-source.json'), { encoding: 'utf8', signal }));
  if (info.schema !== 'pinhao-native-source-v1' || info.engine !== 'Godot'
      || typeof info.nativeSource !== 'string' || await realpath(sourceRoot) !== await realpath(info.nativeSource)) return {};
  for (const [script, meta] of Object.entries(manifest.files)) {
    if (!script.endsWith('.gd') || !Array.isArray(meta.godotCanvasLineSources)) continue;
    for (const site of meta.godotCanvasLineSources) {
      if (!site || !wanted.has(site.file) || site.displaySite?.file !== script || !site.scene?.endsWith('.tscn')
          || !['draw_string', 'draw_multiline_string'].includes(site.displaySite.call)
          || manifest.files[site.file]?.sha256 !== site.sha256 || manifest.files[site.scene]?.sha256 !== site.sceneHash
          || meta.sha256 !== site.scriptHash || await hashOf(script) !== site.scriptHash
          || await hashOf(site.scene) !== site.sceneHash || await hashOf(site.file) !== site.sha256) continue;
      records.set(site.file, { sha256: site.sha256, script, scriptHash: site.scriptHash, scene: site.scene,
        sceneHash: site.sceneHash, manifestSha256: manifest.manifestSha256, sourceRoot });
    }
  }
  return Object.fromEntries(records);
}

/** The caller has already compared every byte outside these substitutions. */
export function verifyGodotLines({ file, source, before, units, translations }) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(before);
  if (digest(before) !== source.sha256 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/u.test(text)) return false;
  const bom = before.subarray(0,3).equals(Buffer.from([0xef,0xbb,0xbf])) ? 3 : 0;
  for (const unit of units) {
    const { byteStart: start, byteEnd: end } = unit.locator;
    const target = translations[unit.id] ?? unit.rawSource;
    if (unit.locator.file !== file || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < bom || start >= end || end > before.length || start !== bom && before[start - 1] !== 10
        || end !== before.length && before[end] !== 10 && !(before[end] === 13 && before[end + 1] === 10)
        || /[\r\n]/.test(unit.rawSource) || typeof target !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/u.test(target)) return false;
  }
  return true;
}
