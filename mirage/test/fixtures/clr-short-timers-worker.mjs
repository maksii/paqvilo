// A clock for a CLR worker in which every time below workerData.keepMs is over at once and a longer one never passes: the
// step whose limit is the shorter one times out, however fast its host answers.
import { workerData } from 'node:worker_threads';

globalThis.setTimeout = (callback, milliseconds) => {
  if (milliseconds < workerData.keepMs) queueMicrotask(callback);
  return 0;
};
globalThis.clearTimeout = () => {};
await import(workerData.workerUrl);
