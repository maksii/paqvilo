// The watch thread of project-code-watch.mjs: it runs while the main thread may be blocked, so it reads the marks of
// the main thread from shared memory, and it writes and ends the process without the main thread's help.
import fs from 'node:fs';
import { workerData } from 'node:worker_threads';
import { stalledMessage } from './project-code-watch.mjs';

const { flags, started, label, limitMs, intervalMs, pid } = workerData;
const ACTIVE = 0;
const WAITING = 1;
const LENGTH = 2;

const watch = setInterval(() => {
  if (!Atomics.load(flags, ACTIVE) || Atomics.load(flags, WAITING)) return;
  if (Date.now() - started[0] < limitMs) return;
  // Once: the process can outlive this tick while the signal is delivered.
  clearInterval(watch);
  const name = new TextDecoder().decode(label.slice(0, Atomics.load(flags, LENGTH)));
  try {
    fs.writeSync(2, stalledMessage(name, limitMs));
  } catch {
    /* Standard error may be closed; the process still ends. */
  }
  // SIGKILL: a served runtime listens for SIGTERM to shut down, and that listener runs on the blocked main thread, so
  // SIGTERM would never end it. (Windows ends the process for either signal.)
  process.kill(pid, 'SIGKILL');
}, intervalMs);
