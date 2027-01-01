// Ownership of agent discovery files. A discovery file holds the bearer token of one agent API, so it must not
// outlive the process that serves that API: the owner removes it on every exit it can observe, and a file whose
// owner was ended without notice is recognised as stale by readers and removed by the next agent start.
import fs from 'node:fs';
import path from 'node:path';
import { restrictToCurrentUserAsync } from '../mirage/lib/flow-vault.mjs';
import { isAlive, processIdentity } from './process-identity.mjs';
import { stopOwners, TERMINATION_FALLBACK } from './signal-forwarding.mjs';

/** Discovery files of the agent servers that are live in this process (absolute paths). */
const live = new Set();
// Signals whose default action ends the process without an 'exit' event.
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const handlers = new Map();
let earliestOwnProcessStart = performance.timeOrigin;

// Wall time can step backwards after Node records timeOrigin. Sample wall time first, then subtract monotonic
// elapsed time: a delayed second read only makes this start bound earlier. Keep every observed lower bound so a
// later forward correction cannot reject owner metadata written during an observed backward correction.
function observeOwnProcessStart() {
  const now = Date.now();
  earliestOwnProcessStart = Math.min(earliestOwnProcessStart, now - performance.now());
  return Math.floor(earliestOwnProcessStart);
}

function removeLiveFiles() {
  for (const file of live) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A file that cannot be removed while the process ends is left for the next agent start to sweep.
    }
  }
}

function endedBy(signal) {
  // Another listener owns the stop of this process: it closes the agents, which removes their files, or it exits,
  // which runs the 'exit' listener. Alone, this listener stands in for the default action of the signal.
  if (stopOwners(process, signal) > 0) return;
  removeLiveFiles();
  unwatchProcess();
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(1); // a signal this platform cannot send to itself (SIGHUP on Windows)
  }
}

function watchProcess() {
  if (handlers.size) return;
  // 'exit' covers a normal end, process.exit() and an uncaught exception.
  handlers.set('exit', removeLiveFiles);
  for (const signal of END_SIGNALS) {
    const handler = () => endedBy(signal);
    handler[TERMINATION_FALLBACK] = true;
    handlers.set(signal, handler);
  }
  for (const [name, handler] of handlers) process.on(name, handler);
}

function unwatchProcess() {
  for (const [name, handler] of handlers) process.off(name, handler);
  handlers.clear();
}

/** The start identity of this process where reading it starts no other process (/proc), else null. */
function ownProcessStart() {
  return process.platform === 'linux' ? processIdentity(process.pid) : null;
}

function ownProcessStartDiffers(recorded) {
  if (process.platform !== 'linux' || typeof recorded !== 'string' || !recorded) return false;
  const current = ownProcessStart();
  return current !== null && current !== recorded;
}

/** The fields that bind a discovery file to the process that writes it. */
export function discoveryOwner() {
  observeOwnProcessStart();
  return { pid: process.pid, processStart: ownProcessStart() };
}

// The temporary file is empty while it is restricted, so it cannot name the process that made it. Its owner record (the
// fields of discoveryOwner and the time) is kept beside its contents, in a named stream of the file: the folder lists
// one empty file, and the next agent start reads the record to tell a file that a killed process left (sweepStaleDiscovery).
// A volume without named streams keeps no record, and such a file stays.
const ownerStream = (temporary) => `${temporary}:owner`;

/** Creates the empty temporary file of a discovery file; a name that exists throws EEXIST. */
function createTemporary(temporary) {
  fs.writeFileSync(temporary, '', { flag: 'wx' });
  try {
    const record = { ...discoveryOwner(), startedAt: new Date().toISOString() };
    fs.writeFileSync(ownerStream(temporary), JSON.stringify(record));
  } catch {
    // No named streams on this volume.
  }
}

/** The temporary file holds the discovery from here on, which names its owner: the record goes before the file is named. */
function dropOwnerRecord(temporary) {
  try {
    fs.rmSync(ownerStream(temporary), { force: true });
  } catch {
    // A record that stays names the same owner as the discovery.
  }
}

const RELEASED_EARLY = (file) => `The discovery file ${file} was released before it was written.`;
const PERMISSIONS_UNCHANGED = (file) =>
  `Other users of this computer may be able to read ${file}: its permissions cannot be changed.`;

/**
 * Writes a discovery file that this process owns, in two steps, for a start that must not stop the process while
 * Windows restricts the file (a Windows PowerShell start: a second or more). The file is removed when the process
 * exits, when it is ended by SIGINT, SIGTERM or SIGHUP, and by `release`. A process ended without notice (SIGKILL,
 * TerminateProcess, a kill-on-close job, power loss) leaves the file behind; discoveryOwnerGone() recognises it.
 * This call owns the name before the file exists and, on Windows, where a new file gets its folder's permissions
 * whatever its mode, creates the empty temporary file and starts restricting it to the current user without waiting.
 * `write(discovery)` waits for that, writes the text into the restricted temporary file and gives it the discovery
 * name, so no file holds the token before its permissions are verified and a reader never sees a partial file. A
 * restriction that fails (a volume without permissions, such as exFAT) ends with the file written and the message
 * that others may read it; a name that exists throws EEXIST. `release()` removes the file and gives up its ownership;
 * before `write` has ended it gives the name up, removes the temporary file and makes `write` reject. `restrict`
 * replaces the restriction in tests.
 * @returns {{ write: (discovery: object) => Promise<void>, release: () => void }}
 */
export function prepareOwnedDiscovery(file, { restrict = restrictToCurrentUserAsync } = {}) {
  file = path.resolve(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  // A name this process already owns stays with its owner: this preparation can only fail with EEXIST.
  const owner = !live.has(file);
  // Owned before it exists, so an exit at any later moment still removes it.
  live.add(file);
  watchProcess();
  const disown = (name) => {
    if (name === file && !owner) return;
    live.delete(name);
    if (!live.size) unwatchProcess();
  };
  // Only the temporary file this preparation created: another one of that name belongs to its own writer.
  let created = false;
  const removeTemporary = () => {
    if (!created) return;
    fs.rmSync(temporary, { force: true });
    created = false;
    disown(temporary);
  };
  let state = 'prepared';
  // Windows: settles with null once only the current user can read the empty temporary file, else with the failure.
  let restricting = null;
  if (process.platform === 'win32') {
    try {
      createTemporary(temporary);
      created = true;
      // The empty file is removed too when the process ends while it is restricted.
      live.add(temporary);
      restricting = Promise.resolve(restrict(temporary)).then(
        () => null,
        (error) => error,
      );
    } catch (error) {
      restricting = Promise.resolve(error);
    }
  }
  const writeRestricted = async (text) => {
    try {
      const failure = await restricting;
      if (state !== 'writing') throw new Error(RELEASED_EARLY(file));
      if (failure) throw failure;
      // Into the restricted file only: a file that is gone is not made again, which would give it the folder's permissions.
      fs.writeFileSync(temporary, text, { flag: 'r+' });
      dropOwnerRecord(temporary);
      fs.linkSync(temporary, file);
      // Written from here on: a release now removes the discovery file.
      state = 'written';
      return true;
    } catch (error) {
      if (error.code === 'EEXIST' || state !== 'writing') throw error;
      // A volume without permissions, such as exFAT: the session still needs its agent API.
      console.error(PERMISSIONS_UNCHANGED(file));
      return false;
    } finally {
      removeTemporary();
    }
  };
  return {
    async write(discovery) {
      if (state !== 'prepared') throw new Error(`The discovery file ${file} was released or is already written.`);
      state = 'writing';
      try {
        observeOwnProcessStart();
        const text = JSON.stringify(discovery, null, 2);
        if (restricting && (await writeRestricted(text))) return;
        if (state !== 'writing') throw new Error(RELEASED_EARLY(file));
        fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
        state = 'written';
      } catch (error) {
        if (state === 'writing') {
          state = 'failed';
          disown(file);
        }
        throw error;
      }
    },
    release() {
      if (state === 'written') {
        if (!owner || !live.has(file)) return;
        // Still owned until the file is gone, so the exit listener retries a removal that failed here.
        fs.rmSync(file, { force: true });
        disown(file);
        return;
      }
      if (state === 'released' || state === 'failed') return;
      const waiting = state === 'writing';
      state = 'released';
      disown(file);
      // A write that waits for the restriction removes the temporary file itself when it ends.
      if (waiting) return;
      try {
        removeTemporary();
      } catch {
        // Still in use by the restriction: it stays owned until that has ended, and the exit listener removes it too.
        void restricting.then(() => {
          try {
            removeTemporary();
          } catch {
            // Left to the exit listener.
          }
        });
      }
    },
  };
}

/**
 * Whether the process that wrote a discovery file is gone, as far as that can be told without starting a process:
 * its PID names no process; or the PID is this process but the file is not one it owns and predates every observed
 * start bound; or (Linux)
 * the process under that PID has another start identity. A file whose owner is gone is stale: its token
 * authenticates nothing, because the agent API that knew it ended with the process. False means "not known to be
 * gone": on Windows and macOS a PID reused by another live process is not detected here, since reading a start
 * time there takes a process start.
 */
export function discoveryOwnerGone(discovery, file) {
  const { pid, processStart, startedAt } = discovery ?? {};
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) {
    const startedBefore = observeOwnProcessStart();
    if (file && live.has(path.resolve(file))) return false;
    if (ownProcessStartDiffers(processStart)) return true;
    const written = Date.parse(startedAt);
    return Number.isFinite(written) && written < startedBefore;
  }
  if (!isAlive(pid)) return true;
  if (process.platform !== 'linux' || typeof processStart !== 'string' || !processStart) return false;
  const current = processIdentity(pid);
  // An identity that cannot be read is not a different one.
  return current !== null && current !== processStart;
}

/** A discovery file read through one handle: size and contents come from the same file; null when over 64 KiB. */
function readDiscoveryFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.fstatSync(fd).size > 64 * 1024) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

const OWN_FILE_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Who made a temporary file that a start left behind: the discovery it already holds, else its owner record, else null
 * (an empty file without a record, and a file that holds anything else, name nobody). Only a file of the folder itself
 * is read: a link of that name, and a link put in its place while it is read, name nobody either.
 */
function temporaryOwner(temporary) {
  // Opened first and named afterwards: what is read is what was opened, whatever happens to the name in between. The
  // open follows no link where the system can refuse one (not on Windows) and waits for no writer of a pipe.
  const fd = fs.openSync(temporary, OWN_FILE_READ);
  let text;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    // The name must be that file itself: a link that was opened is no file here, and a file put there since is another.
    const entry = fs.lstatSync(temporary, { bigint: true });
    if (!entry.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size > 64n * 1024n)
      return null;
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  if (text) {
    const discovery = JSON.parse(text);
    return discovery?.schemaVersion === 1 && typeof discovery.token === 'string' ? discovery : null;
  }
  return process.platform === 'win32' ? readDiscoveryFile(ownerStream(temporary)) : null;
}

/** Removes the temporary files of a state folder's `agents` directory whose owner is known and gone. */
function sweepStaleTemporaries(directory, names) {
  for (const name of names.filter((entry) => entry.endsWith('.json.tmp')).slice(0, 256)) {
    const temporary = path.resolve(directory, name);
    if (live.has(temporary)) continue;
    try {
      const owner = temporaryOwner(temporary);
      const named = Number.isInteger(owner?.pid) && owner.pid > 0;
      if (named && discoveryOwnerGone(owner, temporary)) fs.rmSync(temporary, { force: true });
    } catch {
      // Unreadable, or held by the start that restricts it: left for a later start.
    }
  }
}

/**
 * Removes the discovery files of a state folder's `agents` directory whose owner is gone, and the temporary files that
 * a start of such an owner left there (a process ended while its file was restricted). Files this process owns, files
 * of live owners, files that name no owner and anything else are left alone.
 */
export function sweepStaleDiscovery(directory) {
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names.filter((entry) => entry.endsWith('.json')).slice(0, 256)) {
    const file = path.resolve(directory, name);
    if (live.has(file)) continue;
    try {
      const discovery = readDiscoveryFile(file);
      if (discovery?.schemaVersion === 1 && typeof discovery.token === 'string' && discoveryOwnerGone(discovery, file))
        fs.rmSync(file, { force: true });
    } catch {
      // Unreadable, or not a discovery file: `agent sessions` reports it.
    }
  }
  sweepStaleTemporaries(directory, names);
}
