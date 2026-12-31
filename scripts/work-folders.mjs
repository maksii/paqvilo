// The work folders of a validation tool, inside that tool's own ignored state folder. A tool removes its folder when it
// ends; a killed process cannot, so the next start of the same tool removes the folders whose process has ended.
//
// A folder is named `<prefix><pid>-xxxxxx` and holds `owner.json`: the PID and start identity of its process (the PID
// alone may name another process later), `ended` once its run is over and the folder stays for inspection, or `kept`
// when the user asked to keep it. Earlier versions made `<prefix>xxxxxx` folders without a record.
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, listProcesses, processIdentity } from '../lense/process-identity.mjs';
import { leaseMemberAlive } from './ci-workspace-lease.mjs';

const RECORD = 'owner.json';
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
/** The names a tool creates for a prefix, with the PID a name carries. */
const namesOf = (prefix) => new RegExp(String.raw`^${literal(prefix)}(?:(\d+)-)?[A-Za-z0-9]{6}$`);

/** Removes a link itself, never what it points to. A directory link or junction is unlinked like a file link. */
export function removeLink(link) {
  try {
    fs.unlinkSync(link);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    fs.rmdirSync(link);
  }
}

/** The entries of a folder, none for a folder that is gone. */
function entriesOf(folder) {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Removes a folder and everything in it without following a link: the links below it go first, as links. */
export function removeTree(directory) {
  const pending = [directory];
  while (pending.length) {
    const folder = pending.pop();
    for (const entry of entriesOf(folder)) {
      if (entry.isSymbolicLink()) removeLink(path.join(folder, entry.name));
      else if (entry.isDirectory()) pending.push(path.join(folder, entry.name));
    }
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const writeRecord = (folder, record) => fs.writeFileSync(path.join(folder, RECORD), JSON.stringify(record));

/** The record of a folder, or null: none, unreadable, or not a file of the folder itself. */
function readRecord(folder) {
  try {
    const record = JSON.parse(ownFileText(path.join(folder, RECORD)));
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}

const OWN_FILE_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
/**
 * The text of a file of the folder itself, null for a name that is anything else. The file is opened first and named
 * afterwards, so what is read is what was opened, whatever is put under the name in between: the open follows no link
 * where the system can refuse one (not on Windows) and waits for no writer of a pipe, and a link that was opened is
 * no file under its name, so nothing is read through it.
 */
function ownFileText(file) {
  const fd = fs.openSync(file, OWN_FILE_READ);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const entry = fs.lstatSync(file, { bigint: true });
    if (!entry.isFile() || entry.ino !== opened.ino || entry.dev !== opened.dev) return null;
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Creates `<prefix><pid>-xxxxxx` in `parent`, recorded as owned by this process. */
export function createWorkFolder(parent, prefix, { identityOf = processIdentity } = {}) {
  fs.mkdirSync(parent, { recursive: true });
  const folder = fs.mkdtempSync(path.join(parent, `${prefix}${process.pid}-`));
  writeRecord(folder, { pid: process.pid, identity: identityOf(process.pid) });
  return folder;
}

/**
 * The run of a folder is over and the folder stays for inspection: the next start of its tool removes it. A folder
 * that cannot be marked is removed once this process has ended.
 */
export function endWorkFolder(folder) {
  try {
    writeRecord(folder, { ended: true });
  } catch {
    /* The record of this process stays. */
  }
}

/**
 * Ends the use of a work folder: removed, or with `keep` left for diagnosis until the user deletes it. A removal that
 * fails is reported and left to the next start of the tool; it never replaces the outcome of the run.
 */
export function releaseWorkFolder(folder, { keep = false, remove = removeTree, report = console.error, label } = {}) {
  if (keep) {
    writeRecord(folder, { kept: true });
    report(`Kept ${label} work directory: ${folder}`);
    return;
  }
  try {
    remove(folder);
  } catch (error) {
    report(`Could not remove ${label} work directory ${folder}: ${error.message}`);
  }
}

/**
 * `release` runs once: when the returned function is called, or before that when the process exits, also on SIGINT,
 * SIGTERM and SIGHUP, which then end the process with the code of that signal. `release` is synchronous: an exiting
 * process waits for nothing else.
 */
export function releaseOnExit(release, { events = process } = {}) {
  let released = false;
  const once = () => {
    if (released) return;
    released = true;
    release();
  };
  const listeners = Object.entries(SIGNAL_EXIT_CODES).map(([signal, code]) => [
    signal,
    () => {
      once();
      events.exit(code);
    },
  ]);
  events.on('exit', once);
  for (const [signal, listener] of listeners) events.on(signal, listener);
  return () => {
    events.off('exit', once);
    for (const [signal, listener] of listeners) events.off(signal, listener);
    once();
  };
}

/**
 * Why a folder is certainly left over, or null while a run may own it. A record decides alone. Without one, the PID in
 * the name decides when its process has ended; any other folder is left over only when the process listing shows no
 * other process that runs one of the tool's `scripts` or names the folder, and stays when the listing fails.
 */
async function leftoverReason(folder, name, pid, { scripts, alive, running, listed }) {
  const record = readRecord(folder);
  if (record?.kept === true) return null;
  if (record?.ended === true) return 'its run has ended';
  if (Number.isSafeInteger(record?.pid)) return alive(record) ? null : `its process ${record.pid} has ended`;
  if (pid && !running(Number(pid))) return `its process ${pid} has ended`;
  const processes = await listed();
  if (!processes) return null;
  const used = processes.some(
    (entry) =>
      entry.pid !== process.pid && (entry.text.includes(name) || scripts.some((script) => entry.text.includes(script))),
  );
  return used ? null : 'it has no owner record and no process runs its tool';
}

/**
 * The entries of `parent` that earlier runs of one tool left behind: only names the tool creates for `prefix`. A link
 * with such a name is left over as a link. A folder counts only when its real path is that name inside the real
 * `parent`. Returns `{ parent, leftovers: [{ name, link, reason }], kept: [name] }` with the real path of `parent`; it
 * reads nothing else and removes nothing.
 */
export async function leftoverWorkFolders(
  parent,
  { prefix, scripts },
  { alive = leaseMemberAlive, running = isAlive, processes = listProcesses } = {},
) {
  const found = { parent, leftovers: [], kept: [] };
  let physical, entries;
  try {
    physical = fs.realpathSync(parent);
    entries = fs.readdirSync(physical, { withFileTypes: true });
  } catch {
    return found;
  }
  found.parent = physical;
  const names = namesOf(prefix);
  let listing;
  const listed = () => (listing ??= Promise.resolve(processes()).catch(() => null));
  for (const entry of entries) {
    const match = names.exec(entry.name);
    if (!match) continue;
    if (entry.isSymbolicLink()) {
      found.leftovers.push({ name: entry.name, link: true, reason: 'the tool creates no link' });
      continue;
    }
    const folder = path.join(physical, entry.name);
    let reason = null;
    try {
      if (entry.isDirectory() && fs.realpathSync(folder) === folder)
        reason = await leftoverReason(folder, entry.name, match[1], { scripts, alive, running, listed });
    } catch {
      /* An entry that cannot be read is left alone. */
    }
    if (reason) found.leftovers.push({ name: entry.name, link: false, reason });
    else found.kept.push(entry.name);
  }
  return found;
}

/**
 * Removes what earlier runs of one tool left in `parent` (leftoverWorkFolders): a link as a link, a folder with
 * everything in it. Returns the names it `removed` and those it `kept`, which includes a folder that could not be
 * removed; the next start tries those again. It never rejects.
 */
export async function sweepWorkFolders(parent, tool, { remove = removeTree, report = console.error, ...judge } = {}) {
  const { parent: physical, leftovers, kept } = await leftoverWorkFolders(parent, tool, judge);
  const removed = [];
  for (const { name, link } of leftovers) {
    const target = path.join(physical, name);
    try {
      if (link) removeLink(target);
      else remove(target);
      removed.push(name);
    } catch (error) {
      kept.push(name);
      report(`Could not remove the leftover ${target}: ${error.message}`);
    }
  }
  if (removed.length)
    report(`Removed ${removed.length} leftover ${tool.prefix}* folder(s) of earlier runs in ${physical}.`);
  return { removed, kept };
}
