import { sha256 } from '../../exchange/index.mjs';
import { createRequestReferenceSelector } from '../request-batches.mjs';
import { createSemanticContext } from '../semantic-state.mjs';
import { buildStoryContext } from '../../exchange/story.mjs';

export const now = () => new Date().toISOString();

export const clone = (value) => structuredClone(value);

export function createProjectState({ workspaceStore, emit }) {
  const storyCache = new Map();
  // Local writes are synchronous. unitVersion also invalidates views after an external database commit.
  const reviewWrites = new Map();
  let reviewWriteVersion = 0;
  const trackReviewWrite = (projectId, material) => {
    let writes = reviewWrites.get(projectId);
    if (!writes) { writes = new Map(); reviewWrites.set(projectId, writes); }
    writes.set(material, ++reviewWriteVersion);
  };
  const store = { ...workspaceStore,
    put(table, value, projectId) {
      const result = workspaceStore.put(table, value, projectId);
      if (table === 'issues' && projectId) trackReviewWrite(projectId, 'issues');
      return result;
    },
    putTask(projectId, task) {
      const result = workspaceStore.putTask(projectId, task);
      if (task.reviewRoundId && task.reviewStage) trackReviewWrite(projectId, task.reviewStage);
      return result;
    } };

  const projectSnapshots = new Map(), textSnapshots = new Map();

  const textSnapshot = id => {
    const version = store.unitVersion(id);
    let snapshot = textSnapshots.get(id);
    if (!snapshot || snapshot.version !== version) {
      let units, positions, structureVersion;
      const changed = snapshot && store.unitChangesSince(id, snapshot.version);
      if (changed) {
        positions = snapshot.positions ??= new Map(snapshot.units.map((unit, index) => [unit.id, index]));
        const updates = changed.map(key => [positions.get(key), store.unit(id, key)]);
        if (updates.every(([index, unit]) => index !== undefined && unit)) {
          units = snapshot.units.slice();
          if (updates.every(([index, unit]) => unit.sourceHash === snapshot.units[index].sourceHash && sha256(unit.context) === sha256(snapshot.units[index].context))) structureVersion = snapshot.structureVersion;
          for (const [index, unit] of updates) units[index] = unit;
        }
      }
      if (!units) { units = store.units(id); positions = undefined; }
      structureVersion ??= sha256(units.map(unit => [unit.id, unit.sourceHash, unit.context]));
      snapshot = { version, structureVersion, units, positions,
        get context() { return this.semanticContext ??= createSemanticContext(units); },
        get references() { return this.selector ??= createRequestReferenceSelector(units, { story: projectStory(id, units) }); } };
      textSnapshots.set(id, snapshot);
    }
    return snapshot;
  };

  const requiredProject = id => {
    const version = store.rowVersion('projects', id);
    let snapshot = projectSnapshots.get(id);
    if (!snapshot || snapshot.version !== version) {
      const project = store.one('projects', id);
      if (!project) { projectSnapshots.delete(id); throw new Error('请从项目列表重新选择项目'); }
      snapshot = { version, project }; projectSnapshots.set(id, snapshot);
    }
    return snapshot.project;
  };
  const availableProject = id => {
    const project = requiredProject(id);
    if (project.unavailable) throw Object.assign(new Error(project.lastError), { code: 'PROJECT_LOCATION_UNAVAILABLE' });
    return project;
  };
  const projects = () => store.ids('projects').map(requiredProject);
  const updateProject = (id, patch) => {
    const changes = { ...patch, updatedAt: now() };
    if (changes.adaptationRequest?.id) {
      const previous = requiredProject(id).adaptationRequest;
      changes.adaptationRequest = { ...changes.adaptationRequest,
        ...(previous?.id !== changes.adaptationRequest.id ? { accountingVersion: 1 }
          : previous.accountingVersion ? { accountingVersion: previous.accountingVersion } : {}) };
    }
    const p = { ...requiredProject(id), ...changes };
    store.patchProject(id, changes); projectSnapshots.set(id, { version: store.rowVersion('projects', id), project: p });
    if (['paused', 'completed', 'failed', 'cancelled'].includes(patch.status)) textSnapshots.delete(id);
    emit('project', id); return p;
  };

  const commitUnit = (projectId, unit, patch, expectedRevision, { semanticIntent = false } = {}) => {
    const current = store.unit(projectId, unit.id);
    if (!current || current.revision !== expectedRevision) { const error = new Error(`文字已更新，请重新载入：${unit.id}`); error.code = 'REVISION_CONFLICT'; throw error; }
    const changed = semanticIntent || (patch.translation ?? current.translation) !== current.translation || (patch.notes ?? current.notes) !== current.notes;
    const next = Object.fromEntries(Object.entries({ ...current, ...patch, revision: current.revision + (changed ? 1 : 0) }).filter(([, value]) => value !== undefined));
    if (current.translationLanguage && patch.translation !== undefined && (semanticIntent || patch.translation !== current.translation)) {
      delete next.translationLanguage;
    }
    if (patch.translation !== undefined && patch.translation !== current.translation) {
      if (!Object.hasOwn(patch, 'termChoices')) delete next.termChoices;
      if (!Object.hasOwn(patch, 'terminologyNormalization')) delete next.terminologyNormalization;
      if (!Object.hasOwn(patch, 'terminologyReview')) delete next.terminologyReview;
    }
    store.putUnit(projectId, next);
    if (changed) store.addRevision(projectId, next);
    return next;
  };

  function projectStory(projectId, units = textSnapshot(projectId).units) {
    const project = requiredProject(projectId);
    const snapshot = textSnapshot(projectId);
    const key = sha256([project.sourceFingerprint, snapshot.units === units ? snapshot.structureVersion : units.map(unit => [unit.id, unit.sourceHash,
      ...(unit.context?.sourceContext ? [unit.context.sourceContext] : [])])]);
    let entry = storyCache.get(projectId);
    if (entry?.key !== key) { entry = { key, story: buildStoryContext(units, { sourceRevision: project.sourceFingerprint }) }; storyCache.set(projectId, entry); }
    return entry.story;
  }

  return {
    reviewWrites, trackReviewWrite, store, textSnapshot, requiredProject,
    availableProject, projects, updateProject, commitUnit, projectStory,
    getCachedTextSnapshot: id => textSnapshots.get(id),
    invalidateSnapshots(id) { projectSnapshots.delete(id); textSnapshots.delete(id); },
    forgetProject(id) { projectSnapshots.delete(id); textSnapshots.delete(id); storyCache.delete(id); reviewWrites.delete(id); },
    clear() { projectSnapshots.clear(); textSnapshots.clear(); storyCache.clear(); reviewWrites.clear(); },
  };
}
