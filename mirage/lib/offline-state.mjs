import { assertKnownOptions } from './known-options.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hashStateFile } from './state-stream.mjs';
import { requiredArgument } from './required-argument.mjs';
import { isForeignHost, lockHost } from '../../lense/process-identity.mjs';
import { canonicalPath, nearestRealPath, onOtherServer, samePath } from '../../lense/local-file.mjs';

/** The discovery file name of a runtime. */
export const SESSION_FILE = /^session-\d+\.json$/;

function discoveryDirectories(stateFile) {
  const directories = new Set([path.join(process.cwd(), '.paqvilo/simulator')]);
  // The project folder may lie above the real folder only: a drive or link can start at the state folder itself.
  for (const file of [path.resolve(stateFile), nearestRealPath(stateFile)]) {
    let ancestor = path.dirname(file);
    while (true) {
      directories.add(path.join(ancestor, '.paqvilo/simulator'));
      if (path.basename(ancestor) === '.paqvilo') directories.add(path.join(ancestor, 'simulator'));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return [...directories];
}
const running = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return cause.code === 'EPERM';
  }
};

/** The parsed discovery file, or null when it is gone or not complete yet. */
async function readDiscovery(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (cause) {
    if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return null;
    throw cause;
  }
}

/** The names of the session files in `directory`; none when it does not exist. */
async function sessionFiles(directory) {
  try {
    return (await fs.readdir(directory)).filter((name) => SESSION_FILE.test(name));
  } catch (cause) {
    if (cause.code === 'ENOENT') return [];
    throw cause;
  }
}

/** A state path as text for comparison. */
const spelled = (file) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

/**
 * Whether a runtime recorded `stateFile` as `recorded`. A recorded path on another server is compared as text only: that
 * server may be gone, and this tool, which works offline, would wait for it.
 */
const recordsState = (recorded, stateFile) =>
  onOtherServer(recorded)
    ? [spelled(stateFile), canonicalPath(stateFile)].includes(spelled(recorded))
    : samePath(recorded, stateFile);

/**
 * The discovery file in `candidate` of a runtime that may use `stateFile`, or null. A runtime stamped with another
 * host than `host` may be running there: its PID says nothing here, so it counts as using the state.
 */
async function candidateUsesState(candidate, stateFile, isRunning, host, isForeign) {
  for (const file of await sessionFiles(candidate)) {
    const session = await readDiscovery(path.join(candidate, file));
    if (!session) continue;
    const states = [session.stateFile, ...(session.portals ?? []).map((portal) => portal.stateFile)].filter(
      (value) => typeof value === 'string',
    );
    const elsewhere = typeof session.host === 'string' && session.host !== host;
    // The paths of a runtime that ended here are not looked up.
    if (!elsewhere && !isRunning(session.pid)) continue;
    if (!states.some((value) => recordsState(value, stateFile))) continue;
    // A container that ended took its processes with it; a process of its PID here is another one.
    if (elsewhere && !isForeign(session.host, host)) continue;
    return { file: path.join(candidate, file), host: elsewhere ? session.host : null };
  }
  return null;
}

/** The first runtime whose discovery file names `stateFile`, as candidateUsesState answers it, or null. */
async function discoveredUser(stateFile, { directory, isRunning, host = lockHost(), isForeign = isForeignHost }) {
  for (const candidate of directory ? [directory] : discoveryDirectories(stateFile)) {
    const user = await candidateUsesState(candidate, stateFile, isRunning, host, isForeign);
    if (user) return user;
  }
  return null;
}

/** Whether a runtime on another host may use `stateFile`. Nothing here can tell whether it still runs. */
export const usedOnOtherHost = async (stateFile, options) =>
  Boolean((await discoveredUser(stateFile, { ...options, isRunning: () => false }))?.host);

/**
 * Offline writes never replace an active runtime's independently held state. `operation` names the attempted
 * operation in the refusal (for example "scaffolding data").
 */
export async function assertOfflineState(
  stateFile,
  { directory, isRunning = running, operation = 'importing reference records', host, isForeign, ...unknown } = {},
) {
  assertKnownOptions('assertOfflineState(stateFile, options)', unknown, [
    'directory',
    'isRunning',
    'operation',
    'host',
    'isForeign',
  ]);
  // Only a call without arguments names the function; a command without --state passes undefined.
  if (arguments.length === 0) requiredArgument('assertOfflineState(stateFile)', 'a state file path');
  if (typeof stateFile !== 'string' || !stateFile) throw new Error('An existing state file is required.');
  const user = await discoveredUser(stateFile, { directory, isRunning, host, isForeign });
  if (user)
    throw new Error(
      `Stop the Mirage using this state (${path.resolve(stateFile)}) before ${operation}.` +
        (user.host
          ? ` It was started on ${user.host}; if it no longer runs there (the host was renamed or removed), delete ${user.file}.`
          : ''),
    );
}

export async function stateFileFingerprint(
  stateFile = requiredArgument('stateFileFingerprint(stateFile)', 'a state file path'),
) {
  return hashStateFile(stateFile);
}
