import { setImmediate as nextTurn } from 'node:timers/promises';

const SLICE_MS = 50;

/**
 * `await pause()` between the parts of long synchronous work gives everything else that waits on this process a turn
 * once the work has run for about 50 ms, and costs nothing before that.
 */
export function createPacer() {
  let started = performance.now();
  return async function pause() {
    if (performance.now() - started < SLICE_MS) return;
    await nextTurn();
    started = performance.now();
  };
}

/** Runs a generator to its end, giving other work of this process a turn after each slice of about 50 ms. */
export async function runInSteps(steps) {
  const pause = createPacer();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await pause();
  }
}

/** One turn for everything else that waits on this process. */
export const giveTurn = () => nextTurn();
