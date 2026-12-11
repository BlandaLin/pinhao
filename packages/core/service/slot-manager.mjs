import { createReviewPageLanes } from '../review-round.mjs';

export function createSlotManager({ getLimit, isClosing, wake, onChanged = () => {} }) {
  const active = new Map();
  const surplusWaiters = new Set();
  const reviewPages = createReviewPageLanes();
  const full = () => active.size >= getLimit();
  let lastProject;

  function dispatchReady(projectIds, tryDispatchOne) {
    let index = projectIds.indexOf(lastProject) + 1;
    let misses = 0;
    while (misses < projectIds.length && !full() && !isClosing()) {
      index %= projectIds.length;
      const projectId = projectIds[index++];
      if (tryDispatchOne(projectId)) {
        lastProject = projectId;
        misses = 0;
      } else misses++;
    }
  }

  function reserve(task, review, controller = new AbortController()) {
    if (isClosing() || full() || active.has(task.id)) return;
    if (task.reviewPage && !reviewPages.start(task, review.queued, review.project, review.unitById)) return;
    const job = { projectId: task.projectId, kind: task.kind ?? task.role, controller };
    active.set(task.id, job);
    onChanged();
    return {
      signal: controller.signal,
      release() {
        // A late finalizer may run after the same task ID was admitted again.
        if (active.get(task.id) !== job) return;
        active.delete(task.id);
        if (task.reviewPage) reviewPages.release(task);
        onChanged();
        wake();
      },
    };
  }

  async function acquirePoolSlot(parentId, { worker, signal }) {
    const parent = active.get(parentId);
    signal.throwIfAborted();
    if (!parent || isClosing()) throw new DOMException('技术任务已停止', 'AbortError');
    parent.controller.signal.throwIfAborted();
    if (worker === 0) return () => {}; // Worker zero borrows the parent's existing slot.

    const admission = AbortSignal.any([signal, parent.controller.signal]);
    return new Promise((resolve, reject) => {
      const clean = () => {
        surplusWaiters.delete(attempt);
        admission.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        clean();
        reject(admission.reason ?? new DOMException('技术任务已停止', 'AbortError'));
      };
      const attempt = () => {
        if (isClosing() || active.get(parentId) !== parent || admission.aborted) return cancel();
        const slot = reserve({ id: `adaptation:${parentId}:${worker}`, projectId: parent.projectId,
          kind: 'adaptation-worker' }, undefined, parent.controller);
        if (slot) { clean(); resolve(slot.release); }
      };
      surplusWaiters.add(attempt);
      admission.addEventListener('abort', cancel, { once: true });
      wake();
    });
  }

  return {
    dispatchReady,
    tryAcquire: (task, review) => reserve(task, review),
    acquirePoolSlot,
    admitSurplus() { for (const attempt of surplusWaiters) attempt(); },
    waitForEarlierReviewPages: reviewPages.wait,
    get count() { return active.size; },
    get full() { return full(); },
    hasProject(projectId) {
      for (const job of active.values()) if (job.projectId === projectId) return true;
      return false;
    },
    projectTasks(projectId) {
      const tasks = [];
      for (const [id, job] of active) if (job.projectId === projectId) tasks.push({ id, kind: job.kind });
      return tasks;
    },
    cancelTask(id) { active.get(id)?.controller.abort(); },
    cancelProject(projectId) {
      for (const job of active.values()) if (job.projectId === projectId) job.controller.abort();
    },
    cancelAll() { for (const job of active.values()) job.controller.abort(); },
  };
}
