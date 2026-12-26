// The Node options of the paqvilo process that also apply to a program it starts in a second process.

// These act on one process: the inspector binds a port, which two processes cannot share, and watch mode would start the
// program again on its own.
const OWN_PROCESS = /^--(?:inspect|debug-port|watch)/;

/**
 * Most commands run inside the paqvilo process, so a preload (`--import`, a proxy or certificate hook for example) or a
 * heap limit applies to them. This keeps that true for the programs that run in a child process.
 */
export function programNodeOptions(execArgv = process.execArgv) {
  const options = [];
  for (let index = 0; index < execArgv.length; index++) {
    if (!OWN_PROCESS.test(execArgv[index])) options.push(execArgv[index]);
    // The value of a left-out option can be the next argument (--inspect-port 9230).
    else if (!execArgv[index].includes('=') && execArgv[index + 1]?.startsWith('-') === false) index++;
  }
  return options;
}
