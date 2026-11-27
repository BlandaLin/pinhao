import { sourceBoundary } from '../exchange/source-context.mjs';

function sceneKey(unit) {
  const context = unit.context ?? {};
  return JSON.stringify([context.file ?? context.map ?? '', context.event ?? '', context.page ?? '', context.scene ?? '']);
}

export function groupUnits(units) {
  const groups = new Map();
  for (const unit of units) {
    const c = unit.context ?? {};
    const boundary = c.syncGroup ? null : sourceBoundary(unit);
    const key = c.syncGroup ? `sync:${c.syncGroup}` : boundary ? `source:${boundary.blockKey}`
      : c.file || c.map || c.event !== undefined || c.scene !== undefined || c.page !== undefined
      ? `scene:${sceneKey(unit)}` : `unit:${unit.id}`;
    const group = groups.get(key) ?? []; group.push(unit); groups.set(key, group);
  }
  return [...groups.values()];
}

export function truncatedBatchLimit(task, requestedUnits, candidates) {
  const remaining = requestedUnits.filter(unit => !candidates.has(unit.id));
  if (!remaining.length) return;
  const groups = groupUnits(remaining).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
  // Retrying the same indivisible group cannot reduce the output required.
  if (groups.length === 1 && remaining.length === requestedUnits.length) return;
  return Math.max(1, Math.floor(Math.min(task.retryMaxUnits ?? requestedUnits.length, requestedUnits.length) / 2));
}

export function retainTaskUnits(task, eligible, allUnits, indexes = {}) {
  const current = indexes.current ?? new Map(allUnits.map(unit => [unit.id, unit]));
  const available = indexes.available ?? new Map(eligible.map(unit => [unit.id, unit]));
  const matches = input => {
    if (indexes.reserved?.has(input.id)) return false;
    const unit = available.get(input.id);
    return unit && unit.revision === input.revision && unit.sourceHash === input.sourceHash;
  };
  const changedGroups = new Set(task.input.filter(input => !matches(input)).map(input => current.get(input.id)?.context?.syncGroup).filter(Boolean));
  return task.input.filter(matches).map(input => available.get(input.id)).filter(unit => !changedGroups.has(unit.context?.syncGroup));
}

export function createRunScope(scopeUnitIds) {
  const ids = scopeUnitIds ? new Set(scopeUnitIds) : undefined;
  return unit => !ids || ids.has(unit.id);
}
