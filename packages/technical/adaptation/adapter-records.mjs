import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { checkedPath, relativeFile } from './paths.mjs';
import { isPrivateGamePath } from '../../core/private-paths.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { PYTHON_ADAPTER_PROTOCOL } from './python-adapter-driver.mjs';

export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const candidateIdFor = ({ manifest, codeHash, expectedArchiveHash }) =>
  `candidate-${hash({ manifest, codeHash, expectedArchiveHash }).slice(0, 40)}`;
export const timestamp = () => new Date().toISOString();

export const actions = ['detect', 'extract', 'validate', 'roundtrip', 'build', 'assemble'];

export const bindingName = 'pinhao-adapter-binding.json';
// Per-resource size gate. Engines that already ship as an unpacked tree put whole scenario
// databases or asset tables in one file; 256 MiB covers those while keeping one read bounded
// (a 256 MiB file becomes ~341M base64 characters inside the worker). Packed archives
// (zip/xp3/rgssad/pck) are handled by the archive resolver, not by this gate.
export const RESOURCE_SIZE_LIMIT = 256 * 1024 * 1024;
const recordWrites = new Map();

export async function appendRecord(file, value) {
  const previous = recordWrites.get(file) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(file, 'a');
    try { await handle.writeFile(`\n${JSON.stringify(value)}\n`); await handle.sync(); }
    finally { await handle.close(); }
  });
  recordWrites.set(file, operation);
  try { await operation; }
  finally { if (recordWrites.get(file) === operation) recordWrites.delete(file); }
}

export function manifestRecord(value) {
  if (typeof value?.engine !== 'string' || !value.engine.trim()) throw formatFailure('FORMAT_ENGINE_INVALID', 'manifest.engine 需要非空的引擎名称', { field: 'manifest.engine' });
  if (![1,2].includes(value.schemaVersion) || !/^[a-z][a-z0-9-]{1,79}$/.test(value.id) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(value.version ?? '') || typeof value.license !== 'string' || !value.license.trim()) throw new Error('适配清单需要版本、引擎和来源许可证');
  if (!Array.isArray(value.scope?.files) || !value.scope.files.length || value.scope.files.length > 20000) throw new Error('适配清单需要明确的资源文件范围');
  const files = [...new Set(value.scope.files.map(file => relativeFile(file)))].sort();
  if (files.some(file => isPrivateGamePath(file))) throw new Error('适配范围不能包含存档或私人配置');
  if (files.length !== value.scope.files.length || new Set(files.map(file => file.toLowerCase())).size !== files.length) throw new Error('适配范围存在重复文件');
  const sources = value.sources ?? [];
  if (!Array.isArray(sources) || sources.length > 40 || sources.some(source => typeof source.license !== 'string' || !source.license || !/^https:\/\//.test(source.url ?? ''))) throw new Error('参考资料需要公开 HTTPS 来源和许可证');
  const launchFile = value.launchFile === undefined ? undefined : relativeFile(value.launchFile);
  const container = value.container ? { file: relativeFile(value.container.file), format: value.container.format } : undefined;
  if (container && !['zip', 'xp3', 'rgss', 'rgssad', 'rgss3a', 'pck'].includes(container.format)) throw new Error('归档配方请选择已登记的成熟封包格式');
  const execution = value.execution;
  if (value.verification !== undefined && (value.schemaVersion !== 2 || !value.verification || typeof value.verification !== 'object' || Array.isArray(value.verification) || JSON.stringify(value.verification).length > 24000)) throw new Error('格式验证提案需要schemaVersion 2及有限声明；提案不会授予宿主资格');
  if (execution && (execution.runtime !== 'python' || !Array.isArray(execution.wheels ?? []) || (execution.wheels ?? []).length > 80)) throw new Error('脚本配方请选择受管 Python 和锁定的 wheel 依赖');
  if (execution && execution.protocol !== PYTHON_ADAPTER_PROTOCOL) throw Object.assign(new Error(`Python 配方需要 ${PYTHON_ADAPTER_PROTOCOL} 六函数模块；不执行旧 CLI 配方`), { code: 'PYTHON_ADAPTER_PROTOCOL' });
  return { schemaVersion: value.schemaVersion, id: value.id, version: value.version, engine: value.engine.slice(0, 120), license: value.license.slice(0, 120), scope: { files, ...(typeof value.scope.description === 'string' ? { description: value.scope.description.slice(0, 2000) } : {}) }, ...(execution ? { execution: { runtime: 'python', protocol: PYTHON_ADAPTER_PROTOCOL, wheels: execution.wheels ?? [], readFiles: [...new Set((execution.readFiles ?? []).map(file => relativeFile(file)))].sort() } } : {}), ...(value.schemaVersion === 2 && value.verification ? { verification: JSON.parse(JSON.stringify(value.verification)) } : {}), ...(container ? { container } : {}), ...(launchFile ? { launchFile } : {}), sources: sources.map(({ url, license }) => ({ url, license })) };
}

export async function resourceHashes(gameDir, files, { signal, maxFileBytes = RESOURCE_SIZE_LIMIT, digests = new Map() } = {}) {
  const result = {};
  for (const file of files) {
    signal?.throwIfAborted();
    const target = await checkedPath(gameDir, file);
    const info = await lstat(target);
    if (!info.isFile()) throw new Error(`适配资源须为普通文件：${file}`);
    if (info.size > maxFileBytes) throw new Error(`适配资源大小达到上限，请使用已注册的格式工具：${file}`);
    if (!digests.has(target)) digests.set(target, hash(await readFile(target, { signal })));
    result[file] = digests.get(target);
  }
  return result;
}

export const archiveHash = async (gameDir, file, signal) => {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(await checkedPath(gameDir, file),{signal})) digest.update(bytes);
  return digest.digest('hex');
};
