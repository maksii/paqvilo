// Records of the process trees a command or runtime starts (companion services and Code App dev servers), so that a
// later stop or start can end the ones a killed owner left behind.
//
// Every tree gets a random marker. On POSIX it is in the environment of the tree, whose first process leads its own
// process group; on Windows it is a start token on the command line of the wrapper that owns the tree. A PID or group
// number alone never justifies a signal: the first process must still have its recorded start time, or a member of the
// group must carry the marker.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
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

const recordFolder = (stateDir) => path.join(stateDir, 'mirage', 'children');

/**
 * Records the trees one owner starts in `stateDir`. `launch()` gives a new tree its marker (`env` and wrapper `args`),
 * `add` records it once its first process runs and `remove` forgets it once it has ended. The records lie in `folder`.
 */
export function childGroupRecorder(
  stateDir,
  { platform = process.platform, pid = process.pid, identityOf = processIdentity } = {},
) {
  const file = path.join(recordFolder(stateDir), `${pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  // Windows reads a start time through PowerShell (about a second), and there a wrapper ends its own tree when its owner
  // is gone, so the records are only a second line of defence: the owner's PID alone is kept.
  const startOf = (id) => (platform === 'win32' ? null : identityOf(id));
  const groups = new Map();
  let owner;
  const write = () => {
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
  return {
    folder: path.dirname(file),
    launch() {
      const marker = crypto.randomBytes(16).toString('hex');
      return platform === 'win32'
        ? { marker, env: {}, args: [START_TOKEN_OPTION, marker] }
        : { marker, env: { [MARKER_ENV]: marker }, args: [] };
    },
    add(child, name, { marker }) {
      groups.set(child, { name, pid: child.pid, identity: startOf(child.pid), marker });
      save();
    },
    remove(child) {
      if (groups.delete(child)) save();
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

const systemProcesses = {
  platform: process.platform,
  alive: isAlive,
  over,
  identityOf: processIdentityAsync,
  members: groupMembers,
  carriesMarker,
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
 * still exists, so a first process with another start time proves that the recorded group has ended.
 */
async function groupState(group, processes) {
  const members = await processes.members(group.pid);
  if (!members.length) return 'gone';
  if (members.includes(group.pid)) {
    const identity = await processes.identityOf(group.pid);
    if (identity !== null && group.identity) return identity === group.identity ? 'ours' : 'other';
  }
  return (await processes.carriesMarker(members, group.marker)) ? 'ours' : 'unknown';
}

/** Signals a group while it is still the recorded one, then waits for it to end; returns its last state. */
async function signalGroup(group, signal, ms, processes) {
  const state = await groupState(group, processes);
  if (state !== 'ours') return state;
  try {
    processes.kill(-group.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') return 'unknown';
  }
  for (const end = processes.now() + ms; processes.now() < end; await processes.sleep(POLL_MS))
    if (!(await processes.members(group.pid)).length) return 'gone';
  return 'ours';
}

/** Ends one recorded tree: 'ended', 'gone' (nothing of it was running) or 'kept' (it could not be identified or ended). */
async function endGroup(group, processes) {
  if (processes.platform === 'win32') {
    if (!processes.alive(group.pid)) return 'gone';
    const answer = await processes.endWindowsTree(group.pid, group.marker);
    if (answer === 'ended') return 'ended';
    return answer === 'gone' || answer === 'other' ? 'gone' : 'kept';
  }
  const before = await groupState(group, processes);
  if (before !== 'ours') return before === 'unknown' ? 'kept' : 'gone';
  let state = await signalGroup(group, 'SIGTERM', GRACE_MS, processes);
  if (state === 'ours') state = await signalGroup(group, 'SIGKILL', KILL_HANG_GUARD_MS, processes);
  return state === 'gone' || state === 'other' ? 'ended' : 'kept';
}

const validGroup = (group) =>
  Number.isInteger(group?.pid) && group.pid > 1 && typeof group.name === 'string' && MARKER.test(group.marker);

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
