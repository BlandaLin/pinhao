import { stat } from 'node:fs/promises';

// A recovery snapshot is committed atomically while the ordinary rotation is unavailable.
export const checkpointFiles = statePath => [`${statePath}.recovery`, statePath, `${statePath}.previous`];

export async function findCheckpointFile(statePath) {
  for (const file of checkpointFiles(statePath)) {
    try { await stat(file); return file; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
