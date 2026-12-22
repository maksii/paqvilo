// Runs the trusted preStart commands of a site before its runtime starts. Output goes to a log file rather than a pipe,
// so a build server that a command leaves running neither holds the start nor loses its output.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { launchOf } from './code-app-dev-servers.mjs';
import { stopCodeAppDevServer } from './code-app-dev-stop.mjs';
import { onShutdownSignals } from './signal-forwarding.mjs';

const OUTPUT_TAIL = 4000;
const POLL_MS = 50;
/** The code of the error a caller receives when the user interrupts a preStart command. */
export const PRE_START_INTERRUPTED = 'PRE_START_INTERRUPTED';

function outputTail(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(handle);
    const bytes = Buffer.alloc(Math.min(size, OUTPUT_TAIL));
    const read = fs.readSync(handle, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString('utf8', 0, read).trim();
  } finally {
    fs.closeSync(handle);
  }
}

/** How the command ended: { error } when it could not start, else { code, signal }. */
const endOf = (child, wrapped) =>
  new Promise((resolve) => {
    child.once('error', (error) => resolve({ error: error.message }));
    // The Windows wrapper reports how its command ended and stays until it is released.
    if (wrapped)
      child.on('message', (message) => {
        if (message?.type === 'error') resolve({ error: message.message });
        else if (message?.type === 'exit') resolve({ code: message.code, signal: message.signal });
      });
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

async function groupEnded(pid) {
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function failureText({ command }, end, log) {
  const how = end.error ? `could not start: ${end.error}` : `failed (${end.signal ?? 'exit code ' + end.code})`;
  const output = outputTail(log);
  return (
    `The mirage.preStart command ${how}: ${command.join(' ')}. Mirage was not started; --no-pre-start skips these commands. ` +
    `Full output: ${log}${output ? '\n' + output : ''}`
  );
}

/**
 * Runs each distinct command once, one after the other. `openLog()` gives a new log file path, `groups`
 * (childGroupRecorder) records the running tree so that a later start or stop can end it when this process is killed.
 */
export function preStartRunner({
  openLog,
  groups,
  progress,
  platform = process.platform,
  spawnChild = spawn,
  stop = stopCodeAppDevServer,
  source = process,
}) {
  const outcomes = new Map();

  async function runCommand(entry, signal) {
    const log = await openLog();
    const launch = launchOf(entry.command, entry.cwd, { platform });
    const group = groups?.launch();
    const handle = fs.openSync(log, 'a', 0o600);
    let child;
    try {
      child = spawnChild(launch.file, [...launch.args, ...(group?.args ?? [])], {
        cwd: entry.cwd,
        env: { ...process.env, ...group?.env },
        shell: false,
        detached: true, // On Windows too: the wrapper outlives a killed start and ends its tree (code-app-dev-servers.mjs).
        windowsHide: true,
        stdio: launch.wrapped ? ['ignore', handle, handle, 'ipc'] : ['ignore', handle, handle],
      });
    } finally {
      fs.closeSync(handle);
    }
    const ended = endOf(child, launch.wrapped);
    if (group && child.pid) groups.add(child, 'preStart', group);
    if (launch.wrapped) child.send({ ...launch.message, cwd: entry.cwd });
    const aborted = new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      const end = signal.aborted ? null : await Promise.race([ended, aborted]);
      if (end)
        return end.code === 0 ? null : Object.assign(new Error(failureText(entry, end, log)), { writesFiles: [log] });
      await stop(child, platform === 'win32' ? ended : ended.then(() => groupEnded(child.pid)));
      throw Object.assign(new Error('Mirage startup was interrupted; the preStart command was stopped.'), {
        code: PRE_START_INTERRUPTED,
      });
    } finally {
      if (child.connected) child.disconnect();
      groups?.remove(child);
    }
  }

  /** Resolves with the milliseconds it took; rejects when a command fails, then the later ones do not run. */
  return async function run(commands) {
    const started = performance.now();
    const controller = new AbortController();
    const release = onShutdownSignals(() => controller.abort(), { source });
    try {
      for (const entry of commands) {
        const key = JSON.stringify(entry);
        if (!outcomes.has(key)) {
          progress?.phase('preStart', entry.command.join(' '));
          outcomes.set(key, await runCommand(entry, controller.signal));
        }
        if (outcomes.get(key)) throw outcomes.get(key);
      }
    } finally {
      release();
    }
    return performance.now() - started;
  };
}
