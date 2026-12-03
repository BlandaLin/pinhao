import type { ChangeCursor, ServiceChange } from "../../../packages/contracts/index";

export function createChangeTracker() {
  let streamId: string | undefined;
  let revision: number | undefined;
  return {
    notification(change?: ServiceChange): true | string {
      if (!change || !Number.isSafeInteger(change.revision) || change.revision < 1) {
        revision = undefined;
        return true;
      }
      const contiguous = revision !== undefined && change.revision === revision + 1;
      revision = change.revision;
      return contiguous && change.scope === "project" && typeof change.projectId === "string" && change.projectId
        ? change.projectId : true;
    },
    snapshot(cursor?: ChangeCursor) {
      if (!cursor && streamId === undefined) return false; // Older services may only sequence pushes.
      if (!cursor || !cursor.streamId || !Number.isSafeInteger(cursor.revision) || cursor.revision < 0) {
        streamId = undefined;
        revision = undefined;
        return true;
      }
      const missed = cursor.streamId !== streamId || revision === undefined || cursor.revision > revision;
      // A push may already have arrived while this snapshot was in flight.
      if (missed) { streamId = cursor.streamId; revision = cursor.revision; }
      return missed;
    },
  };
}

export function createRefreshQueue(
  run: (force: boolean, projects: ReadonlySet<string>) => Promise<void>,
  interval = 500,
) {
  let pending = false;
  let forced = false;
  let projects = new Set<string>();
  let running = false;
  let disposed = false;
  let lastStarted = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];

  function schedule(immediate = false) {
    if (disposed || running || timer !== undefined || !pending) return;
    const delay = immediate ? 0 : Math.max(0, interval - (Date.now() - lastStarted));
    if (delay) timer = setTimeout(() => { timer = undefined; void start(); }, delay);
    else void start();
  }

  async function start() {
    if (disposed || running || !pending) return;
    const force = forced;
    const currentProjects = projects;
    projects = new Set();
    const currentWaiters = waiters;
    pending = false; forced = false; waiters = [];
    running = true; lastStarted = Date.now();
    try {
      await run(force, currentProjects);
      for (const waiter of currentWaiters) waiter.resolve();
    } catch (error) {
      for (const waiter of currentWaiters) waiter.reject(error);
    } finally {
      running = false;
      schedule();
    }
  }

  return {
    notify(change: boolean | string = false) {
      if (disposed) return;
      pending = true;
      if (typeof change === "string") projects.add(change);
      else forced ||= change;
      schedule();
    },
    request() {
      if (disposed) return Promise.resolve();
      pending = true; forced = true;
      const result = new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      schedule(true);
      return result;
    },
    dispose() {
      disposed = true; pending = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const waiter of waiters) waiter.resolve();
      waiters = [];
    },
  };
}
