// The end of a child process's output.
//
// Node.js reports `close` (and execFile answers) when every end of the output pipes is closed, not when the child exits. A
// process that lives on can hold such an end: one the child started, or on Windows one that another thread of this process
// started at the same moment, which inherits the pipes of both. A CLR plug-in host held the output of a PowerShell in this
// way until its runtime closed it, and the close waited for that output.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// From the exit until the output counts as read. What the child wrote is in the pipe by then, and one turn of the event
// loop reads a full pipe, so the output is whole after one more turn, however long this process was busy before. A process
// that still writes to the pipe does not extend it.
const OUTPUT_GRACE_MS = 250;

/**
 * Ends the output of `child` once it has exited, whoever still holds the pipes: `close` follows, and an execFile callback
 * gets what was read. `endMark` is the last line that the child writes to a text stdout: the output ends as soon as it is
 * read. Without it, or when it does not come, the output ends after a moment, and a caller that must know whether it is
 * whole looks for the mark. Returns `child`.
 */
export function releaseOutputAtExit(child, { endMark = '' } = {}) {
  let tail = '',
    exited = false,
    timer;
  const release = () => {
    clearTimeout(timer);
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const releaseWhole = () => {
    if (exited && tail.trimEnd().endsWith(endMark)) release();
  };
  if (endMark)
    child.stdout?.on('data', (text) => {
      tail = (tail + text).slice(-2 * endMark.length);
      releaseWhole();
    });
  child.once('exit', () => {
    exited = true;
    // setImmediate: after one more read of the pipes, also when this process was busy for the whole moment.
    timer = setTimeout(() => setImmediate(release), OUTPUT_GRACE_MS);
    if (endMark) releaseWhole();
  });
  child.once('close', () => clearTimeout(timer));
  return child;
}

/**
 * Runs `start(options)`, a spawnSync or execFileSync call, with files for the output of its program, and for `input`. While
 * such a call waits, this thread can end no process that holds a pipe; a file has no end to wait for, so the call answers
 * when the program has exited, and the file then holds all it wrote, without a size limit. Returns the `result` of the call
 * with `stdout` and `stderr`. Where no temporary file can be made the call gets pipes, as `options` say.
 */
export function withOutputFiles(options, start) {
  const { input, encoding } = options;
  const rest = { ...options };
  for (const name of ['input', 'encoding', 'maxBuffer']) delete rest[name];
  const descriptors = [];
  let folder;
  const open = (name, flags) => {
    descriptors.push(fs.openSync(path.join(folder, name), flags, 0o600));
    return descriptors.at(-1);
  };
  const output = (name) => fs.readFileSync(path.join(folder, name), encoding === 'buffer' ? undefined : encoding);
  try {
    let stdio;
    try {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-output-'));
      if (input !== undefined) fs.writeFileSync(path.join(folder, 'input'), input, { mode: 0o600 });
      stdio = [input === undefined ? 'ignore' : open('input', 'r'), open('stdout', 'w'), open('stderr', 'w')];
    } catch {
      return { result: start(options) };
    }
    return { result: start({ ...rest, stdio }), stdout: output('stdout'), stderr: output('stderr') };
  } finally {
    for (const descriptor of descriptors) fs.closeSync(descriptor);
    try {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      /* The system's temporary folder keeps what cannot be removed. */
    }
  }
}

/** spawnSync that answers when the program has exited, whoever still holds its output (withOutputFiles). */
export function runSync(file, args, options = {}) {
  const { result, stdout, stderr } = withOutputFiles(options, (given) => spawnSync(file, args, given));
  return { ...result, stdout: result.stdout ?? stdout, stderr: result.stderr ?? stderr };
}
