import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sha256, validateTranslation } from '../../exchange/index.mjs';
import { now, clone } from './project-state.mjs';

export function createImageTasks({
  projectState, connections, nativeRuntime, issues, lifecycle, emit, errorMessage,
}) {
  const { store, requiredProject, updateProject } = projectState;
  const { getSettings, connectionFor } = connections;
  const { nativeTools, loadImages } = nativeRuntime;
  const { addIssue } = issues;

  function queueImages(projectId) {
    const project = requiredProject(projectId);
    const offset = project.imageOffset ?? 0;
    const connection = project.runConfig?.connections.technical ?? (getSettings().roles.technical.useShared ? getSettings().connection : getSettings().roles.technical.connection);
    const fingerprint = sha256({ kind: 'image-ocr', source: project.imageSourceBase ?? project.sourceFingerprint, offset, model: connection.model, endpoint: connection.baseUrl });
    const existing = store.taskByFingerprint(projectId, fingerprint);
    if (existing) {
      if (['paused', 'stale', 'queued'].includes(existing.status)) store.putTask(projectId, { ...existing, status: 'queued', connection: clone(connection), attempts: existing.status === 'stale' ? 0 : existing.attempts, error: undefined });
      return;
    }
    store.putTask(projectId, { id: randomUUID(), projectId, role: 'technical', kind: 'image-ocr', status: 'queued', fingerprint, connection: clone(connection), offset, unitIds: [], input: [], attempts: 0, createdAt: now() });
  }

  async function executeImages(initial, signal) {
    const projectId = initial.projectId;
    const task = { ...initial, status: 'running', attempts: initial.attempts + 1 };
    store.putTask(projectId, task); emit('project', projectId);
    try {
      const project = requiredProject(projectId);
      const imageAdapter = await loadImages();
      if (!imageAdapter) {
        updateProject(projectId, { imagesPrepared: true });
        store.putTask(projectId, { ...task, status: 'skipped', error: '图片处理模块未启用' });
        return;
      }
      const connection = await connectionFor('technical', task.connection);
      const result = await imageAdapter.prepareImages({ gameDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'), inventory: project.inventory?.images ?? [], connection, fontPath: getSettings().fontPath, signal, offset: task.offset, limit: 1,
        materialize: project.workbenchDir ? files => nativeTools.materializeSource({ gameDir: project.gameDir, workspaceDir: project.workbenchDir, files, signal }) : undefined,
        artifactDir: path.join(project.workspaceDir, 'requests', 'images'),
        onProgress: ({ completed, total }) => { if (!lifecycle.closed && !signal.aborted) updateProject(projectId, { stage: `识别图片文字 ${completed}/${total}` }); },
      });
      if (signal.aborted) throw new Error('图片识别已暂停');
      if (!Array.isArray(result.units) || result.binding?.format !== 'pinhao-images-1' || !Array.isArray(result.binding.files) || !Number.isInteger(result.nextOffset) || typeof result.done !== 'boolean' || (!result.done && result.nextOffset <= task.offset)) throw new Error('图片模块返回无效检查点');
      const ids = new Set(store.units(projectId).map((unit) => unit.legacyId));
      const units = [];
      for (const raw of result.units) {
        if (typeof raw.id !== 'string' || !raw.id.startsWith('image:') || ids.has(raw.id) || typeof raw.source !== 'string') throw new Error('图片模块返回重复或无效 ID');
        const unit = { id: `u-${sha256(`${projectId}:${raw.id}`).slice(0, 24)}`, legacyId: raw.id, kind: 'image_text', source: raw.source, sourceHash: sha256(raw.source), translation: raw.source, notes: raw.notes ?? '', tokens: raw.tokens ?? [], context: { ...raw.context, controlFingerprint: sha256({}) }, revision: 0, status: 'pending' };
        try { validateTranslation(unit, unit.source); units.push(unit); ids.add(raw.id); }
        catch (error) { addIssue(projectId, 'image-text', errorMessage(error)); }
      }
      const currentFiles = project.imageBinding?.files ?? [];
      const incomingFiles = new Set(result.binding.files.map((file) => file.relative));
      const binding = { ...result.binding, files: [...currentFiles.filter((file) => !incomingFiles.has(file.relative)), ...result.binding.files] };
      store.transaction(projectId, () => {
        const position = store.counts(projectId).total;
        units.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
        const base = project.imageSourceBase ?? project.sourceFingerprint;
        const imageIdentity = binding.files.map((file) => [file.relative, file.sourceHash, file.regions]).sort(([a], [b]) => a.localeCompare(b));
        const patch = { imageBinding: binding, imageSourceBase: base, imageOffset: result.nextOffset, imagesPrepared: result.done, sourceFingerprint: sha256({ base, images: imageIdentity }), stage: result.done ? '图片文字已整理' : '继续识别图片文字' };
        updateProject(projectId, patch);
        store.putTask(projectId, { ...task, status: 'succeeded', requestArtifacts: result.requestArtifacts, finishedAt: now() });
      });
      for (const issue of result.issues ?? []) addIssue(projectId, 'image-text', `${issue.file ? `${issue.file}：` : ''}${issue.message}`);
    } catch (error) {
      if (signal.aborted || lifecycle.closed) { if (!lifecycle.closed) store.putTask(projectId, { ...task, status: 'paused' }); return; }
      store.putTask(projectId, { ...task, status: 'skipped', error: errorMessage(error), finishedAt: now() });
      addIssue(projectId, 'image-text', `本轮图片处理保留原图：${errorMessage(error)}`);
      updateProject(projectId, { imagesPrepared: true, stage: '图片原图已保留，继续文字制作' });
    }
  }

  return { queueImages, executeImages };
}
