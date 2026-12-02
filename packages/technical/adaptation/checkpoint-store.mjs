import { open, readFile, rename, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { checkpointFiles } from './checkpoint-files.mjs';
import { sanitizeTechnicalData } from './task-state.mjs';

const parseCheckpoint = text => {
  try { const result = JSON.parse(text); return result?.format === 'pinhao-adaptation-task-1' ? result : null; } catch { return null; }
};

async function readCheckpoint(filePath) {
  const file = await open(filePath, 'r');
  try {
    let position = (await file.stat()).size, fragments = [];
    // Old journals contain complete single-line states. Read only the newest valid record.
    while (position > 0) {
      const size = Math.min(position, 65536), buffer = Buffer.allocUnsafe(size);
      position -= size;
      const { bytesRead } = await file.read(buffer, 0, size, position);
      let end = bytesRead;
      for (let index = bytesRead - 1; index >= 0; index--) {
        if (buffer[index] !== 10) continue;
        fragments.unshift(buffer.subarray(index + 1, end));
        const result = parseCheckpoint(Buffer.concat(fragments).toString('utf8'));
        if (result) return result;
        fragments = [];
        end = index;
      }
      fragments.unshift(buffer.subarray(0, end));
    }
    const result = parseCheckpoint(Buffer.concat(fragments).toString('utf8'));
    if (result) return result;
    // A legacy pretty-printed JSON is one state, not an append journal.
    const prefix = Buffer.alloc(256);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    if (/^\s*\{\s*[\r\n]/.test(prefix.subarray(0, bytesRead).toString('utf8'))) {
      const legacy = parseCheckpoint(await readFile(filePath, 'utf8'));
      if (legacy) return legacy;
    }
    throw new Error('技术任务进度文件需要完整的状态记录');
  } finally { await file.close(); }
}

const checkpointAccess = new Map();
async function withCheckpointAccess(statePath, operation) {
  const absolute = path.resolve(statePath);
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  const prior = checkpointAccess.get(key) ?? Promise.resolve();
  const active = prior.then(operation, operation);
  checkpointAccess.set(key, active);
  try { return await active; }
  finally { if (checkpointAccess.get(key) === active) checkpointAccess.delete(key); }
}

async function readCompleteCheckpoint(statePath) {
  let failure;
  for (const filePath of checkpointFiles(statePath)) {
    try { return sanitizeTechnicalData(await readCheckpoint(filePath)); }
    catch (error) { if (error.code !== 'ENOENT') failure ??= error; }
  }
  if (failure) throw failure;
  return null;
}

export async function readAdaptationState(statePath) {
  if (!statePath) return null;
  return withCheckpointAccess(statePath, () => readCompleteCheckpoint(statePath));
}

export function createAdaptationStateWriter(statePath) {
  let initialized = false, deferred = false;
  const busy = error => ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);
  const serialize = value => `${JSON.stringify(sanitizeTechnicalData(value))}\n`;
  const rotate = async (from, to, optional = false) => {
    for (let attempt = 0; ; attempt++) {
      try { await rename(from, to); return; }
      catch (error) {
        if (optional && error.code === 'ENOENT') return;
        if (!busy(error) || deferred || attempt >= 5) return error;
        await new Promise(resolve => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
  };
  const save = async snapshot => {
    await mkdir(path.dirname(statePath), { recursive: true });
    const pending = `${statePath}.pending`, recovery = `${statePath}.recovery`;
    const write = text => writeFile(pending, text, { encoding: 'utf8', flush: true });
    const previous = initialized ? null : await readCompleteCheckpoint(statePath);
    let failure;
    if (previous) {
      // A corrupt recovery file may have made the reader select current or .previous.
      // Only promote a validated, normalized record on the first save after reopening.
      await write(serialize(previous));
      failure = await rotate(pending, recovery);
    }
    // Atomically retire the recovery slot before installing a newer primary checkpoint.
    failure ??= await rotate(recovery, statePath, true);
    await write(snapshot);
    failure ??= await rotate(statePath, `${statePath}.previous`, true);
    failure ??= await rotate(pending, statePath);
    if (!failure) { initialized = true; deferred = false; return; }

    const backupError = await rotate(pending, recovery);
    const warning = backupError ? 'unavailable' : 'recovery';
    if (deferred !== warning) {
      const detail = backupError ? `备用检查点也无法更新（${backupError.code}）` : '最新进度已保存到备用检查点';
      process.emitWarning(`技术任务继续运行，检查点轮转暂缓（${failure.code}），${detail}。`, { code: 'ADAPTATION_CHECKPOINT_DEFERRED' });
    }
    deferred = warning;
    if (backupError) await rm(pending, { force: true }).catch(() => {});
  };
  return state => {
    if (!statePath) return Promise.resolve();
    const snapshot = serialize(state);
    return withCheckpointAccess(statePath, () => save(snapshot));
  };
}
