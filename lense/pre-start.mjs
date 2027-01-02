// Runs the trusted preStart commands of a site before its runtime starts. Output goes to a log file rather than a pipe,
// so a build server that a command leaves running neither holds the start nor loses its output. The output of a command
// with `passEnv` can repeat a secret: it comes through pipes, and only masked lines reach the file (maskedLog).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setImmediate as turn } from 'node:timers/promises';
import { launchOf } from './code-app-dev-servers.mjs';
import { stopCodeAppDevServer } from './code-app-dev-stop.mjs';
import { onShutdownSignals } from './signal-forwarding.mjs';

import { preStartLabel, recordStep, stepRecordFile, stepState } from './pre-start-steps.mjs';

const OUTPUT_TAIL = 4000;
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

/**
 * Writes the output of a child to the file `handle`, line by line and masked, so that the file never holds a value, also
 * when this process is killed. `settled()` resolves once everything that the ended command printed is in the file. A
 * process that the command left running goes on writing through the pipes and does not hold this process.
 */
function maskedLog(child, handle, { lineReader, logWriter }, mask) {
  const log = logWriter(handle, mask);
  let chunks = 0;
  const streams = [child.stdout, child.stderr].filter(Boolean);
  const ends = streams.map((stream) => {
    const reader = lineReader((lines) => log.write(lines));
    stream.setEncoding('utf8').on('data', (chunk) => {
      chunks++;
      reader.push(chunk);
    });
    return new Promise((resolve) =>
      stream.once('close', () => {
        reader.end();
        resolve();
      }),
    );
  });
  const ended = Promise.all(ends).then(() => log.close());
  // What an ended command printed is in the pipes already: it is read once a whole turn of the event loop brings nothing.
  // A line that is not complete then waits for its end, because a part of a value would not be masked.
  const quiet = async () => {
    for (let seen = -1; seen !== chunks;) {
      seen = chunks;
      await turn();
      await turn();
    }
  };
  return {
    async settled() {
      await Promise.race([ended, quiet()]);
      if (streams.every((stream) => stream.readableEnded)) await ended;
      for (const stream of streams) stream.unref?.();
    },
  };
}

/** The values a command gets from `passEnv`, and how to log its output, which can repeat them; null writes it as it is. */
async function forwarded({ command, cwd, passEnv = [], plainEnv = [] }) {
  if (!passEnv.length) return { env: {}, capture: null };
  const [{ forwardedValues }, { outputSecrets }, writers] = await Promise.all([
    import('../mirage/lib/companion-environment.mjs'),
    import('../mirage/lib/companion-stderr.mjs'),
    import('../mirage/lib/companion-log.mjs'),
  ]);
  const env = { ...forwardedValues(passEnv, cwd) };
  const mask = outputSecrets([{ name: 'preStart', devServer: { command, env }, passEnv, plainEnv }], []);
  return { env, capture: (child, handle) => maskedLog(child, handle, writers, mask) };
}

function failureText({ command, build }, end, log) {
  const how = end.error ? `could not start: ${end.error}` : `failed (${end.signal ?? 'exit code ' + end.code})`;
  const output = outputTail(log);
  const what = build ? 'build for the companion services' : 'mirage.preStart command';
  return (
    `The ${what} ${how}: ${command.join(' ')}. Mirage was not started; --no-pre-start skips these commands. ` +
    `Full output: ${log}${output ? '\n' + output : ''}`
  );
}

const interruption = () =>
  Object.assign(new Error('Mirage startup was interrupted; the preStart command was stopped.'), {
    code: PRE_START_INTERRUPTED,
  });

/**
 * Runs each distinct command once, one after the other. A command with `inputs` and `outputs` runs only when it is needed,
 * and by one process at a time. `onStep({ command, status, reason, durationMs })` gets each result, with status `ran` or
 * `current`. `openLog()` gives a new log file path, `groups`
 * (childGroupRecorder) records the running tree so that a later start or stop can end it when this process is killed.
 */
export function preStartRunner({
  openLog,
  groups,
  progress,
  onStep = () => {},
  platform = process.platform,
  spawnChild = spawn,
  stop = stopCodeAppDevServer,
  source = process,
}) {
  const outcomes = new Map();

  async function runCommand(entry, signal) {
    const { env, capture } = await forwarded(entry);
    const log = await openLog();
    const launch = launchOf(entry.launch ?? entry.command, entry.cwd, { platform });
    const group = groups?.launch();
    const handle = fs.openSync(log, capture ? 'w' : 'a', 0o600);
    const output = capture ? ['pipe', 'pipe'] : [handle, handle];
    let child, masked;
    try {
      child = spawnChild(launch.file, [...launch.args, ...(group?.args ?? [])], {
        cwd: entry.cwd,
        env: { ...process.env, ...env, ...group?.env },
        shell: false,
        detached: true, // On Windows too: the wrapper outlives a killed start and ends its tree (code-app-dev-servers.mjs).
        windowsHide: true,
        stdio: launch.wrapped ? ['ignore', ...output, 'ipc'] : ['ignore', ...output],
      });
      masked = capture?.(child, handle);
    } finally {
      if (!masked) fs.closeSync(handle);
    }
    const ended = endOf(child, launch.wrapped);
    if (group) groups.add(child, 'preStart', group);
    if (launch.wrapped) child.send({ ...launch.message, cwd: entry.cwd });
    const aborted = new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      const end = signal.aborted ? null : await Promise.race([ended, aborted]);
      if (end) {
        await masked?.settled();
        return end.code === 0 ? null : Object.assign(new Error(failureText(entry, end, log)), { writesFiles: [log] });
      }
      await stop(child, ended);
      await masked?.settled();
      throw interruption();
    } finally {
      if (child.connected) child.disconnect();
      groups?.remove(child);
    }
  }

  /** Runs a step under its lock when it is needed: `{ error }`, or `{ status, reason }`. */
  async function runTracked(entry, signal, label) {
    const known = await stepState(entry);
    if (!known.reason) return { status: 'current', reason: 'its inputs are unchanged and its outputs exist' };
    const [{ takeBuildLock }, { releaseWriterLock }] = await Promise.all([
      import('../mirage/lib/build-lock.mjs'),
      import('../mirage/lib/transactional-files.mjs'),
    ]);
    const record = stepRecordFile(entry);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    const onWait = (pid) => {
      const owner = pid ? ` (process ${pid})` : '';
      progress?.phase('preStart', `${label}: waiting for another start${owner}`);
    };
    const lock = await takeBuildLock(record, { onWait, signal }).catch((error) => {
      throw signal.aborted ? interruption() : error;
    });
    try {
      const { key, reason } = await stepState(entry);
      if (!reason) return { status: 'current', reason: 'another start has just run it' };
      progress?.phase('preStart', `${label}: ${reason}`);
      // Without a record, outputs that a stopped command left half-written never count.
      fs.rmSync(record, { force: true });
      const error = (await runCommand(entry, signal)) ?? recordStep(entry, key);
      return error ? { error } : { status: 'ran', reason };
    } finally {
      await releaseWriterLock(record, lock);
    }
  }

  /** Runs the step of a declared .NET build, which takes its own lock, unless the build is up to date. */
  async function runBuild(entry, signal, label) {
    const { buildState } = await import('../mirage/lib/dotnet-project-build.mjs');
    const { status, reason, output } = buildState(entry.build, { building: true });
    if (status === 'current') return { status, reason: 'its build is up to date' };
    progress?.phase('preStart', `${label}: ${reason ?? output}`);
    const error = await runCommand(entry, signal);
    return error ? { error } : { status: 'ran', reason };
  }

  async function runStep(entry, signal) {
    const started = performance.now(),
      label = preStartLabel(entry);
    let result;
    if (entry.build) result = await runBuild(entry, signal, label);
    else if (entry.inputs) result = await runTracked(entry, signal, label);
    else {
      progress?.phase('preStart', label);
      const error = await runCommand(entry, signal);
      result = error ? { error } : { status: 'ran', reason: 'it declares no inputs and outputs' };
    }
    if (result.error) return result.error;
    if (result.status === 'current') progress?.phase('preStart', `${label}: skipped, ${result.reason}`);
    onStep({ command: entry.command, ...result, durationMs: Math.round(performance.now() - started) });
    return null;
  }

  /** Resolves with the milliseconds it took; rejects when a command fails, then the later ones do not run. */
  return async function run(commands) {
    const started = performance.now();
    const controller = new AbortController();
    const release = onShutdownSignals(() => controller.abort(), { source });
    try {
      for (const entry of commands) {
        const key = JSON.stringify(entry);
        if (!outcomes.has(key)) outcomes.set(key, await runStep(entry, controller.signal));
        if (outcomes.get(key)) throw outcomes.get(key);
      }
    } finally {
      release();
    }
    return performance.now() - started;
  };
}
