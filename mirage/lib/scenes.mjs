import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DataError } from './data-error.mjs';
import { assertExpectedRunId } from './scene-id.mjs';
import { systemClock } from './runtime-clock.mjs';

// Run status, like wait(), measures real time even when the simulated organization's clock is frozen.
const timestamp = () => new Date(systemClock.now()).toISOString();

function context(actor, signal, run) {
  return {
    signal,
    actor(contactId) {
      signal.throwIfAborted();
      return actor(contactId, signal);
    },
    wait(ms) {
      if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647)
        throw new DataError('Scene wait requires a whole number of milliseconds from 0 to 2147483647.');
      const pending = delay(ms, undefined, { signal });
      // A handler can finish with a wait still outstanding. Its cancellation still rejects for an awaiting caller.
      pending.catch(() => {});
      return pending;
    },
    progress(completed, total, message = '') {
      if (signal.aborted) return;
      if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(total) || completed < 0 || completed > total)
        throw new DataError('Scene progress requires whole counts from zero through the total.');
      if (typeof message !== 'string' || message.length > 500)
        throw new DataError('A scene progress message must be a string of at most 500 characters.');
      Object.assign(run, { completed, total, message });
    },
  };
}

/** One in-memory run per scene. Only public metadata and a copy of the latest progress leave the controller. */
export function createScenes({ scenes, actor, runInScope = (fn) => fn(), isClosing }) {
  const latest = new Map();
  const active = new Map();
  let closed = false;

  // A stop or close can come from another runtime. Abort listeners run in the caller's scope.
  function cancel({ controller, run }) {
    run.status = 'stopping';
    runInScope(() => controller.abort());
  }

  function lookup(id) {
    if (typeof id !== 'string' || !id.trim()) throw new DataError('A scene ID is required.');
    const scene = scenes.get(id);
    if (!scene) throw new DataError('Scene not found.', 404, 'SceneNotFound');
    return scene;
  }
  function snapshot({ id, name, description, packId }) {
    const run = latest.get(id);
    return { id, name, description, packId, run: run ? { ...run } : null };
  }

  return {
    pending: () => active.size,
    list: () => ({ scenes: Array.from(scenes.values(), snapshot) }),
    start(id, expectedRunId) {
      const scene = lookup(id);
      if (closed || isClosing?.()) throw new DataError('The scene controller is closed.', 409, 'ScenesClosed');
      assertExpectedRunId(expectedRunId);
      // Compare and reserve synchronously. A quick run in another tab can finish between a refresh and Start.
      if (expectedRunId !== undefined && expectedRunId !== (latest.get(id)?.runId ?? null))
        throw new DataError('The scene has run since your last refresh.', 409, 'SceneRunChanged');
      if (active.has(id)) throw new DataError('This scene is already running.', 409, 'SceneRunning');
      const controller = new AbortController();
      const { signal } = controller;
      const run = {
        runId: randomUUID(),
        status: 'running',
        startedAt: timestamp(),
        finishedAt: null,
        completed: 0,
        total: 0,
        message: '',
      };
      const execute = async () => {
        try {
          // A synchronous return ends the actor lifetime before the handler's queued callbacks can run.
          const work = signal.aborted ? null : scene.run(context(actor, signal, run));
          if (typeof work?.then === 'function') await work;
          run.status = 'completed';
        } catch {
          // Pack errors can contain request data. Never publish the error or its stack.
          run.status = 'failed';
          if (!signal.aborted) run.message = 'Scene failed.';
        } finally {
          if (signal.aborted) run.status = 'stopped';
          run.finishedAt = timestamp();
          active.delete(id);
          controller.abort();
        }
      };
      const done = runInScope(() => Promise.resolve().then(execute));
      active.set(id, { run, controller, done });
      latest.set(id, run);
      return { scene: snapshot(scene) };
    },
    stop(id, runId) {
      const scene = lookup(id);
      if (typeof runId !== 'string' || !runId.trim()) throw new DataError('A scene run ID is required.');
      const current = active.get(id);
      if (current?.run.runId !== runId)
        throw new DataError('This scene run is no longer active.', 409, 'SceneRunNotActive');
      cancel(current);
      return { scene: snapshot(scene) };
    },
    async close() {
      closed = true;
      const pending = [...active.values()];
      if (!pending.length) return;
      pending.forEach(cancel);
      // A trusted handler can await work that ignores the signal. Give cooperative cleanup at most one second.
      let timer;
      try {
        const limit = new Promise((resolve) => (timer = setTimeout(resolve, 1000)));
        await Promise.race([Promise.all(pending.map(({ done }) => done)), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
