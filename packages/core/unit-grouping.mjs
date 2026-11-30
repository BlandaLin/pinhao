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

export function textTargetGroups(units) {
  return groupUnits(units).flatMap(group => group[0]?.context?.syncGroup ? [group] : group.map(unit => [unit]));
}

/** Constrain the next send to the actual groups selected from the failed page. */
export function textRetryPage(task, remaining) {
  if (!task.retryPageUnitIds?.length) return remaining;
  const ids = new Set(task.retryPageUnitIds);
  const page = textTargetGroups(remaining).filter(group => group.some(unit => ids.has(unit.id)));
  if (page.some(group => group.some(unit => !ids.has(unit.id)))) {
    throw Object.assign(new Error('同步显示组成员已更新，不能沿用上次缩小的文字页。'), { code: 'TEXT_GROUP_CAPACITY_EXCEEDED', category: 'model_capacity' });
  }
  return page.length ? page.flat() : remaining;
}

export function shrinkTextPage(task, requestedUnits, candidates) {
  const previous = task.retryPageUnitIds && new Set(task.retryPageUnitIds);
  if (previous && requestedUnits.some(unit => !candidates.has(unit.id) && !previous.has(unit.id))) return;
  const groups = textTargetGroups(requestedUnits).filter(group => group.every(unit => !candidates.has(unit.id)));
  const target = Math.max(1, Math.floor(requestedUnits.length / 2));
  const page = [];
  for (const group of groups) {
    if (page.length && page.length + group.length > target) break;
    page.push(...group);
  }
  if (page.length && page.length < requestedUnits.length) {
    return { retryMaxUnits: page.length, retryPageUnitIds: page.map(unit => unit.id) };
  }
}

export function textPageCapacityFailure(error, requestedUnits, candidates) {
  if (error.code !== 'MODEL_OUTPUT_TRUNCATED') return error;
  const groups = textTargetGroups(requestedUnits).filter(group => group.some(unit => !candidates.has(unit.id)));
  if (groups.length !== 1) return error;
  return Object.assign(new Error('一个完整文字或同步显示组超出模型输出容量，无法继续缩小本页。请调整模型容量后继续。', { cause: error }), {
    code: 'TEXT_GROUP_CAPACITY_EXCEEDED', category: 'model_capacity', unitIds: groups[0].map(unit => unit.id),
    reasons: ['complete-output'], stopReason: 'indivisible-group-capacity',
    transportRequests: error.transportRequests, fetchStarted: error.fetchStarted,
  });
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
