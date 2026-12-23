// The process trees a command or runtime starts (companion services, Code App dev servers, preStart commands and bounded
// stages) end with their owner, also when it is killed. On Windows the launch wrapper ends its own tree. On POSIX a
// watchdog outside the owner does (groupWatchdog). The trees are also recorded in the state folder, so that a later stop
// or start ends what a watchdog could not.
//
// Every tree gets a random marker. On POSIX it is in the environment of the tree, whose first process leads its own
// process group; on Windows it is a start token on the command line of the wrapper that owns the tree. A PID or group
// number alone never justifies a signal: the first process must still have its recorded start time, a member of the group
// must carry the marker, or a member was already there when the group was identified.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  endRecordedWindowsProcess,
  isAlive,
  isForeignHost,
  lockHost,
  processIdentity,
  processIdentityAsync,
  START_TOKEN_OPTION,
} from './process-identity.mjs';
import { processTable } from './process-tree.mjs';

const MARKER_ENV = 'PAQVILO_PROCESS_MARKER';
const MARKER = /^[0-9a-f]{32}$/;
const GRACE_MS = 5000;
// A hang guard: a killed group ends at once unless the system cannot end one of its processes.
const KILL_HANG_GUARD_MS = 10_000;
const POLL_MS = 50;
// The trees of a killed owner are gone within three seconds. A service that reads the end of its standard input ends by
// itself first; the others get SIGTERM and, after the grace, SIGKILL.
const ORPHAN_SELF_END_MS = 500;
const ORPHAN_GRACE_MS = 1500;

const recordFolder = (stateDir) => path.join(stateDir, 'mirage', 'children');

const WATCHDOG = fileURLToPath(new URL('./child-groups-watchdog.mjs', import.meta.url));
/** The environment variable that hands the trees of an owner that is gone to the watchdog. */
export const LEFT_GROUPS_ENV = 'PAQVILO_LEFT_GROUPS';
// A shell waits, because it needs far less memory than Node. Each line it reads replaces the trees to end; an empty one
// means none. Its input ends with the owner, however that ends. The two paths it starts then are in its environment.
const WATCHDOG_NODE_ENV = 'PAQVILO_WATCHDOG_NODE';
const WATCHDOG_FILE_ENV = 'PAQVILO_WATCHDOG_FILE';
const WAIT_FOR_OWNER = `trap '' HUP INT TERM; while IFS= read -r line; do ${LEFT_GROUPS_ENV}=$line; done; \
[ -z "$${LEFT_GROUPS_ENV}" ] || { export ${LEFT_GROUPS_ENV}; exec "$${WATCHDOG_NODE_ENV}" "$${WATCHDOG_FILE_ENV}"; }`;

/**
 * Starts a watchdog that ends the trees it was told of last, `{ file, groups, starting }`, once this process is gone. It is
 * told by `announce` before a tree starts and by `watch` when a tree runs or has ended. It leads its own
 * session, so neither a closing terminal nor a signal to the group of this process ends it too. It holds no file, port or
 * folder of this process and does not keep it running; `release()` ends it. Where it cannot start, the records remain.
 */
function groupWatchdog() {
  const shell = spawn('/bin/sh', ['-c', WAIT_FOR_OWNER, 'paqvilo-watchdog'], {
    cwd: '/',
    detached: true,
    env: {
      ...(process.env.PATH !== undefined && { PATH: process.env.PATH }),
      [WATCHDOG_NODE_ENV]: process.execPath,
      [WATCHDOG_FILE_ENV]: WATCHDOG,
    },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  shell.on('error', () => {});
  shell.stdin?.on('error', () => {});
  shell.unref();
  shell.stdin?.unref();
  const tell = (trees) => shell.stdin?.write(JSON.stringify(trees) + '\n');
  return {
    announce: tell,
    watch: tell,
    release: () => shell.stdin?.end('\n'),
  };
}

/**
 * Keeps the trees one owner starts: `launch()`, called before a tree is started, gives it its marker (`env` and wrapper
 * `args`) and protects it from its first moment on. `add` follows the start, also a failed one, and `remove` forgets the
 * tree once it has ended. With a `stateDir` they are also recorded there,
 * in `folder`.
 */
export function childGroupRecorder(
  stateDir,
  { platform = process.platform, pid = process.pid, identityOf = processIdentity, watchdog = groupWatchdog } = {},
) {
  const file = stateDir
    ? path.join(recordFolder(stateDir), `${pid}-${crypto.randomBytes(4).toString('hex')}.json`)
    : null;
  // Windows reads a start time through PowerShell (about a second), and there a wrapper ends its own tree when its owner
  // is gone, so the records are only a second line of defence: the owner's PID alone is kept.
  const startOf = (id) => (platform === 'win32' ? null : identityOf(id));
  const groups = new Map();
  let owner;
  const write = () => {
    if (!file) return;
    if (!groups.size) return fs.rmSync(file, { force: true });
    owner ??= { host: lockHost(), pid, identity: startOf(pid) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, owner, groups: [...groups.values()] }, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };
  // A folder that cannot be written must not keep the services from starting or stopping: they only lose their recovery.
  const save = () => {
    try {
      write();
    } catch {
      /* unrecorded */
    }
  };
  // The markers of the trees between `launch` and `add`. The owner can be killed after a tree runs and before its process
  // number is known here, so the watchdog must hold the marker before the tree starts.
  const starting = new Set();
  let watching = null;
  const known = () => ({ file, groups: [...groups.values()], starting: [...starting] });
  const watch = () => {
    if (platform === 'win32') return;
    if (groups.size) watching.watch(known());
    else if (!starting.size) {
      watching?.release();
      watching = null;
    }
  };
  return {
    folder: file && path.dirname(file),
    launch() {
      const marker = crypto.randomBytes(16).toString('hex');
      if (platform === 'win32') return { marker, env: {}, args: [START_TOKEN_OPTION, marker] };
      starting.add(marker);
      watching ??= watchdog();
      watching.announce(known());
      return { marker, env: { [MARKER_ENV]: marker }, args: [] };
    },
    add(child, name, { marker }) {
      starting.delete(marker);
      if (!child.pid) return watch();
      const group = { name, pid: child.pid, identity: null, marker };
      groups.set(child, group);
      // Reading the start time takes a moment. Until then the marker alone identifies the tree.
      watch();
      group.identity = startOf(child.pid);
      save();
      watch();
    },
    remove(child) {
      if (!groups.delete(child)) return;
      save();
      watch();
    },
  };
}

const run = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => resolve(stdout ?? ''),
    );
  });

/** The running processes of a POSIX process group; one that has ended and waits for its parent is not running. */
export async function groupMembers(group) {
  try {
    process.kill(-group, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return [];
  }
  const table = await processTable();
  // The table always lists this process, so an empty one was not read, and the group must not pass as ended.
  if (!table.length) return [group];
  return table.filter(({ pgid, ended }) => pgid === group && !ended).map(({ pid }) => pid);
}

/**
 * Whether a process is over although it still answers signal 0 with its start time: it has ended and waits for its
 * parent to collect it, or the system is still closing it. A killed command loses its connections first, and by them its
 * runtime learns of the kill, so the runtime can ask here while the command is in that last state.
 */
const over = async (pid) =>
  process.platform !== 'win32' && (await processTable()).some((row) => row.pid === pid && (row.ended || row.ending));

/** Whether one of these processes has the marker in its environment. The environment is only searched, never reported. */
async function carriesMarker(pids, marker) {
  const entry = `${MARKER_ENV}=${marker}`;
  if (process.platform !== 'linux')
    return (await run('ps', ['-E', '-ww', '-o', 'command=', '-p', pids.join(',')])).includes(entry);
  return pids.some((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(entry);
    } catch {
      return false;
    }
  });
}

/**
 * The first processes of the running trees with this marker. A tree starts in a process group of its own. What it starts
 * inherits the marker and can lead a group too, but has a parent with the marker.
 */
async function treesOf(marker) {
  const marked = (await processTable({ environment: `${MARKER_ENV}=${marker}` })).filter((row) => row.marked);
  const pids = new Set(marked.map(({ pid }) => pid));
  return marked.filter(({ pid, pgid, ppid, ended }) => pid === pgid && !ended && !pids.has(ppid)).map(({ pid }) => pid);
}

const systemProcesses = {
  platform: process.platform,
  alive: isAlive,
  over,
  identityOf: processIdentityAsync,
  members: groupMembers,
  carriesMarker,
  treesOf,
  kill: (pid, signal) => process.kill(pid, signal),
  endWindowsTree: (pid, marker) => endRecordedWindowsProcess(pid, `token:${marker}`, { tree: true }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  host: lockHost(),
  isForeign: isForeignHost,
};

/**
 * What the recorded group number names now: 'gone' (nothing runs in it), 'ours', 'other' (the number was reused) or
 * 'unknown' (it cannot be told, so it is left alone). A system never gives a new process the number of a group that
 * still exists, so a first process with another start time proves that the recorded group has ended. macOS hides the
 * environment, and so the marker, of its own programs. `seen` therefore keeps the start times of the members of a group
 * that was identified: one of them that still runs identifies it after its first process has ended.
 */
async function groupState(group, processes, seen) {
  const members = await processes.members(group.pid);
  if (!members.length) return 'gone';
  const started = new Map(await Promise.all(members.map(async (pid) => [pid, await processes.identityOf(pid)])));
  const first = started.get(group.pid);
  if (first && group.identity && first !== group.identity) return 'other';
  const known = members.some((pid) => started.get(pid) && started.get(pid) === seen.get(pid));
  const ours = (first && group.identity) || known || (await processes.carriesMarker(members, group.marker));
  if (!ours) return 'unknown';
  for (const [pid, identity] of started) seen.set(pid, identity);
  return 'ours';
}

/** Waits at most `ms` for a group to end and tells whether it has. */
async function endsWithin(ms, group, processes) {
  for (const end = processes.now() + ms; processes.now() < end; await processes.sleep(POLL_MS))
    if (!(await processes.members(group.pid)).length) return true;
  return false;
}

/** Signals a group while it is still the recorded one, then waits for it to end; returns its last state. */
async function signalGroup(group, signal, ms, processes, seen) {
  const state = await groupState(group, processes, seen);
  if (state !== 'ours') return state;
  try {
    processes.kill(-group.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') return 'unknown';
  }
  return (await endsWithin(ms, group, processes)) ? 'gone' : 'ours';
}

/** Ends one recorded tree: 'ended', 'gone' (nothing of it was running) or 'kept' (it could not be identified or ended). */
async function endGroup(group, processes, { graceMs = GRACE_MS, seen = new Map() } = {}) {
  if (processes.platform === 'win32') {
    if (!processes.alive(group.pid)) return 'gone';
    const answer = await processes.endWindowsTree(group.pid, group.marker);
    if (answer === 'ended') return 'ended';
    return answer === 'gone' || answer === 'other' ? 'gone' : 'kept';
  }
  const before = await groupState(group, processes, seen);
  if (before !== 'ours') return before === 'unknown' ? 'kept' : 'gone';
  let state = await signalGroup(group, 'SIGTERM', graceMs, processes, seen);
  if (state === 'ours') state = await signalGroup(group, 'SIGKILL', KILL_HANG_GUARD_MS, processes, seen);
  return state === 'gone' || state === 'other' ? 'ended' : 'kept';
}

const validGroup = (group) =>
  Number.isInteger(group?.pid) && group.pid > 1 && typeof group.name === 'string' && MARKER.test(group.marker);

/**
 * The work of a watchdog whose owner is gone: ends the `groups` that still run, each only while it is identified as the
 * recorded one, and the trees with a marker in `starting`, and removes their record `file` unless one of them had to be
 * left alone. A tree that was being started when its owner was killed is found here: until it runs its own program it
 * holds a copy of the owner's end of the pipe on which the watchdog waits.
 */
export async function endOrphanedGroups({ file, groups, starting = [] }, overrides = {}) {
  const processes = { ...systemProcesses, ...overrides };
  const found = await Promise.all(
    starting.map(async (marker) =>
      (await processes.treesOf(marker)).map((pid) => ({ name: 'starting', pid, identity: null, marker })),
    ),
  );
  const outcomes = await Promise.all(
    [...groups, ...found.flat()].filter(validGroup).map(async (group) => {
      // Its first process can end by itself and leave others running.
      const seen = new Map();
      await groupState(group, processes, seen);
      await endsWithin(ORPHAN_SELF_END_MS, group, processes);
      return endGroup(group, processes, { graceMs: ORPHAN_GRACE_MS, seen });
    }),
  );
  if (file && !outcomes.includes('kept')) fs.rmSync(file, { force: true });
}

function readRecord(file) {
  try {
    const { owner, groups } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const valid = Number.isInteger(owner?.pid) && typeof owner.host === 'string' && groups.every(validGroup);
    return valid ? { file, owner, groups } : null;
  } catch {
    return null;
  }
}

function records(stateDir) {
  const folder = recordFolder(stateDir);
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d+-[0-9a-f]{8}\.json$/.test(name))
    .map((name) => readRecord(path.join(folder, name)))
    .filter(Boolean);
}

/** The number of process trees recorded in `stateDir` whose owner's PID is not in use. */
export const leftoverGroupCount = (stateDir) =>
  records(stateDir)
    .filter(({ owner }) => !isAlive(owner.pid))
    .reduce((count, { groups }) => count + groups.length, 0);

/** Whether the owner still runs. An identity that cannot be read is not evidence that it ended. */
async function ownerRuns(owner, processes) {
  if (!processes.alive(owner.pid) || (await processes.over(owner.pid))) return false;
  const identity = owner.identity ? await processes.identityOf(owner.pid) : null;
  // Null also when the owner ended between these questions.
  return identity === null ? processes.alive(owner.pid) : identity === owner.identity;
}

/**
 * Whose processes a record names: 'here', 'elsewhere' (another host: nothing is done), 'ended' (a container that no
 * longer exists, and its processes with it) or 'renamed'. macOS changes its machine name with the network, so a record
 * of another Mac may be this one's: its groups are ended when they are identified here, and it is kept otherwise.
 */
function recordPlace(owner, processes) {
  if (owner.host === processes.host) return 'here';
  if (!processes.isForeign(owner.host)) return 'ended';
  return owner.host.startsWith('darwin/') && processes.host.startsWith('darwin/') ? 'renamed' : 'elsewhere';
}

/**
 * Ends the process trees recorded in `stateDir` whose owner no longer runs. A tree that cannot be identified as the
 * recorded one is never signalled; its record stays for a later attempt. `kept` names those.
 * @returns {Promise<{ ended: { name: string, pid: number }[], kept: { name: string, pid: number }[] }>}
 */
export async function endLeftoverGroups(stateDir, overrides = {}) {
  const processes = { ...systemProcesses, ...overrides };
  const report = { ended: [], kept: [] };
  for (const { file, owner, groups } of records(stateDir)) {
    const place = recordPlace(owner, processes);
    if (place === 'elsewhere' || (place !== 'ended' && (await ownerRuns(owner, processes)))) continue;
    const outcomes = place === 'ended' ? [] : await Promise.all(groups.map((group) => endGroup(group, processes)));
    outcomes.forEach((outcome, index) => {
      const { name, pid } = groups[index];
      if (outcome === 'ended') report.ended.push({ name, pid });
      else if (outcome === 'kept' && place === 'here') report.kept.push({ name, pid });
    });
    const settled = outcomes.every((outcome) => outcome === 'ended' || (outcome === 'gone' && place === 'here'));
    if (settled) fs.rmSync(file, { force: true });
  }
  return report;
}
