import fs from 'node:fs';

/** Whether this process has a console, visible or hidden: only then does the console's output device open. */
function hasConsole() {
  try {
    fs.closeSync(fs.openSync('\\\\.\\CONOUT$', 'r+'));
    return true;
  } catch {
    return false;
  }
}

/**
 * The `windowsHide` of a command that a test helper starts with piped output. On Windows a hidden child gets a console
 * host of its own, a conhost.exe per command; a child without the option shares the console of this process and starts
 * none. A test file has a console when a terminal or `node --test` started it. Started by a process without one, its
 * children would each open a window, so there they stay hidden. A command that needs a console of its own names
 * `windowsHide: true` itself.
 */
export const HIDES_CHILD_WINDOW = process.platform !== 'win32' || !hasConsole();
