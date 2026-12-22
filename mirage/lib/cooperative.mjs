import { setImmediate as nextTurn } from 'node:timers/promises';

const SLICE_MS = 50;

/** Runs a generator to its end, giving other work of this process a turn after each slice of about 50 ms. */
export async function runInSteps(steps) {
  let started = performance.now();
  let step = steps.next();
  while (!step.done) {
    if (performance.now() - started >= SLICE_MS) {
      await nextTurn();
      started = performance.now();
    }
    step = steps.next();
  }
  return step.value;
}

/** One turn for everything else that waits on this process. */
export const giveTurn = () => nextTurn();
