// One stage of a project's runner: a command with a time limit that ends with everything it started, browsers too.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { childGroupRecorder } from '../../lense/child-groups.mjs';
import { launchOf } from '../../lense/code-app-dev-servers.mjs';
import { endProcessTree } from '../../lense/process-tree.mjs';
import { exitStatus, onShutdownSignals, stopOwners } from '../../lense/signal-forwarding.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';

const CALL = 'runBoundedStage(options)';
const OPTIONS = ['command', 'args', 'timeoutMs', 'cwd', 'env', 'signal', 'outputFile', 'graceMs'];
const MARKER = 'PAQVILO_STAGE_MARKER';
const DEFAULT_GRACE_MS = 5000;
// The longest delay a timer holds.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const refuse = (message) => {
  throw new TypeError(`${CALL}: ${message}`);
};
const isText = (value) => typeof value === 'string' && value !== '';
const isDuration = (value) => Number.isFinite(value) && value >= 0 && value <= MAX_TIMEOUT_MS;

function stageOf(options) {
  assertKnownOptions(CALL, options, OPTIONS);
  const { command, args = [], timeoutMs, cwd, env, signal, outputFile, graceMs = DEFAULT_GRACE_MS } = options;
  if (!isText(command)) requiredArgument(CALL, 'options.command (the program to run)');
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string'))
    refuse('args must be an array of strings.');
  if (!isDuration(timeoutMs) || timeoutMs === 0)
    requiredArgument(CALL, `options.timeoutMs (milliseconds, more than 0 and at most ${MAX_TIMEOUT_MS})`);
  if (!isDuration(graceMs)) refuse('graceMs must be a number of milliseconds, 0 or more.');
  if (outputFile !== undefined && !isText(outputFile)) refuse('outputFile must be a file path.');
  if (signal !== undefined && typeof signal?.throwIfAborted !== 'function') refuse('signal must be an AbortSignal.');
  return {
    command,
    args,
    timeoutMs,
    cwd: path.resolve(cwd ?? '.'),
    env: env ?? process.env,
    signal,
    outputFile,
    graceMs,
  };
}

/**
 * Windows ends a direct child together with the runner, before the wrapper can end what the command has started. Only a
 * detached wrapper outlives a killed runner, but it has no console, so nothing it prints would reach a terminal.
 */
const outlivesRunner = (outputFile) => Boolean(outputFile) || !(process.stdout.isTTY || process.stderr.isTTY);

/** Starts the command in its own process group (POSIX) or under the wrapper that keeps its tree addressable (Windows). */
function start({ command, args, cwd, env, outputFile }, environment) {
  const launch = launchOf([command, ...args], cwd, { env });
  if (outputFile) fs.mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
  // A file, not a pipe: a process that outlives the command would hold a pipe open.
  const output = outputFile ? fs.openSync(outputFile, 'a', 0o600) : 'inherit';
  try {
    const child = spawn(launch.file, launch.args, {
      cwd,
      env: { ...env, [MARKER]: environment.slice(MARKER.length + 1) },
      shell: false,
      detached: process.platform !== 'win32' || outlivesRunner(outputFile),
      windowsHide: true,
      stdio: ['ignore', output, output, ...(launch.wrapped ? ['ipc'] : [])],
    });
    return { child, launch };
  } finally {
    if (outputFile) fs.closeSync(output);
  }
}

/** How the command ended: { error } when it could not start, else { code, signal }. */
const endOf = (child, wrapped) =>
  new Promise((resolve) => {
    child.on('error', (error) => resolve({ error: error.message }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
    // The Windows wrapper reports how its command ended and stays until it is released.
    if (wrapped)
      child.on('message', (message) => {
        if (message?.type === 'error') resolve({ error: message.message });
        else if (message?.type === 'exit') resolve({ code: message.code, signal: message.signal });
      });
  });

/** The first reason to end the stage early: { timedOut }, { aborted } or { interrupted: signal }. */
function interruption({ timeoutMs, signal }) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  const onAbort = () => resolve({ aborted: true });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const releaseSignals = onShutdownSignals((name) => resolve({ interrupted: name }));
  return {
    promise,
    release() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      releaseSignals();
    },
  };
}

/** An interrupted runner ends as it would have without the stage, unless it handles the signal itself. */
function passOn(signal) {
  if (!stopOwners(process, signal)) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(exitStatus(null, signal)); // Windows sends no SIGHUP or SIGBREAK to a process
    }
  }
  return Object.assign(new Error(`${CALL} was interrupted by ${signal}; the stage was ended.`), {
    code: 'STAGE_INTERRUPTED',
  });
}

/**
 * Runs `command` with `args` and waits for its end, at most `timeoutMs`. At the limit the command is ended together with
 * every process it started, also browsers and other programs that lead a process group of their own.
 *
 * @returns {Promise<{ ok: boolean, exitCode: number|null, signal: string|null, timedOut: boolean, durationMs: number }>}
 *   `ok` is true only for exit code 0 within the limit. Rejects when the command cannot start, when `signal` aborts
 *   (with its reason) or the runner is interrupted, both after the tree has ended, and when a process cannot be ended.
 */
export async function runBoundedStage(
  options = requiredArgument(CALL, 'an options object with command and timeoutMs'),
) {
  const stage = stageOf(options);
  stage.signal?.throwIfAborted();
  const environment = `${MARKER}=${randomBytes(16).toString('hex')}`;
  const started = performance.now();
  // Ends the stage when the runner is killed.
  const trees = childGroupRecorder(null);
  const tree = trees.launch();
  const { child, launch } = start({ ...stage, env: { ...stage.env, ...tree.env } }, environment);
  if (child.pid) trees.add(child, 'stage', tree);
  const ended = endOf(child, launch.wrapped);
  const early = interruption(stage);
  try {
    if (launch.wrapped && child.pid) child.send({ ...launch.message, cwd: stage.cwd });
    const reason = await Promise.race([ended.then(() => null), early.promise]);
    if (reason && child.pid) await endProcessTree(child.pid, { environment, graceMs: stage.graceMs });
    const end = await ended;
    if (end.error) throw new Error(`${CALL} could not start ${stage.command}: ${end.error}`);
    early.release();
    if (reason?.aborted) stage.signal.throwIfAborted();
    if (reason?.interrupted) throw passOn(reason.interrupted);
    const timedOut = Boolean(reason?.timedOut);
    return {
      ok: !timedOut && end.code === 0,
      exitCode: end.code,
      signal: end.signal,
      timedOut,
      durationMs: Math.round(performance.now() - started),
    };
  } finally {
    early.release();
    trees.remove(child);
    if (child.connected) child.disconnect();
    // A process that could not be ended must not keep the runner alive.
    child.unref();
  }
}
