// Stop only the requested, verified Mirage processes and clean up their records and startup logs.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { endLeftoverGroups } from './child-groups.mjs';
import { stateReport } from './cli-contract.mjs';
import { pruneCommandPayloads } from './command-payload.mjs';
import { samePath } from './local-file.mjs';
import {
  DEFAULT_PATHS,
  ownedSessions,
  ownershipFolder,
  processStartTimeMs,
  updateOwnedSessions,
} from './mirage-ownership.mjs';
import {
  discoveryRecords,
  foreignDiscoveries,
  foreignJudge,
  leftByEarlierRuntime,
  loopbackUrl,
  recordedIdentity,
  recordKey,
  saysClosing,
} from './mirage-status.mjs';
import { endRecordedWindowsProcess, isAlive, lockHost } from './process-identity.mjs';
import { announceStoppingRuntimes } from './stop-progress.mjs';

// A kept record can share the selected PID with a different owner. It is still reported, but not a failed stop.
export const OUTSIDE_SELECTION = Symbol('outside selection');
const STOP_DEADLINE = 5000;
// How long the wait for a process to exit pauses between two looks: most runtimes exit moments after they answered, and
// one that takes longer is looked at ten times a second. The limits of the wait are times, not counts of looks.
const EXIT_POLLS_MS = [10, 20, 40, 80, 100];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A PID that a stop may signal: an integer above 1. A record can name the first process of the system (a runtime that
 * is the first process of its container): it is asked to shut down like any other, and never signalled. */
const signalablePid = (pid) => Number.isSafeInteger(pid) && pid > 1;
const anySignal = (...signals) => {
  const list = signals.filter(Boolean);
  return list.length ? AbortSignal.any(list) : undefined;
};

/**
 * Asks the runtime at `url` to shut down: true when it accepts, or answers that it is already shutting down. There is no
 * elapsed limit: a runtime that answers late under load still stops gracefully instead of being signalled, and the
 * caller's `signal` ends the wait.
 */
async function requestShutdown(url, signal, stillOwned) {
  if (!loopbackUrl(url)) return false;
  try {
    let prefix = '/_sim/api';
    let response = await fetch(new URL(`${prefix}/state?summary=1`, url), { signal });
    if (response.status === 404) {
      prefix = '/__sim/api';
      response = await fetch(new URL(`${prefix}/state?summary=1`, url), { signal });
    }
    if (!response.ok) return await saysClosing(response);
    const state = await response.json();
    if (typeof state.csrf !== 'string' || !state.csrf) return false;
    // The state request can outlive its runtime. Never send a shutdown to a new owner of the same port.
    if (!(await stillOwned())) return false;
    const stopped = await fetch(new URL(`${prefix}/shutdown`, url), {
      method: 'POST',
      headers: { 'x-sim-csrf': state.csrf },
      signal,
    });
    return stopped.status === 202 || (await saysClosing(stopped));
  } catch {
    return false;
  }
}

/** After Ctrl+C, how long a runtime that was asked to stop may still answer before it is signalled. */
const ANSWER_AFTER_INTERRUPT_MS = 1000;

/** The signal of the shutdown requests of one stop: the caller's, or `graceMs` after its interrupt; `release()` ends it. */
function requestSignal(signal, interrupt, graceMs) {
  if (!interrupt) return { signal, release() {} };
  const late = new AbortController();
  let timer;
  const interrupted = () => (timer = setTimeout(() => late.abort(interrupt.reason), graceMs));
  if (interrupt.aborted) interrupted();
  else interrupt.addEventListener('abort', interrupted, { once: true });
  return {
    signal: anySignal(signal, late.signal),
    release() {
      clearTimeout(timer);
      interrupt.removeEventListener('abort', interrupted);
    },
  };
}

/**
 * Stops toolkit-owned Mirage processes selected by portal source folder or PID. An entry is only
 * acted on while its PID still has the recorded start identity; entries of exited processes (or of a
 * reused PID) are pruned, and discovery files of exited processes are removed. An acknowledged shutdown is
 * waited for until the runtime exits; `interrupt` (Ctrl+C) or `signal` ends the wait; after an interrupt a runtime
 * still running gets the grace before it is ended. A runtime that another stop has already told to shut down is waited
 * for in the same way. Every runtime is asked and waited for on its own, so one that does not answer holds up no other.
 * A wait that takes longer is reported on stderr with what the runtime still does (`notice`: stop-progress.mjs).
 * After `timeout` milliseconds nothing is waited for or signalled any more: a runtime that still runs keeps its records
 * and is reported as `remaining` with `timedOut`.
 */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export async function stopOwnedSessions({
  paths = DEFAULT_PATHS,
  sourceDir = null,
  sourceDirs = null,
  pids = null,
  recordKeys = null,
  deadline = STOP_DEADLINE,
  identityOf = recordedIdentity,
  alive = isAlive,
  kill = process.kill,
  signal,
  interrupt,
  timeout = null,
  hostName = lockHost(),
  notice = {},
  startTimeOf = alive === isAlive ? processStartTimeMs : async () => null,
  platform = process.platform,
} = {}) {
  const folders = sourceDirs ?? (sourceDir ? [sourceDir] : []);
  const owned = await ownedSessions(paths);
  const records = await discoveryRecords(paths);
  const isForeign = await foreignJudge(owned, { hostName, alive, identityOf, signal });
  const elsewhere = await foreignDiscoveries(paths, hostName, isForeign, alive);
  const stale = [],
    targets = [],
    unverified = [];
  const current = (entry, until = signal) => identityOf(entry.pid, { signal: until, recorded: entry.processIdentity });
  await classifyOwnedTargets(owned, {
    alive,
    current,
    folders,
    pids,
    recordKeys,
    stale,
    targets,
    unverified,
    isForeign,
    ownershipFile: paths.ownershipFile,
  });
  // A discovery file another host's runtime wrote under the same PID number is never removed or asked to shut down.
  const foreignFile = async (file) => {
    try {
      return elsewhere(JSON.parse(await fs.readFile(file, 'utf8')), file);
    } catch {
      return false;
    }
  };
  // A runtime that did not acknowledge its shutdown, or did not exit after it, is ended: only while its PID still has
  // the recorded identity. Windows ends a process at once on either signal and reads it as exited before its listening
  // port is released, so there one helper checks the identity, ends the process and waits for the observed exit
  // (endRecordedWindowsProcess); a graceful runtime closes its listeners itself before it exits.
  const limit = new AbortController();
  const waitingSignal = anySignal(signal, limit.signal);
  const ended = new Set(),
    foreign = new Set();
  const stillOwned = async (entry, until) => {
    if (foreign.has(entry)) return false;
    const identity = await current(entry, until);
    if (identity != null && identity !== entry.processIdentity) foreign.add(entry);
    return identity === entry.processIdentity;
  };
  const force = async (entry, name) => {
    // Before its identity is asked about: no identity makes zero, 1 or a negative number the PID of a runtime to end.
    if (waitingSignal.aborted || !signalablePid(entry.pid)) return;
    if (process.platform === 'win32' && identityOf === recordedIdentity) {
      // Another program holds the PID: asking again would start the helper for the same answer.
      if (foreign.has(entry)) return;
      const answer = await endRecordedWindowsProcess(entry.pid, entry.processIdentity, { signal: waitingSignal });
      if (answer === 'ended' || answer === 'gone') ended.add(entry);
      if (answer === 'other') foreign.add(entry);
      return;
    }
    // The timeout can expire while the system checks which process holds the PID.
    if (!(await stillOwned(entry, waitingSignal)) || waitingSignal.aborted) return;
    try {
      kill(entry.pid, name);
      if (name === 'SIGKILL') ended.add(entry);
    } catch {
      /* already stopped */
    }
  };
  // The mark of a runtime that is shutting down, read now: it is written when its shutdown begins.
  const markedStopping = async (entry) =>
    (await discoveryRecords(paths)).some(
      ({ record, file }) => record.pid === entry.pid && record.stopping === true && !elsewhere(record, file),
    );
  const asking = requestSignal(signal, interrupt, Math.min(deadline, ANSWER_AFTER_INTERRUPT_MS));
  const limitTimer = timeout === null ? null : setTimeout(() => limit.abort(new Error('stop timed out')), timeout);
  const requests = anySignal(asking.signal, limit.signal);
  const unanswered = new Set(targets);
  const ask = async (entry) => {
    const record = records.find((item) => item.record.pid === entry.pid && !elsewhere(item.record, item.file))?.record;
    // The recorded URL is ours; a discovery URL is only used while ours is not known yet (starting).
    const urls = [
      ...new Set(
        entry.url ? [entry.url] : [record?.url, ...(record?.portals ?? []).map((portal) => portal.url)].filter(Boolean),
      ),
    ];
    let answered = null;
    for (const url of urls)
      if (!answered && (await requestShutdown(url, requests, () => stillOwned(entry, requests)))) answered = url;
    const graceful = Boolean(answered) || (await markedStopping(entry));
    unanswered.delete(entry);
    // A runtime that answered its shutdown at its published URL was serving, as status reports it, even when its
    // ownership record still holds the start-up placeholder (ready: false, no URL).
    return { entry, graceful, url: entry.url ?? answered, ready: entry.ready !== false || Boolean(answered) };
  };
  // Ctrl+C ends the wait for an acknowledged shutdown; whatever still runs then gets `deadline` to exit before SIGKILL.
  let interruptedAt = 0;
  const noteInterrupt = () => (interruptedAt = Date.now());
  interrupt?.addEventListener('abort', noteInterrupt, { once: true });
  // A runtime that acknowledged its shutdown is waited for until it exits; one that did not gets `deadline` to exit
  // by itself. After that the runtime is ended, never reported on elapsed time alone.
  const untilExit = async (entry, keepWaiting) => {
    // A process can exit and its PID be reassigned between polls. Only a verified change ends the wait;
    // a missing identity can be temporary. Avoid repeated identity reads during a normal quick shutdown.
    let checkAt = Date.now() + 1000;
    let looks = 0;
    while (!foreign.has(entry) && !waitingSignal.aborted && alive(entry.pid) && keepWaiting()) {
      if (Date.now() >= checkAt) {
        await stillOwned(entry, waitingSignal);
        checkAt = Date.now() + 1000;
      } else await sleep(EXIT_POLLS_MS[Math.min(looks++, EXIT_POLLS_MS.length - 1)]);
    }
  };
  const stopOne = async (entry) => {
    const result = await ask(entry);
    // A request that the limit abandoned says nothing about the runtime, so it is no reason to end it.
    if (!result.graceful) await force(entry, 'SIGTERM');
    const since = Date.now();
    await untilExit(
      entry,
      () => (result.graceful && !interrupt?.aborted) || Date.now() < Math.max(since, interruptedAt) + deadline,
    );
    // POSIX signals can be handled; force only the process that still has the recorded identity.
    if (alive(entry.pid)) await force(entry, 'SIGKILL');
    // A process that was ended exits: the wait for it ends with the caller's signal or limit only. One that could not
    // be ended (its identity unread, or the system refused) is not waited for and is reported as remaining.
    if (ended.has(entry)) await untilExit(entry, () => true);
    return result;
  };
  const running = () =>
    targets
      .filter((entry) => alive(entry.pid))
      .map((entry) => ({ pid: entry.pid, log: entry.log, unanswered: unanswered.has(entry) }));
  let results;
  try {
    // Every stop settles first: a failure of one must not leave the others running unattended.
    const settled = await announceStoppingRuntimes(Promise.allSettled(targets.map(stopOne)), running, {
      hint: interrupt && 'Press Ctrl+C to end it without waiting.',
      ...notice,
    });
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    results = settled.map((result) => result.value);
  } finally {
    clearTimeout(limitTimer);
    asking.release();
    interrupt?.removeEventListener('abort', noteInterrupt);
  }
  const remaining = [];
  for (const entry of targets) {
    // A Windows pipe can still indicate a running runtime after the PID check refused a signal.
    // Recheck the record before reporting a stop, even when we ruled out signalling this PID.
    if (!alive(entry.pid)) continue;
    const now = await current(entry, waitingSignal);
    // Null also when it ended between these questions.
    if (now == null ? alive(entry.pid) : now === entry.processIdentity) remaining.push(entry);
  }
  const services = await endLeftoverGroups(ownershipFolder(paths));
  const removedDiscoveries = [];
  for (const { record, file } of await discoveryRecords(paths)) {
    if (elsewhere(record, file) || alive(record.pid)) continue;
    await fs.rm(file, { force: true });
    removedDiscoveries.push(file);
  }
  const forget = [...targets.filter((item) => !remaining.includes(item)), ...stale.map((item) => item.entry)];
  for (const entry of forget) {
    if (!entry.discovery || removedDiscoveries.includes(entry.discovery)) continue;
    // A live process with that PID can be a later runtime, whose file this is.
    const left = { startTimeOf, platform, signal };
    if (alive(entry.pid) && !(await leftByEarlierRuntime(entry.discovery, entry.pid, left))) continue;
    const relative = path.relative(paths.discoveryRoot, entry.discovery);
    if (
      /^session-\d+\.json$/.test(relative) &&
      fsSync.existsSync(entry.discovery) &&
      !(await foreignFile(entry.discovery))
    ) {
      await fs.rm(entry.discovery, { force: true });
      removedDiscoveries.push(entry.discovery);
    }
  }
  // A folder that records no runtime is left without one: a stop there creates no state.
  const recorded = fsSync.existsSync(paths.ownershipFile);
  if (recorded)
    await updateOwnedSessions(paths, (current) => {
      const retained = current.filter(
        (item) => !forget.some((entry) => entry.pid === item.pid && entry.processIdentity === item.processIdentity),
      );
      pruneCommandPayloads(
        path.join(path.dirname(paths.ownershipFile), 'commands'),
        current.filter((item) => !retained.includes(item)).flatMap((item) => item.hintFiles ?? []),
        retained.flatMap((item) => item.hintFiles ?? []),
      );
      return retained;
    });
  // A runtime that acknowledged its shutdown and was ready has no start-up diagnosis left to keep.
  const cleanLogs = results
    .filter(({ entry, graceful, ready }) => graceful && ready && !remaining.includes(entry))
    .map(({ entry }) => entry.log)
    .filter((file) => file && isStartupLogIn(paths, file));
  for (const file of cleanLogs) await removeStartupLog(file);
  const describe = (entry) => ({
    pid: entry.pid,
    url: entry.url ?? null,
    sourceDir: entry.sourceDir ?? null,
    ...stateReport(entry.stateFile, entry.identity?.simulation?.level),
    project: entry.project ?? null,
    portal: entry.portal ?? null,
  });
  return {
    stopped: results
      .filter(({ entry }) => !remaining.includes(entry))
      .map(({ entry, graceful, url, ready }) => ({ ...describe(entry), url: url ?? null, graceful, wasReady: ready })),
    remaining: remaining.map((entry) => ({ ...describe(entry), ...(limit.signal.aborted ? { timedOut: true } : {}) })),
    pruned: stale.map(({ entry, reason }) => ({ ...describe(entry), reason })),
    // `foreignHost`: kept because another host recorded it; it is never part of a selection (stopExitStatus).
    unverified: unverified.map(({ entry, reason, foreignHost }) => ({
      ...describe(entry),
      ...(recordKeys && !recordKeys.has(recordKey(entry)) ? { [OUTSIDE_SELECTION]: true } : {}),
      reason,
      ...(foreignHost ? { foreignHost } : {}),
    })),
    // Companion services and Code App dev servers whose runtime or command was killed: ended here, or left alone because
    // they could not be identified.
    ...(services.ended.length ? { endedServices: services.ended } : {}),
    ...(services.kept.length ? { keptServices: services.kept } : {}),
    removedDiscoveries,
    writesFiles: recorded ? [paths.ownershipFile] : [],
  };
}

async function classifyOwnedTargets(
  owned,
  { alive, current, folders, pids, recordKeys, stale, targets, unverified, isForeign, ownershipFile },
) {
  for (const entry of owned) {
    const status = await inspectOwnedTarget(entry, { alive, current, isForeign, ownershipFile });
    if (status.kind === 'unverified') {
      unverified.push({ entry, reason: status.reason, foreignHost: status.foreignHost === true });
      continue;
    }
    if (status.kind === 'stale') {
      stale.push({ entry, reason: status.reason });
      continue;
    }
    // Recheck the selected identity against this final read: a later start can replace a record before stop.
    if (recordKeys ? recordKeys.has(recordKey(entry)) : isSelectedOwnedTarget(entry, pids, folders))
      targets.push(entry);
  }
}

/** Why stop leaves another host's record, and the way out when that host is gone. */
const foreignStopReason = (entry, ownershipFile) =>
  `it was started on ${entry.host}; stop it there. If it no longer runs on ${entry.host} (the host was renamed or removed), delete its entry from ${ownershipFile}`;

async function inspectOwnedTarget(entry, { alive, current: read, isForeign, ownershipFile }) {
  // Its PID names a process of another host: whether it runs can only be judged there, so its record stays.
  if (isForeign(entry))
    return { kind: 'unverified', foreignHost: true, reason: foreignStopReason(entry, ownershipFile) };
  let running = alive(entry.pid);
  // A record without an identity is never read: nothing could be compared with it.
  const current = running && entry.processIdentity ? await read(entry) : null;
  // Null also when it ended between these questions.
  if (running && current == null) running = alive(entry.pid);
  // A live process whose start identity was never recorded or cannot be read now is neither
  // proof of a reused process ID nor safe to signal: its record stays for a later stop.
  if (running && (!entry.processIdentity || current == null))
    return {
      kind: 'unverified',
      reason: entry.processIdentity
        ? 'its start identity could not be read now; run stop again'
        : 'no start identity was recorded when it started, so it is never signalled',
    };
  if (!running || current !== entry.processIdentity)
    return { kind: 'stale', reason: !running ? 'process exited' : 'process ID now belongs to another program' };
  return { kind: 'target' };
}

function isSelectedOwnedTarget(entry, pids, folders) {
  return Boolean(pids?.includes(entry.pid)) || folders.some((folder) => samePath(entry.sourceDir, folder));
}

// Startup logs of the newest 20 unreferenced starts are kept; a log named by an owned record is always kept.
const STARTUP_LOG_RETENTION = 20;
const STARTUP_LOG_NAME = /^startup-(\d+)-[0-9a-f]+\.log$/;

export async function pruneStartupLogs(paths, owned) {
  let names;
  try {
    names = await fs.readdir(paths.logRoot);
  } catch {
    return;
  }
  const referenced = new Set(owned.filter((entry) => entry.log).map((entry) => path.resolve(entry.log)));
  const unreferenced = names
    .filter((name) => STARTUP_LOG_NAME.test(name) && !referenced.has(path.resolve(paths.logRoot, name)))
    .map((name) => ({ file: path.resolve(paths.logRoot, name), started: Number(STARTUP_LOG_NAME.exec(name)[1]) }))
    .toSorted((a, b) => b.started - a.started);
  for (const { file } of unreferenced.slice(STARTUP_LOG_RETENTION)) await removeStartupLog(file);
}

/** Only a start-up log directly in the log folder, so a damaged ownership record cannot name another file. */
function isStartupLogIn(paths, file) {
  return path.dirname(path.resolve(file)) === path.resolve(paths.logRoot) && STARTUP_LOG_NAME.test(path.basename(file));
}

/** A log still open by a stopping runtime is removed by a later prune. */
async function removeStartupLog(file) {
  await fs.rm(file, { force: true }).catch(() => {
    /* still open by a process that is stopping; a later prune removes it */
  });
}
