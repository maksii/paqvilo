// The end of a child process's output.
//
// Node.js reports `close` (and execFile answers) when every end of the output pipes is closed, not when the child exits. A
// process that lives on can hold such an end: one the child started, or on Windows one that another thread of this process
// started at the same moment, which inherits the pipes of both. A CLR plug-in host held the output of a PowerShell in this
// way until its runtime closed it, and the close waited for that output.

// From the exit until the output counts as read. What the child wrote is in the pipe by then, so this is one more read, and
// a process that still writes to the pipe does not extend it.
const OUTPUT_GRACE_MS = 250;

/**
 * Ends the output of `child` once it has exited, whoever still holds the pipes: `close` follows, and an execFile callback
 * gets what was read. `endMark` is the last line that the child writes to a text stdout: the output ends as soon as it is
 * read. Without it, or when it does not come, the output ends after a moment, and a caller that must know whether it is
 * whole looks for the mark. Returns `child`.
 */
export function releaseOutputAtExit(child, { endMark = null } = {}) {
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
