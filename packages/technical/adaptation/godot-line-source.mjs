import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readNativeTargetManifest } from '../native-targets.mjs';
import { checkedPath } from './paths.mjs';
import { formatFailure } from './format-capabilities.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stale = (file, field, detail) => formatFailure('FORMAT_SOURCE_STALE', `${file}（${field}）：${detail}`, { file, field });

async function sameWindowsFile(left, right) {
  if (process.platform !== 'win32' || left.toLowerCase() !== right.toLowerCase()) return false;
  const [a, b] = await Promise.all([stat(left, { bigint: true }), stat(right, { bigint: true })]);
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

/** Bind the separately materialized reader, scene and source to the native workbench. */
export async function godotLineSources({ manifestPath, sourceRoot, files, signal }) {
  const manifest = await readNativeTargetManifest({ manifestPath, signal });
  const wanted = new Set(files), records = new Map(), hashes = new Map();
  const windowsNames = process.platform === 'win32' ? new Map(files.map(file => [file.toLowerCase(), file])) : undefined;
  const scripts = Object.entries(manifest?.files ?? {}).filter(([script, meta]) => script.endsWith('.gd')
    && Array.isArray(meta?.godotCanvasLineSources) && meta.godotCanvasLineSources.some(site => typeof site?.file === 'string'
      && (wanted.has(site.file) || windowsNames?.has(site.file.toLowerCase()))));
  if (manifest && !scripts.length) return {};
  let info;
  try { info = JSON.parse(await readFile(path.join(path.dirname(manifestPath), 'technical', 'product-source.json'), { encoding: 'utf8', signal })); }
  catch (error) {
    if (!manifest && error.code === 'ENOENT') return {};
    if (signal?.aborted) throw error;
    throw stale(files[0], 'nativeSource', '无法读取封存的 Godot 行来源绑定');
  }
  if (info.schema !== 'pinhao-native-source-v1' || info.engine !== 'Godot'
      || typeof info.nativeSource !== 'string') return {};
  const [source, native] = await Promise.all([realpath(sourceRoot), realpath(info.nativeSource)]);
  if (source !== native && !await sameWindowsFile(source, native)) return {};
  if (!manifest) throw stale(files[0], 'nativeManifestPath', '绑定的 Godot 原生清单封印无法验证，请重新提取原生来源');
  const requestedFile = async name => {
    if (wanted.has(name)) return name;
    const alias = windowsNames?.get(name.toLowerCase());
    if (alias) {
      try {
        const [left, right] = await Promise.all([checkedPath(sourceRoot, name), checkedPath(sourceRoot, alias)]);
        if (await sameWindowsFile(left, right)) return alias;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
  const verifyHash = async (name, expected, sealed, field, file) => {
    if (typeof expected !== 'string' || sealed !== expected) throw stale(file, field, `封存的 ${name} 摘要与行来源声明不一致`);
    try {
      if (!hashes.has(name)) hashes.set(name, digest(await readFile(await checkedPath(sourceRoot, name), { signal })));
    } catch (error) {
      if (signal?.aborted) throw error;
      throw stale(file, field, `封存的行来源 ${name} 无法读取`);
    }
    if (hashes.get(name) !== expected) throw stale(file, field, `封存的行来源 ${name} 内容已变化，请重新提取`);
  };
  for (const [script, meta] of scripts) {
    for (const site of meta.godotCanvasLineSources) {
      if (typeof site?.file !== 'string') continue;
      const file = await requestedFile(site.file);
      if (!file) continue;
      if (site.displaySite?.file !== script || !site.scene?.endsWith('.tscn')
          || !['draw_string', 'draw_multiline_string'].includes(site.displaySite.call)) throw stale(file, 'displaySite', '封存的 Godot 显示行读取位置无效');
      await verifyHash(script, site.scriptHash, meta.sha256, 'scriptHash', file);
      await verifyHash(site.scene, site.sceneHash, manifest.files[site.scene]?.sha256, 'sceneHash', file);
      await verifyHash(site.file, site.sha256, manifest.files[site.file]?.sha256, 'sha256', file);
      records.set(file, { sha256: site.sha256, script, scriptHash: site.scriptHash, scene: site.scene,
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
