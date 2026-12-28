// The end of a child process's output.
//
// Node.js reports `close` (and execFile answers) when every end of the output pipes is closed, not when the child exits. A
// process that lives on can hold such an end: one the child started, or on Windows one that another thread of this process
// started at the same moment, which inherits the pipes of both. A CLR plug-in host held the output of a PowerShell in this
// way until its runtime closed it, and the close waited for that output.
//
// CommonJS, because git.mjs loads it in the middle of a synchronous read, and Node.js before 22.12 cannot require() an ES
// module. Everything else imports child-output.mjs.
const childProcess = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
function releaseOutputAtExit(child, { endMark = '' } = {}) {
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

/** All that a program wrote to `descriptor`: read by position, as the program moved the common one. */
function contentOf(descriptor, encoding) {
  const content = Buffer.alloc(fs.fstatSync(descriptor).size);
  let length = 0,
    read;
  do {
    read = fs.readSync(descriptor, content, length, content.length - length, length);
    length += read;
  } while (read > 0 && length < content.length);
  const whole = content.subarray(0, length);
  return !encoding || encoding === 'buffer' ? whole : whole.toString(encoding);
}

/** Writes by position too: the program reads from the start. */
function fill(descriptor, input) {
  const content = typeof input === 'string' ? Buffer.from(input) : input;
  for (let length = 0; length < content.length;)
    length += fs.writeSync(descriptor, content, length, content.length - length, length);
}

/**
 * Runs `start(options)`, a spawnSync or execFileSync call, with files for the output of its program, and for `input`. While
 * such a call waits, this thread can end no process that holds a pipe; a file has no end to wait for, so the call answers
 * when the program has exited, and the file then holds all it wrote, without a size limit. Returns the `result` of the call
 * with `stdout` and `stderr`; an error of `start` gets both. Where no temporary file can be made the call gets pipes, as
 * `options` say.
 *
 * A file loses its name as soon as it is open, so a process that is ended during the call leaves nothing behind. A program
 * cannot write to a full disk: it then ends with a failure, or without the output that its caller expects. So a caller
 * takes only the documented status of an answer, or the output itself, as the answer.
 */
function withOutputFiles(options, start) {
  const { input, encoding } = options;
  const rest = { ...options };
  for (const name of ['input', 'encoding', 'maxBuffer']) delete rest[name];
  const descriptors = [],
    named = [];
  const open = () => {
    const { O_CREAT, O_EXCL, O_RDWR } = fs.constants;
    const file = path.join(os.tmpdir(), `paqvilo-output-${randomBytes(12).toString('hex')}`);
    const descriptor = fs.openSync(file, O_CREAT | O_EXCL | O_RDWR, 0o600);
    descriptors.push(descriptor);
    try {
      fs.unlinkSync(file);
    } catch {
      // A file system that keeps an open file: removed after the call.
      named.push(file);
    }
    return descriptor;
  };
  try {
    let stdin, stdout, stderr;
    try {
      stdin = input === undefined ? 'ignore' : open();
      if (input !== undefined) fill(stdin, input);
      stdout = open();
      stderr = open();
    } catch {
      return { result: start(options) };
    }
    const output = () => ({ stdout: contentOf(stdout, encoding), stderr: contentOf(stderr, encoding) });
    let result;
    try {
      result = start({ ...rest, stdio: [stdin, stdout, stderr] });
    } catch (error) {
      throw Object.assign(error, output());
    }
    return { result, ...output() };
  } finally {
    for (const descriptor of descriptors) fs.closeSync(descriptor);
    for (const file of named)
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* The system's temporary folder keeps what cannot be removed. */
      }
  }
}

/** spawnSync that answers when the program has exited, whoever still holds its output (withOutputFiles). */
function runSync(file, args, options = {}) {
  const { result, stdout, stderr } = withOutputFiles(options, (given) => childProcess.spawnSync(file, args, given));
  return { ...result, stdout: result.stdout ?? stdout, stderr: result.stderr ?? stderr };
}

module.exports = { releaseOutputAtExit, runSync, withOutputFiles };
