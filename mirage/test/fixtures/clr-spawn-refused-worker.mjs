// A CLR host start the system refuses, as Node reports it: in the worker it wraps, the system call behind spawn answers
// with the error workerData.refusal names, so no host process is ever created. Node throws most of these errors
// (`spawn EPERM`) and emits the others later, with the whole path of the program in the message (`spawn <path> EACCES`).
import { ChildProcess } from 'node:child_process';
import { getSystemErrorMap } from 'node:util';
import { workerData } from 'node:worker_threads';

const refusal = workerData.refusal ?? 'EINVAL';
const [errno] = [...getSystemErrorMap()].find(([, [name]]) => name === refusal);
const { spawn } = ChildProcess.prototype;
ChildProcess.prototype.spawn = function (options) {
  this._handle.spawn = () => errno;
  return spawn.call(this, options);
};
await import(workerData.workerUrl);
