import { randomUUID } from 'node:crypto';
import { createVersionCarryoverIndex } from './version-carryover-index.mjs';
import {
  CARRYOVER_RULE_VERSION, carryoverDigest, carryoverPosition, carryoverProofConflict, carryoverSourceRow,
  carryoverSyncGroup, carryoverTargetConflict, carryoverTargetProof,
} from './version-carryover-proof.mjs';

const failure = reason => Object.assign(new Error(reason), { carryoverReason: reason });
const blocked = reason => ({ status: 'blocked', count: 0, reason });
const publicBinding = binding => binding ? {
  lineageId: binding.lineageId, sourceProjectId: binding.sourceProjectId, targetProjectId: binding.targetProjectId,
  method: binding.method, revision: binding.revision,
} : null;
const publicItem = item => ({
  unitId: item.unitId, sourceUnitId: item.sourceUnitId, sourceProjectId: item.sourceProjectId,
  sourceFingerprint: item.sourceFingerprint, sourceName: item.sourceName, sourceRevision: item.sourceRevision,
  status: item.status, reason: item.reason, token: item.token, sourceTranslation: item.translation,
});
const sourceRecord = (snapshot, unitId) => {
  const unit = snapshot.unit(unitId), evidence = unit && carryoverSourceRow(snapshot.project, unit, snapshot.revision(unitId, unit.revision));
  return evidence && { evidence, translation: unit.translation };
};
const pendingView = (unitId, candidate, project) => ({
  unitId, sourceUnitId: candidate.evidence.sourceUnitId, sourceProjectId: project.id,
  sourceFingerprint: project.sourceFingerprint, sourceName: project.name, sourceRevision: candidate.evidence.revision,
  status: 'pending', translation: candidate.translation,
});
const mayWrite = unit => unit?.status === 'pending' && unit.revision === 0;

function historyByUnit(decisions) {
  const history = new Map();
  for (const decision of decisions) {
    if (!history.has(decision.unitId)) history.set(decision.unitId, []);
    history.get(decision.unitId).push(decision);
  }
  return history;
}

export function createVersionCarryover({ dataDir, store, getSettings, availableProject, validateTextTranslation,
  commitUnit, isBusy, now, emit, wake }) {
  const contextualize = project => ({ ...project, targetLanguage: project.targetLanguage ?? getSettings().targetLanguage });
  const index = createVersionCarryoverIndex({ dataDir, store, contextualize });
  const invalidations = new Set();
  const unsubscribe = store.watchCarryoverCommits(projectId => {
    if (invalidations.has(projectId) || !index.tracksSource(projectId)) return;
    invalidations.add(projectId);
    queueMicrotask(() => {
      if (invalidations.delete(projectId)) index.refreshSource(projectId);
    });
  });
  const readTarget = id => {
    try {
      const location = store.checkCarryoverTarget(id);
      const project = contextualize(availableProject(id));
      store.checkCarryoverTarget(id);
      return { project, location };
    } catch { throw failure('target-unavailable'); }
  };
  const targetView = (projectId, project, decisions) => {
    const units = store.units(projectId), byId = new Map(), groups = new Map();
    for (const unit of units) {
      byId.set(unit.id, unit);
      const group = carryoverSyncGroup(unit);
      if (group === undefined) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(unit);
    }
    const reserved = new Set(store.tasks(projectId, { statuses: ['queued', 'running', 'paused'] }).flatMap(task => {
      if (task.role === 'technical') return [];
      return task.unitIds?.length ? task.unitIds : (task.input ?? []).flatMap(item => typeof item?.id === 'string' ? [item.id] : []);
    }));
    return { project, units, byId, groups, decisions, reserved, busy: isBusy(projectId) };
  };
  const groupFor = (target, unit) => {
    const group = carryoverSyncGroup(unit);
    return (target.groups.get(group) ?? [unit]).toSorted((a, b) => a.id.localeCompare(b.id));
  };
  const findCandidate = (target, unit, snapshot, rowsAt) => {
    if (!mayWrite(unit)) return { reason: 'target-edited' };
    if (target.busy || target.reserved.has(unit.id)) return { reason: 'target-busy' };
    const position = carryoverPosition(target.project, unit);
    if (!position) return { reason: 'semantic-mismatch' };
    const rows = rowsAt(position.locationKey);
    if (!rows.length) return { reason: 'no-source' };
    // Only the independent project reader can supply text or confirm indexed metadata.
    if (rows.length !== 1) return { reason: 'ambiguous' };
    const indexed = rows[0], candidate = sourceRecord(snapshot, indexed.sourceUnitId);
    if (!candidate || carryoverDigest(indexed) !== carryoverDigest(candidate.evidence)) return { reason: 'source-stale' };
    const proof = carryoverTargetProof(target.project, unit);
    const reason = carryoverProofConflict(candidate.evidence, proof)
      ?? carryoverTargetConflict(target.project, unit, candidate.translation, { units: target.units, validateTextTranslation, proof });
    return { candidate, proof, reason };
  };
  const plan = (target, unitId, binding, snapshot, rowsAt) => {
    const unit = target.byId.get(unitId);
    if (!unit) return { reason: 'target-changed' };
    if (!target.project.prepared || target.project.acceptance?.pendingIntegration || !target.project.sourceFingerprint) return { reason: 'target-busy' };
    const selected = findCandidate(target, unit, snapshot, rowsAt);
    if (selected.reason) return selected;
    const members = groupFor(target, unit).map(other => ({
      unit: other, ...(other === unit ? selected : findCandidate(target, other, snapshot, rowsAt)),
    }));
    if (members.some(member => member.reason || member.candidate.translation !== selected.candidate.translation)) {
      return { ...selected, reason: 'sync-group' };
    }
    const token = carryoverDigest([binding, target.project.sourceFingerprint, members.map(member => [
      member.unit.id, member.unit.revision, member.proof, member.candidate.evidence,
    ])]);
    if (members.some(member => target.decisions.get(member.unit.id)?.some(item => item.token === token && item.status === 'rejected'))) {
      return { ...selected, token, reason: 'rejected' };
    }
    return { ...selected, members, token };
  };
  const inspectHistory = decisions => {
    const groups = new Map(), verified = new Map();
    for (const decision of decisions) {
      const key = JSON.stringify([decision.sourceProjectId, decision.sourceIdentity]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(decision);
    }
    for (const group of groups.values()) {
      const [{ sourceProjectId, sourceIdentity }] = group;
      let reader;
      try {
        reader = store.openCarryoverReader(sourceProjectId);
        if (reader.identity !== sourceIdentity) continue;
        reader.snapshot(raw => {
          const snapshot = { ...raw, project: contextualize(raw.project) };
          for (const item of group) {
            const live = sourceRecord(snapshot, item.sourceUnitId);
            if (live && item.sourceEvidence === carryoverDigest(live.evidence)) verified.set(item.id, live.translation);
          }
        });
      } catch { /* The decision and target translation stay readable when the source is offline. */ }
      finally { reader?.close(); }
    }
    return decisions.map(decision => {
      const translation = verified.get(decision.id);
      return decision.status === 'adopted' && translation === undefined
        ? { ...decision, status: 'invalid', reason: 'source-stale' }
        : { ...decision, translation };
    });
  };
  const scan = ({ projectId, unitId, offset: start = 0, limit: size = 50, sourceProjectId, sourceFingerprint }) => {
    const offset = Number.isSafeInteger(start) ? Math.max(0, start) : 0;
    const limit = Number.isSafeInteger(size) ? Math.max(0, Math.min(100, size)) : 50;
    let current;
    try { current = readTarget(projectId); }
    catch {
      const items = unitId ? [publicItem({ unitId, ...blocked('target-unavailable') })] : [];
      return { binding: null, summaries: [], items, offset, total: items.length };
    }
    const { project, location } = current, binding = project.versionCarryoverBinding;
    const scope = item => (sourceProjectId === undefined || sourceProjectId === item.sourceProjectId)
      && (sourceFingerprint === undefined || sourceFingerprint === item.sourceFingerprint);
    const decisions = store.carryoverDecisions(projectId, unitId);
    const historical = inspectHistory(decisions.filter(scope));
    const eligibleBinding = binding && binding.targetProjectId === projectId && binding.sourceProjectId !== projectId
      && binding.targetIdentity === location.identity && binding.sourceIdentity !== location.identity;
    let proposed;
    if (eligibleBinding) {
      const target = targetView(projectId, project, historyByUnit(unitId ? store.carryoverDecisions(projectId) : decisions));
      try {
        proposed = index.read(binding, (snapshot, rowsAt) => {
          if (sourceProjectId !== undefined && sourceProjectId !== snapshot.project.id
            || sourceFingerprint !== undefined && sourceFingerprint !== snapshot.project.sourceFingerprint) return [];
          const available = unitId ? [target.byId.get(unitId)] : target.units.filter(mayWrite);
          return available.flatMap(unit => {
            const id = unit?.id ?? unitId, result = plan(target, id, binding, snapshot, rowsAt);
            if (result.reason === 'rejected' || result.reason && !unitId) return [];
            const item = result.candidate ? pendingView(id, result.candidate, snapshot.project)
              : { unitId: id, sourceProjectId: snapshot.project.id, sourceFingerprint: snapshot.project.sourceFingerprint, sourceName: snapshot.project.name };
            return [{ ...item, ...(result.reason ? blocked(result.reason) : { status: 'pending', token: result.token }) }];
          });
        });
      } catch { /* A missing or unusable derived index cannot grant permission. */ }
    }
    if (unitId) {
      const selected = proposed?.find(item => item.status === 'pending') ?? historical.at(-1)
        ?? proposed?.[0] ?? { unitId, ...blocked(!binding ? 'unbound' : eligibleBinding ? 'source-unavailable' : 'target-unavailable') };
      return { binding: publicBinding(binding), summaries: [], items: [publicItem(selected)], offset: 0, total: 1 };
    }
    const items = [...(proposed ?? []), ...historical].filter(scope);
    const summaries = new Map();
    for (const item of items) {
      const key = JSON.stringify([item.sourceProjectId, item.sourceFingerprint]);
      if (!summaries.has(key)) summaries.set(key, { sourceProjectId: item.sourceProjectId, sourceFingerprint: item.sourceFingerprint,
        sourceName: item.sourceName, pending: 0, adopted: 0, rejected: 0, invalid: 0 });
      summaries.get(key)[item.status]++;
    }
    return { binding: publicBinding(binding), summaries: [...summaries.values()],
      items: items.slice(offset, offset + limit).map(publicItem), offset, total: items.length };
  };

  const execute = ({ projectId, unitId, token }, status) => {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || typeof unitId !== 'string') return blocked('target-changed');
    let result, reader;
    try {
      const initial = readTarget(projectId);
      const past = store.carryoverDecisions(projectId, unitId).find(item => item.token === token);
      if (past) return past.status === status ? { status, count: 0 } : blocked('target-edited');
      const binding = initial.project.versionCarryoverBinding;
      if (!binding) return blocked('unbound');
      if (binding.targetProjectId !== projectId || binding.sourceProjectId === projectId
        || binding.targetIdentity !== initial.location.identity || binding.sourceIdentity === initial.location.identity) return blocked('target-unavailable');
      // Snapshot only index evidence before acquiring the seats. The source and target rows
      // are both read again after the source's independent SQLite writer reservation.
      const indexedByLocation = new Map();
      const preflight = index.read(binding, (snapshot, rowsAt, sourceUnchanged) => {
        const target = targetView(projectId, initial.project, historyByUnit(store.carryoverDecisions(projectId)));
        const indexed = plan(target, unitId, binding, snapshot, key => {
          if (!indexedByLocation.has(key)) indexedByLocation.set(key, rowsAt(key));
          return indexedByLocation.get(key);
        });
        return { indexed, sourceUnchanged };
      });
      if (!preflight) return blocked('source-unavailable');
      const { indexed, sourceUnchanged } = preflight;
      if (indexed.reason || indexed.token !== token) return blocked(indexed.reason === 'no-source' || !indexed.reason ? 'source-stale' : indexed.reason);
      result = store.withCarryoverWriterSeats(binding.sourceProjectId, projectId, () => {
        reader = store.openCarryoverReader(binding.sourceProjectId, { immediate: true });
        if (reader.identity !== binding.sourceIdentity) throw failure('source-unavailable');
        return reader.snapshot(raw => {
          // Rule evidence covers uniqueness as well as the chosen row. Any intervening commit
          // can add a new candidate at the same position even if the chosen revision is unchanged.
          if (!sourceUnchanged()) throw failure('source-stale');
          return store.transaction(projectId, () => {
            const snapshot = { ...raw, project: contextualize(raw.project) };
            const targetNow = readTarget(projectId);
            if (targetNow.location.identity !== binding.targetIdentity || carryoverDigest(targetNow.project.versionCarryoverBinding) !== carryoverDigest(binding)) {
              throw failure('target-changed');
            }
            const target = targetView(projectId, targetNow.project, historyByUnit(store.carryoverDecisions(projectId)));
            const current = plan(target, unitId, binding, snapshot, key => indexedByLocation.get(key) ?? []);
            if (current.reason || current.token !== token) throw failure(current.reason === 'no-source' || !current.reason ? 'source-stale' : current.reason);
            const members = status === 'adopted' ? current.members : current.members.filter(member => member.unit.id === unitId);
            for (const { unit, candidate, proof } of members) {
              const source = candidate.evidence;
              const next = status === 'adopted' ? commitUnit(projectId, unit, { translation: candidate.translation, status: 'translated' }, unit.revision) : unit;
              store.putCarryoverDecision(projectId, {
                id: carryoverDigest([token, unit.id]), token, unitId: unit.id, status, decidedAt: now(),
                lineageId: binding.lineageId, bindingRevision: binding.revision, ruleVersion: CARRYOVER_RULE_VERSION,
                sourceProjectId: source.sourceProjectId, sourceIdentity: binding.sourceIdentity, sourceName: snapshot.project.name,
                sourceFingerprint: source.sourceFingerprint, sourceUnitId: source.sourceUnitId, sourceRevision: source.revision,
                sourcePosition: source.position, sourceHash: source.sourceHash, sourceTranslationHash: source.translationHash,
                sourceEvidence: carryoverDigest(source), targetFingerprint: target.project.sourceFingerprint, targetSourceHash: proof.sourceHash,
                targetTranslationHash: carryoverDigest(next.translation), targetRevision: next.revision,
              });
            }
            reader.checkLocation();
            store.checkCarryoverTarget(projectId);
            return { status, count: members.length };
          });
        });
      });
    } catch (error) { return blocked(error.carryoverReason ?? 'source-unavailable'); }
    finally { reader?.close(); }
    emit('project', projectId);
    if (status === 'adopted') wake();
    return result;
  };

  return {
    commands: {
      bindVersionCarryover({ projectId, sourceProjectId }) {
        const invalid = cause => Object.assign(new Error('请选择不同且仍可访问的已登记旧版本工程', { cause }), { code: 'INVALID_CARRYOVER_BINDING' });
        const identity = cause => Object.assign(new Error('工程位置或数据库身份已改变，请重新连接工程', { cause }), { code: 'CARRYOVER_WORKSPACE_IDENTITY' });
        let current;
        try { current = readTarget(projectId); } catch (error) { throw identity(error); }
        const previous = current.project.versionCarryoverBinding;
        const revision = (current.project.versionCarryoverBindingRevision ?? 0) + 1;
        let binding;
        if (sourceProjectId !== null) {
          if (typeof sourceProjectId !== 'string' || sourceProjectId === projectId) throw invalid();
          let reader;
          try {
            reader = store.openCarryoverReader(sourceProjectId);
            if (reader.identity === current.location.identity) throw invalid();
            const source = reader.snapshot(({ project }) => project);
            if (previous?.sourceProjectId === sourceProjectId && previous.sourceIdentity !== reader.identity) throw identity();
            if (previous?.sourceProjectId === sourceProjectId && previous.sourceIdentity === reader.identity
              && previous.targetIdentity === current.location.identity) return { binding: publicBinding(previous) };
            const parentBinding = source.versionCarryoverBinding;
            if (parentBinding?.sourceProjectId === projectId) throw invalid();
            binding = { lineageId: parentBinding?.targetProjectId === sourceProjectId && parentBinding.targetIdentity === reader.identity
              ? parentBinding.lineageId : randomUUID(), sourceProjectId, targetProjectId: projectId, method: 'manual', revision,
              sourceIdentity: reader.identity, targetIdentity: current.location.identity };
          } catch (error) { throw error.code === 'workspace-identity' ? identity(error) : invalid(error); }
          finally { reader?.close(); }
        } else if (!previous) return { binding: null };
        store.transaction(projectId, () => {
          const latest = readTarget(projectId);
          if (latest.location.identity !== current.location.identity || carryoverDigest(latest.project.versionCarryoverBinding) !== carryoverDigest(previous)) throw identity();
          store.patchProject(projectId, { versionCarryoverBinding: binding, versionCarryoverBindingRevision: revision });
        });
        index.removeProject();
        emit('project', projectId);
        return { binding: publicBinding(binding) };
      },
      previewVersionCarryover: scan,
      applyVersionCarryover: input => execute(input, 'adopted'),
      rejectVersionCarryover: input => execute(input, 'rejected'),
      versionCarryoverDetails: input => scan({ ...input, unitId: undefined }),
    },
    close() { unsubscribe(); invalidations.clear(); index.close(); },
    removeProject: index.removeProject,
  };
}
