// Supervise only explicitly configured local Code App development servers for one Mirage dev session.
import { spawn } from 'node:child_process';
import { stopCodeAppDevServer } from './code-app-dev-stop.mjs';
import { environmentValue, mergeEnvironments } from './environment-names.mjs';
import { codeAppLocalUrl, pinnedLocalFetch } from '../mirage/lib/code-apps-config.mjs';
import { settingsMask } from '../mirage/lib/companion-redaction.mjs';
import { openTexts } from '../mirage/lib/companion-stderr.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// How messages name a started process and its settings, by the `kind` of startCodeAppDevServers.
const CODE_APP = 'Code App dev server';
const WORDS = {
  [CODE_APP]: {
    app: 'Code app',
    apps: 'Code apps',
    each: 'app',
    server: ' dev server',
    shared: 'the dev server',
    url: 'localAppUrl',
    timeout: 'devServer.timeoutMs',
    folder: 'its app directory',
  },
  'Companion service': {
    app: 'Companion service',
    apps: 'Companion services',
    each: 'service',
    server: '',
    shared: 'the address',
    url: 'readinessUrl',
    timeout: 'companionServices[].timeoutMs',
    folder: 'the default folder of the service',
  },
};

function appUrl(app, words) {
  const url = codeAppLocalUrl(app.localAppUrl);
  if (!url) throw new Error(`${words.app} ${app.name} requires a loopback http(s) ${words.url} without credentials.`);
  return url;
}
// Every loopback spelling (localhost, 127.x.x.x, ::1, *.localhost) names one listener, so the key ignores the spelling.
function listenerKey(url) {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//loopback:${port}`;
}
// Only servers Paqvilo starts are refused on a shared listener; user-run apps may point at one server.
// `sameApp(first, app)` allows two entries on one listener that are one app.
export function refuseSharedListeners(apps, sameApp = () => false, kind = CODE_APP) {
  const words = WORDS[kind];
  const seen = new Map();
  for (const app of apps) {
    if (!app.devServer || !app.localAppUrl) continue;
    const url = appUrl(app, words),
      key = listenerKey(url),
      first = seen.get(key);
    if (first && !sameApp(first, app))
      throw new Error(
        `${words.apps} ${first.name} and ${app.name} share ${words.shared} ${url.origin}; give each ${words.each} its own port.`,
      );
    seen.set(key, app);
  }
}
// A probe without an answer is not ready. Only the hang guard, a child failure or cancellation ends the wait.
async function ready(url, probe, signal) {
  try {
    const response = await pinnedLocalFetch(url.href, { method: 'GET', signal }, probe);
    return response.ok;
  } catch {
    return false;
  }
}
function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
const pathDirectories = (env) => (environmentValue(env, 'PATH', 'win32') ?? '').split(path.delimiter).filter(Boolean);
const pathExtensions = (env) =>
  (environmentValue(env, 'PATHEXT', 'win32') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
// The file a command resolves to. A name with a path is resolved as given; a bare name is tried with each PATHEXT entry, in
// order, in each PATH directory, and the first regular file wins.
export function windowsCommandFile(name, cwd, env, exists = (file) => isFile(path.resolve(cwd, file))) {
  const pathGiven = /[\\/]/.test(name);
  const extensions = pathGiven || path.extname(name) ? [''] : pathExtensions(env);
  const bases = pathGiven ? [path.resolve(cwd, name)] : pathDirectories(env).map((dir) => path.join(dir, name));
  const candidates = bases.flatMap((base) => extensions.map((extension) => base + extension));
  return candidates.find((candidate) => exists(candidate)) ?? null;
}
function commandOf(app) {
  const command = app.devServer.command;
  if (command[0] === 'npm' && process.platform === 'win32') {
    const cli = process.env.npm_execpath;
    if (!cli || !fs.existsSync(cli))
      throw new Error('For npm on Windows, run through npm or configure an explicit Node and npm CLI path.');
    return [process.execPath, cli, ...command.slice(1)];
  }
  return command;
}

// cmd.exe metacharacters: each is escaped with a caret.
const CMD_METACHARACTERS = /[()[\]%!^"`<>&|;, *?]/g;
const cmdEscape = (text) => text.replace(CMD_METACHARACTERS, '^$&');
// Doubles every run of backslashes that precedes a quote, escapes that quote, and doubles a run at the end of the text,
// so the batch shim's own argument parsing sees the original characters. One pass; no backtracking.
function doubleBackslashRuns(text) {
  let result = '';
  let run = 0;
  for (const character of text) {
    if (character === '\\') {
      run++;
      continue;
    }
    result += character === '"' ? '\\'.repeat(run * 2) + String.raw`\"` : '\\'.repeat(run) + character;
    run = 0;
  }
  return result + '\\'.repeat(run * 2);
}
// One argument for a batch shim. It is quoted for the command line and escaped twice, because cmd.exe parses the line and then
// the shim parses its arguments again.
function shimArgument(value) {
  const quoted = `"${doubleBackslashRuns(String(value))}"`;
  return cmdEscape(cmdEscape(quoted));
}
// cmd.exe ends its command line at a line feed or carriage return and treats NUL as the end of the string, so such a
// value would silently drop the rest of the command. The message names the 1-based command element (the executable is 1).
const SHIM_CONTROL_CHARACTERS = /[\r\n\0]/;
const SHIM_CONTROL_NAMES = new Map([
  ['\r', 'carriage return'],
  ['\n', 'line feed'],
  ['\0', 'NUL'],
]);
function assertShimLineSafe(values) {
  values.forEach((value, index) => {
    const found = SHIM_CONTROL_CHARACTERS.exec(String(value));
    if (found)
      throw new Error(
        `Command argument ${index + 1} contains a ${SHIM_CONTROL_NAMES.get(found[0])}; cmd.exe would end the command line there and drop the rest. Remove it from the command.`,
      );
  });
}
// Runs a batch shim through the command interpreter with /d /s /c; the line is passed verbatim, so no argument is re-split.
function shimInvocation(file, args, env) {
  assertShimLineSafe([file, ...args]);
  const line = [cmdEscape(file), ...args.map(shimArgument)].join(' ');
  return { file: environmentValue(env, 'ComSpec', 'win32') || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`] };
}
// On Windows every command runs under the wrapper, which keeps its process tree addressable. A .cmd or .bat file is
// sent to the wrapper as an already-escaped interpreter line with verbatim arguments; other commands use ordinary
// quoting. The command travels in the IPC message, so no argument is re-split on the way to the wrapper.
export function launchOf(
  command,
  cwd,
  { platform = process.platform, env = process.env, isFile: exists, resolveCommand } = {},
) {
  if (platform !== 'win32') {
    const [file, ...args] = resolveCommand?.(command, cwd, env)?.command ?? command;
    return { file, args, wrapped: false, message: null };
  }
  const wrapper = {
    file: process.execPath,
    args: [fileURLToPath(new URL('./code-app-dev-wrapper.mjs', import.meta.url))],
    wrapped: true,
  };
  // Resolve against the child environment now: earlier services may have installed or removed commands.
  const selected = resolveCommand?.(command, cwd, env);
  const file = selected ? selected.file : windowsCommandFile(command[0], cwd, env, exists);
  const program = selected?.command ?? command;
  if (file && /\.(?:cmd|bat)$/i.test(file)) {
    const shim = shimInvocation(file, program.slice(1), env);
    return { ...wrapper, message: { command: [shim.file, ...shim.args], verbatim: true } };
  }
  return { ...wrapper, message: { command: program, verbatim: false } };
}
function cwdOf(app, words) {
  const base = fs.realpathSync(app.dir);
  const cwd = fs.realpathSync(path.resolve(base, app.devServer.cwd ?? '.'));
  const relative = path.relative(base, cwd);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error(`${words.app} ${app.name}${words.server} cwd must stay inside ${words.folder}.`);
  return cwd;
}
const TAIL_LINES = 5;
const TAIL_CHARS = 1000;
// The last lines a child printed, kept for its exit report; bounded by count and size.
function outputTail() {
  const lines = [];
  return {
    add(line) {
      lines.push(line.trimEnd());
      if (lines.length > TAIL_LINES) lines.shift();
    },
    text() {
      return lines.join('\n').slice(-TAIL_CHARS);
    },
  };
}
const sentences = (...parts) => parts.filter(Boolean).join(' ');
// The exit report names the status and, where the output is relayed, the command and the last output lines before the exit.
function exitedError(app, status, tail, { words, nextStep }) {
  const exited = `${words.app} ${app.name}${words.server} exited (${status}).`;
  if (!tail) return new Error(sentences(exited, nextStep(app)));
  const last = tail.text();
  return new Error(`${exited} Command: ${app.devServer.command.join(' ')}.` + (last ? `\nLast output:\n${last}` : ''));
}

function logOutput(app, stream, output, tail) {
  let buffer = '';
  let remaining = 8192;
  const mask = settingsMask(Object.entries(app.devServer.env ?? {}), [], openTexts(app));
  const emit = (text) => {
    const line = mask.apply(text);
    tail.add(line);
    output(`[code app ${app.name}] ${line}`);
  };
  stream.on('data', (chunk) => {
    if (!remaining) return;
    const text = String(chunk);
    const take = Math.min(text.length, remaining);
    remaining -= take;
    buffer += text.slice(0, take);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      emit(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
    }
    if (!remaining) {
      buffer = '';
      output(`[code app ${app.name}] further output omitted\n`);
    }
  });
  stream.on('end', () => {
    if (buffer) emit(buffer);
  });
}

function watchStartupChild(app, child, { wrapped, isClosing, onFailure, tail, report }) {
  let failure;
  const notStarted = ({ message }) => new Error(`${report.words.app} ${app.name} could not start: ${message}`);
  if (wrapped)
    child.on('message', (message) => {
      if (message?.type === 'error') failure = notStarted(message);
      else if (message?.type === 'exit') failure = exitedError(app, message.signal ?? message.code, tail, report);
      if (failure && !isClosing()) onFailure(failure);
    });
  child.once('error', (error) => {
    failure = notStarted(error);
    if (!isClosing()) onFailure(failure);
  });
  child.once('exit', (code, bySignal) => {
    failure ??= exitedError(app, bySignal ?? code, tail, report);
    if (!isClosing()) onFailure(failure);
  });
  return () => failure;
}

// A .NET build otherwise leaves an MSBuild server and a compiler server running, which answer the user's later builds with
// the environment of this child. MSBuild reads the last name as a build property.
const NO_BUILD_SERVERS = {
  MSBUILDDISABLENODEREUSE: '1',
  DOTNET_CLI_USE_MSBUILD_SERVER: '0',
  UseSharedCompilation: 'false',
};

function startConfiguredChild(
  app,
  command,
  cwd,
  {
    platform,
    mirageUrl,
    output,
    captureOutput,
    onFailure,
    isClosing,
    owned,
    spawnChild,
    inheritedEnv,
    groups,
    report,
    resolveCommand,
    addedEnv,
  },
) {
  const group = groups?.launch();
  const declared = mergeEnvironments(
    [
      NO_BUILD_SERVERS,
      inheritedEnv,
      group?.env,
      app.devServer.env,
      { ...(mirageUrl ? { PAQVILO_MIRAGE_URL: mirageUrl } : {}), PAQVILO_CODE_APP: app.name },
    ],
    platform,
  );
  const env = { ...declared, ...addedEnv?.(declared, cwd) };
  const launch = launchOf(command, cwd, { platform, env, resolveCommand });
  // A child that asks for it reads end of file when this process ends, however it ends. Nothing is written to it.
  const stdin = app.stdin === 'pipe' ? 'pipe' : 'ignore';
  const child = spawnChild(launch.file, [...launch.args, ...(group?.args ?? [])], {
    cwd,
    env,
    shell: false,
    // POSIX: the child leads its process group. Windows: the wrapper stays out of the job that ends with this process, so
    // it outlives a killed owner and ends the tree it started.
    detached: true,
    windowsHide: true,
    stdio: launch.wrapped ? [stdin, 'pipe', 'pipe', 'ipc'] : [stdin, 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  owned.push({ child, closed });
  child.stdin?.on('error', () => {});
  if (group) groups.add(child, app.name, group);
  if (launch.wrapped) child.send({ ...launch.message, cwd, ...(stdin === 'pipe' && { stdin: 'inherit' }) });
  captureOutput?.(app, child);
  const tail = output && outputTail();
  if (output) {
    logOutput(app, child.stdout, output, tail);
    logOutput(app, child.stderr, output, tail);
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }
  const getFailure = watchStartupChild(app, child, { wrapped: launch.wrapped, isClosing, onFailure, tail, report });
  return { getFailure, child };
}

function throwIfStartupFailed(getFailure) {
  const failure = getFailure();
  if (failure) throw failure;
}

function throwIfStartupAborted(signal) {
  if (signal?.aborted) throw signal.reason;
}

/** The error a caller receives when startup stops: the first child failure, else a cancellation with its own code. */
export const CODE_APP_STARTUP_CANCELLED = 'CODE_APP_STARTUP_CANCELLED';
function startupError(error, signal, failure, kind) {
  if (failure) return failure;
  if (!signal?.aborted) return error;
  return Object.assign(new Error(`${kind} startup was cancelled.`), {
    code: CODE_APP_STARTUP_CANCELLED,
    cause: signal.reason,
  });
}

// The start-up hang guard; a configured timeoutMs overrides it. It stops only a wait for a server that never
// answers: readiness, a child failure and cancellation end the wait first, so elapsed time alone never fails a start.
const CODE_APP_START_HANG_GUARD_MS = 120_000;
// The pauses between two readiness probes: a server that is up at once is seen at once, and one that takes longer is
// probed ten times a second. The hang guard is a time, not a count of probes.
const READINESS_POLLS_MS = [10, 20, 40, 80, 100];

const scheduleTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};
const pausePoll = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const probeSignal = (...signals) => AbortSignal.any(signals.filter(Boolean));

// One app's hang guard. Its abort signal ends pending probes; `expired` records that the guard ended the wait.
function startWatch(app, schedule) {
  const ms = app.devServer.timeoutMs ?? CODE_APP_START_HANG_GUARD_MS;
  const watch = { ms, expired: false, abort: new AbortController() };
  watch.cancel = schedule(() => {
    watch.expired = true;
    watch.abort.abort();
  }, ms);
  return watch;
}

function throwIfGuardExpired(watch, app, url, { words, nextStep }) {
  if (watch.expired)
    throw new Error(
      sentences(
        `${words.app} ${app.name}${words.server} was not ready at ${url.origin} after waiting ${watch.ms}ms.`,
        `This is the start-up hang guard (${words.timeout}), which stops a server that never answers.`,
        nextStep(app),
      ),
    );
}

async function startOwnedApp(app, url, state, watch) {
  const cwd = cwdOf(app, state.report.words);
  const command = commandOf(app);
  const { getFailure, child } = startConfiguredChild(app, command, cwd, {
    platform: state.platform,
    resolveCommand: state.resolveCommand,
    addedEnv: state.addedEnv,
    mirageUrl: state.mirageUrl,
    output: state.output,
    captureOutput: state.captureOutput,
    groups: state.groups,
    onFailure: (failure) => {
      watch.abort.abort();
      state.reportFailure(failure, app);
    },
    isClosing: state.isClosing,
    owned: state.owned,
    spawnChild: state.spawnChild,
    inheritedEnv: state.inheritedEnv,
    report: state.report,
  });
  const capture = state.captureStderr?.(app, child.stderr);
  if (capture) state.captures.set(app, capture);
  const probing = probeSignal(state.signal, watch.abort.signal);
  let probes = 0;
  while (!(await ready(url, state.probe, probing))) {
    throwIfStartupFailed(getFailure);
    throwIfStartupAborted(state.signal);
    throwIfGuardExpired(watch, app, url, state.report);
    await state.sleep(READINESS_POLLS_MS[Math.min(probes, READINESS_POLLS_MS.length - 1)]);
    probes += 1;
  }
  throwIfStartupFailed(getFailure);
  state.output?.(`[code app ${app.name}] ready at ${url.origin}\n`);
}

async function startApp(app, state) {
  const url = appUrl(app, state.report.words);
  throwIfStartupAborted(state.signal);
  const watch = startWatch(app, state.schedule);
  try {
    const reserved = await state.releaseReservation?.(app);
    const reused = !reserved && (await ready(url, state.probe, probeSignal(state.signal, watch.abort.signal)));
    throwIfStartupAborted(state.signal);
    throwIfGuardExpired(watch, app, url, state.report);
    if (reused && !state.reuse)
      throw new Error(`${state.report.words.app} ${app.name} already has a listener at ${url.origin}.`);
    if (reused) state.output?.(`[code app ${app.name}] using existing ${url.origin}\n`);
    else await startOwnedApp(app, url, state, watch);
  } finally {
    watch.cancel();
  }
}

/**
 * Start declared dev servers; reused listeners are never owned or stopped. `groups` (childGroupRecorder) records the
 * started process trees, so that a later start or stop can end them when this process is killed. `captureOutput(app,
 * child)` observes the output of a child from its start. `nextStep(app)` ends the report of a server that exited or never
 * became ready with where its output is.
 */
export async function startCodeAppDevServers(
  apps,
  {
    signal,
    // What the processes are, in every message: a key of WORDS.
    kind = CODE_APP,
    nextStep = () => '',
    mirageUrl,
    reuse = true,
    inheritedEnv = process.env,
    // (command, cwd, env) => { command, file } or null: the program of a command that needs its own lookup.
    resolveCommand,
    // (env, cwd) => the variables a child gets besides those of `env`.
    addedEnv,
    captureStderr,
    captureOutput,
    groups,
    releaseReservation,
    onFailure = () => {},
    output = (text) => process.stdout.write(text),
    lookup,
    connect,
    sleep = pausePoll,
    schedule = scheduleTimer,
    spawnChild = spawn,
    platform = process.platform,
  } = {},
) {
  refuseSharedListeners(apps, undefined, kind);
  const owned = [];
  let closing = false;
  let firstFailure = null,
    starting;
  const reportFailure = (failure, app) => {
    firstFailure ??= { failure, app };
    onFailure(failure);
  };
  const close = async () => {
    closing = true;
    const results = await Promise.allSettled(
      owned.map(async ({ child, closed }) => {
        await stopCodeAppDevServer(child, closed);
        groups?.remove(child);
      }),
    );
    const errors = results.filter((item) => item.status === 'rejected').map((item) => item.reason);
    if (errors.length) throw new AggregateError(errors, `Could not stop ${kind}s.`);
  };
  const state = {
    reuse,
    captureStderr,
    captureOutput,
    groups,
    captures: new Map(),
    inheritedEnv,
    resolveCommand,
    addedEnv,
    releaseReservation,
    signal,
    platform,
    mirageUrl,
    output,
    probe: { lookup, connect },
    sleep,
    schedule,
    owned,
    spawnChild,
    reportFailure,
    isClosing: () => closing,
    report: { words: WORDS[kind], nextStep },
  };
  try {
    for (const app of apps)
      if (app.devServer) {
        starting = app;
        await startApp(app, state);
      }
    return { close, owned: owned.length };
  } catch (error) {
    const reason = startupError(error, signal, firstFailure?.failure, kind);
    await close();
    // Exit can precede the final stderr chunk. Read the failed child's diagnostic after its pipes close.
    const detail =
      reason.code !== CODE_APP_STARTUP_CANCELLED && state.captures.get(firstFailure?.app ?? starting)?.text();
    if (detail) reason.message += '\nLast stderr:\n' + detail;
    throw reason;
  } finally {
    for (const capture of state.captures.values()) capture.detach();
    state.captures.clear();
  }
}
