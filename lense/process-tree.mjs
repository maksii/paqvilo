// The running processes a command started, and their end. A browser that Playwright starts on POSIX leads its own process
// group, so the group of the command does not hold the whole tree: it is followed through parents, groups and a marker
// in the environment, which children inherit.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { endRecordedWindowsProcess } from './process-identity.mjs';

const POLL_MS = 100;
// A hang guard: a killed process ends at once unless the system cannot end it.
const KILL_HANG_GUARD_MS = 10_000;
// The kernel's flag, in /proc/<pid>/stat, of a process that is shutting down.
const PF_EXITING = 0x4;

function posixProcesses(environment) {
  const columns = 'pid=,ppid=,pgid=,stat=,lstart=' + (environment ? ',command=' : '');
  return new Promise((resolve) => {
    execFile(
      'ps', // NOSONAR: fixed tool name resolved through PATH by developer tooling
      [...(environment ? ['-E'] : []), '-A', '-ww', '-o', columns],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (_error, stdout) => resolve((stdout ?? '').split('\n').filter((line) => line.trim())),
    );
  }).then((lines) =>
    lines.map((line) => {
      const [pid, ppid, pgid, stat, ...rest] = line.trim().split(/\s+/);
      return {
        pid: Number(pid),
        ppid: Number(ppid),
        pgid: Number(pgid),
        ended: /^[ZX]/.test(stat),
        ending: stat.includes('E'),
        // lstart has five words: weekday, month, day, time and year.
        started: rest.slice(0, 5).join(' '),
        marked: Boolean(environment) && line.includes(environment),
      };
    }),
  );
}

function linuxProcess(pid, environment) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return {
      pid,
      ppid: Number(fields[1]),
      pgid: Number(fields[2]),
      ended: fields[0] === 'Z' || fields[0] === 'X',
      ending: (Number(fields[6]) & PF_EXITING) !== 0,
      started: fields[19],
      marked: Boolean(environment) && linuxEnvironment(pid).includes(environment),
    };
  } catch {
    return null; // ended meanwhile
  }
}

function linuxEnvironment(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  } catch {
    return []; // another user's process
  }
}

/**
 * The processes of a POSIX system: { pid, ppid, pgid, started, ended, ending, marked }. `ended` ones wait for their
 * parent. An `ending` one runs no more code: the system is closing what it held, its connections before its number.
 * `marked` tells whether the process has the entry `environment` ("NAME=value") in its environment, which is only
 * searched, never reported; macOS hides the environment of some programs.
 */
export async function processTable({ environment = null } = {}) {
  if (process.platform !== 'linux') return posixProcesses(environment);
  return fs
    .readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map((name) => linuxProcess(Number(name), environment))
    .filter(Boolean);
}

/**
 * The running processes of a tree, from one reading of the process table. `known` maps the PID of each process seen
 * before to its start time, so a reused PID is not taken for it; `root` is the command that leads the first group, and
 * null once the tree has been read, because its PID could name another process later.
 */
function treeProcesses(table, { root = null, known = new Map() } = {}) {
  const members = new Map();
  const groups = new Set();
  const belongs = (row) =>
    row.marked ||
    known.get(row.pid) === row.started ||
    (root !== null && (row.pid === root || row.pgid === root)) ||
    members.has(row.ppid) ||
    groups.has(row.pgid);
  let before;
  do {
    before = members.size;
    for (const row of table) {
      if (row.pid <= 1 || row.pid === process.pid || members.has(row.pid) || !belongs(row)) continue;
      members.set(row.pid, row);
      groups.add(row.pgid);
    }
  } while (members.size > before);
  return [...members.values()].filter((row) => !row.ended);
}

function signalProcess(kill, pid, signal) {
  try {
    kill(pid, signal);
  } catch {
    /* Ended meanwhile; a process that refuses the signal is reported by the hang guard. */
  }
}

const systemProcesses = {
  platform: process.platform,
  table: processTable,
  kill: (pid, signal) => process.kill(pid, signal),
  endWindowsTree: (pid) => endRecordedWindowsProcess(pid, null, { tree: true }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => performance.now(),
};

async function endWindowsTree(root, processes) {
  const answer = await processes.endWindowsTree(root);
  if (answer !== 'ended' && answer !== 'gone')
    throw new Error(`The process tree of ${root} could not be ended (${answer}).`);
}

/** A PID that leads a tree: an integer above 1. Zero and a negative number address a process group, and 1 is the first
 * process of the system, whose group number addresses every process the user may signal. */
const treeRoot = (pid) => Number.isSafeInteger(pid) && pid > 1;

/** The process table, or an error when it could not be read: an unread table must not pass as an ended tree. */
async function readTable(root, first, environment, processes) {
  const table = await processes.table({ environment });
  // The table always lists this process, so an empty one was not read.
  if (table.length) return table;
  if (first) signalProcess(processes.kill, -root, 'SIGKILL');
  throw new Error(`The processes of ${root} could not be listed; only its own process group was ended.`);
}

/** Sends `signal` once to each process and remembers it, so its children are still found after it has ended. */
function signalEach(living, signal, { known, signalled, kill }) {
  for (const { pid, started } of living) {
    known.set(pid, started);
    if (signalled.get(pid) === signal + started) continue;
    signalled.set(pid, signal + started);
    signalProcess(kill, pid, signal);
  }
}

/**
 * Ends the command `root`, the leader of its own process group, with every process it started; resolves once none of
 * them runs. POSIX sends SIGTERM and, after `graceMs`, SIGKILL. Windows ends the tree at once (`taskkill /t /f`).
 * `environment` is the "NAME=value" entry the tree was started with. A `root` that is no PID of a command (treeRoot) is
 * refused before the process table is read or anything is signalled.
 */
export async function endProcessTree(root, { environment, graceMs }, overrides = {}) {
  if (!treeRoot(root)) throw new TypeError(`Refusing to end the process tree of pid ${String(root)}.`);
  const processes = { ...systemProcesses, ...overrides };
  if (processes.platform === 'win32') return endWindowsTree(root, processes);
  const sent = { known: new Map(), signalled: new Map(), kill: processes.kill };
  const force = processes.now() + graceMs;
  for (let first = true; ; first = false) {
    const table = await readTable(root, first, environment, processes);
    const living = treeProcesses(table, { root: first ? root : null, known: sent.known });
    if (!living.length) return;
    const now = processes.now();
    if (now >= force + KILL_HANG_GUARD_MS)
      throw new Error(`Processes ${living.map(({ pid }) => pid).join(', ')} could not be ended.`);
    signalEach(living, now >= force ? 'SIGKILL' : 'SIGTERM', sent);
    await processes.sleep(POLL_MS);
  }
}
