// Test-only: the process behind helpers/cli-host.mjs. It runs `paqvilo` command lines one after another: each is the
// real launcher (bin/paqvilo.mjs, or another program of the toolkit that a test names), evaluated again as the main
// program of a command with its own arguments, working directory, environment, console and exit code. The modules
// the commands import stay loaded, which is what a command costs in a process of its own.
//
// What stands in for a process of its own:
// - A main program is evaluated once per command. The module named by process.argv[1] is resolved to a new instance
//   every time (a resolve hook), so the launcher and the command line it imports run again.
// - The launcher's second process (`node <program> <arguments>` on the console of the launcher) runs here as well: the
//   spawn of a Node program that inherits the console evaluates that program as the main program and reports its exit
//   to the launcher through the child object, as a child process does.
// - A command ends when nothing is left to do (Node's beforeExit), or where it calls process.exit: its exit listeners
//   run, the listeners and console functions it installed are removed and its result is sent.
// A command that ends with work still pending, with an uncaught error, or after loading a module of a project (which
// would stay loaded while its file changes) takes this process with it: the next command gets a new one. A command
// that starts another kind of child on the console cannot run here and says so.
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const launcher = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
const toolkit = new URL('../../', import.meta.url).href;
const realExit = process.exit.bind(process);
const realSpawn = childProcess.spawn;
const stopped = new Error('the command called process.exit');
const CONSOLE = ['log', 'error', 'warn', 'info', 'debug', 'table', 'dir', 'trace'];
const EMITTERS = [process, process.stdout, process.stderr];

/** The command being run: `{ id, output, frames, reply }`, where each frame is a program with what it found. */
let current = null;
let sequence = 0;
// What Node lists as keeping the event loop alive when nothing of a command does, read as after an exit (settle).
let idleResources = null;
// A command that arrived before that was known.
let early = null;

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!current || !resolved.url.startsWith('file:')) return resolved;
    // A module of a project (a data pack, a hook) stays loaded as the command found it, and the next command may find
    // another file there: a command that loads one is the last of this process.
    if (!resolved.url.startsWith(toolkit)) current.projectCode = true;
    if (resolved.url.includes('?')) return resolved;
    const main = process.argv[1];
    if (!main || !samePath(fileURLToPath(resolved.url), path.resolve(main))) return resolved;
    return { ...resolved, url: `${resolved.url}?command=${++sequence}` };
  },
});

function snapshot() {
  return {
    listeners: EMITTERS.map(
      (emitter) => new Map(emitter.eventNames().map((name) => [name, emitter.rawListeners(name)])),
    ),
    console: CONSOLE.map((name) => console[name]),
    argv: process.argv,
    cwd: process.cwd(),
    env: { ...process.env },
  };
}

function replaceEnvironment(env) {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
}

/** The listeners `emitter` got since `before`, in the order they were added. */
const added = (emitter, before, name) => {
  const known = before.get(name) ?? [];
  return emitter.rawListeners(name).filter((listener) => !known.includes(listener));
};

/** Ends the program of `frame` as the exit of its process and returns its exit code. */
function endFrame(frame) {
  const [processBefore] = frame.found.listeners;
  for (const listener of added(process, processBefore, 'exit')) {
    try {
      (listener.listener ?? listener).call(process, process.exitCode ?? 0);
    } catch (error) {
      if (error !== stopped) writeTo('stderr', `${error?.stack ?? error}\n`);
    }
  }
  const code = process.exitCode ?? 0;
  for (const [index, emitter] of EMITTERS.entries())
    for (const name of emitter.eventNames())
      for (const listener of added(emitter, frame.found.listeners[index], name)) emitter.removeListener(name, listener);
  for (const [index, name] of CONSOLE.entries()) console[name] = frame.found.console[index];
  process.argv = frame.found.argv;
  if (process.cwd() !== frame.found.cwd) process.chdir(frame.found.cwd);
  replaceEnvironment(frame.found.env);
  process.exitCode = frame.exitCode;
  return code;
}

/** Ends the innermost program; a program the launcher started reports its exit to the launcher. */
function endInnermost() {
  const frame = current.frames.pop();
  const code = endFrame(frame);
  if (!frame.child) return code;
  frame.child.exitCode = code;
  frame.child.emit('exit', code, null);
  frame.child.emit('close', code, null);
  return process.exitCode ?? 0;
}

function writeTo(stream, chunk, encoding) {
  current?.output[stream].push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
}

for (const stream of ['stdout', 'stderr']) {
  const write = process[stream].write;
  process[stream].write = function (chunk, encoding, callback) {
    if (!current) return write.apply(this, arguments);
    const done = typeof encoding === 'function' ? encoding : callback;
    if (!current.reply) writeTo(stream, chunk, typeof encoding === 'string' ? encoding : undefined);
    if (done) queueMicrotask(done);
    return true;
  };
}

/** The result of the command: every program has ended, the outermost one last. */
function finish(extra = {}) {
  let status = 0;
  while (current.frames.length) status = endInnermost();
  current.reply = {
    id: current.id,
    status,
    stdout: Buffer.concat(current.output.stdout).toString('utf8'),
    stderr: Buffer.concat(current.output.stderr).toString('utf8'),
    ...extra,
  };
}

function send({ ends }) {
  const { reply, projectCode } = current;
  current = null;
  if (ends || projectCode) return process.send({ ...reply, ends: true }, () => realExit(0));
  process.send(reply);
  process.channel.ref();
  return undefined;
}

const resources = () => process.getActiveResourcesInfo().sort().join(',');

/** After an exit: this process runs the next command only when the command left nothing behind. */
function settle() {
  setImmediate(() => setImmediate(() => send({ ends: resources() !== idleResources })));
}

process.exit = (code) => {
  if (!current) return realExit(code);
  // A second exit, of code that caught the first one, changes nothing: the process has ended.
  if (current.reply) throw stopped;
  if (code !== undefined) process.exitCode = code;
  finish();
  settle();
  throw stopped;
};

process.on('beforeExit', () => {
  if (idleResources === null)
    // The first time nothing is left to do: the resources of an idle process are known, and a command may start.
    return setImmediate(() =>
      setImmediate(() => {
        idleResources = resources();
        if (early) run(early);
        else process.channel.ref();
      }),
    );
  if (!current || current.reply) return undefined;
  if (current.frames.length > 1) {
    endInnermost();
    // The launcher has the exit of its program; whatever it still does, this is asked again when that is done.
    return setImmediate(() => {});
  }
  finish();
  return send({ ends: false });
});

process.on('uncaughtException', (error) => {
  if (error === stopped) return;
  if (!current) throw error;
  if (current.reply) return;
  // A command of its own would have printed the error and ended with code 1; the text of Node is not reproduced.
  if (process.listenerCount('uncaughtException') > 1) return;
  writeTo('stderr', `${error?.stack ?? error}\n\nNode.js ${process.version}\n`);
  process.exitCode = 1;
  finish({ crashed: true });
  send({ ends: true });
});

function program(entry) {
  import(pathToFileURL(entry).href).catch((error) => {
    // The exit of a main program is the end of its evaluation; any other failure is uncaught.
    if (error !== stopped) process.emit('uncaughtException', error);
  });
}

const consoleOf = (options) => {
  const stdio = options?.stdio ?? 'pipe';
  return typeof stdio === 'string' ? [stdio, stdio, stdio] : [0, 1, 2].map((index) => stdio[index] ?? 'pipe');
};
const inherits = (kind) =>
  kind === 'inherit' || kind === 0 || kind === 1 || kind === 2 || kind === process.stdout || kind === process.stderr;

function unsupported(what) {
  const error = new Error(
    `${what} would write to the console of the test's CLI host, not into the result of the command. Run this command line as a process of its own.`,
  );
  if (current && !current.reply) {
    process.exitCode = 1;
    finish({ unsupported: error.message });
    send({ ends: true });
  }
  return error;
}

/** A Node program the launcher starts on its own console: evaluated here, its exit reported through the child. */
function relayed(args, options) {
  const first = args.findIndex((argument) => !argument.startsWith('-'));
  const [entry, ...forwarded] = args.slice(first);
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    connected: false,
    stdin: null,
    stdout: null,
    stderr: null,
    stdio: [null, null, null],
    kill: () => false,
    ref() {},
    unref() {},
  });
  const frame = { child, found: snapshot(), exitCode: process.exitCode };
  current.frames.push(frame);
  if (options?.env) replaceEnvironment(options.env);
  if (options?.cwd) process.chdir(options.cwd);
  process.argv = [process.execPath, entry, ...forwarded];
  process.exitCode = undefined;
  // Later, as a child process starts after its parent has the child object.
  setImmediate(() => {
    if (current?.frames.includes(frame)) program(entry);
  });
  return child;
}

childProcess.spawn = function spawn(command, args, options) {
  if (!current || current.reply) return realSpawn.apply(this, arguments);
  const kinds = consoleOf(Array.isArray(args) ? options : args);
  if (command === process.execPath && Array.isArray(args) && kinds.every(inherits)) return relayed(args, options);
  if (inherits(kinds[1]) || inherits(kinds[2])) throw unsupported(`The child process ${path.basename(command)}`);
  return realSpawn.apply(this, arguments);
};
for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
  const real = childProcess[name];
  childProcess[name] = function (...args) {
    const options = args.findLast((argument) => argument && typeof argument === 'object' && !Array.isArray(argument));
    const kinds = consoleOf(options);
    // The synchronous calls that hand over output return it; only an inherited console escapes.
    if (current && !current.reply && options?.stdio !== undefined && (inherits(kinds[1]) || inherits(kinds[2])))
      throw unsupported(`The child process ${path.basename(String(args[0]))}`);
    return real.apply(this, args);
  };
}
module.syncBuiltinESMExports();

function run({ id, entry = launcher, argv, cwd, env }) {
  early = null;
  process.channel.unref();
  current = { id, output: { stdout: [], stderr: [] }, frames: [], reply: null };
  current.frames.push({ child: null, found: snapshot(), exitCode: undefined });
  replaceEnvironment(env);
  process.chdir(cwd);
  process.argv = [process.execPath, entry, ...argv];
  process.exitCode = undefined;
  program(entry);
}

process.on('message', (request) => {
  if (idleResources === null) early = request;
  else run(request);
});
process.on('disconnect', () => realExit(0));
// The input of a command is this process's: a command that looks at it must not appear to leave a resource behind.
void process.stdin;
// Until the idle state is known the channel does not keep the process alive, so that beforeExit reports that state.
process.channel.unref();
