// Test-only: `paqvilo` command lines run one after another in a long-lived process of the test file
// (cli-host-child.mjs) instead of in a process each. A command that prints help, refuses its arguments or reports on
// sources spends most of its time starting Node and loading the toolkit; here that is paid once per test file.
//
// For commands whose subject is what they print and how they end: their exit status, standard output and standard
// error. The launcher itself runs for every command, so the route to the command line is the real one. What a process
// of its own adds is not covered here and stays with the tests that start one: a signal, a lost reader, a Node option
// of the command, a runtime that outlives the command, output that a child process writes to the console. One
// command line of every family is compared with a process of its own in test/cli-host.test.mjs.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { PROCESS_SLOTS } from '../../mirage/test/process-slots.mjs';
import { HIDES_CHILD_WINDOW } from './child-console.mjs';

const program = fileURLToPath(new URL('./cli-host-child.mjs', import.meta.url));
// A host has the environment of its commands as the environment it was started with: what Node reads once (its own
// options, the time zone, a proxy) is then what a process of the command would have read. As many hosts run a command
// at once as the test file may have processes (process-slots.mjs), so commands that a test starts together still run
// together; an idle host of every environment in use is kept for the next command.
const idle = new Map();
const waiting = [];
let running = 0;
let lastId = 0;

// Read for every command: the environment of the test process itself may change between two of them.
const keyOf = (env) => JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const idleHosts = () => [...idle.values()].reduce((count, hosts) => count + hosts.length, 0);

function quiet(host) {
  host.child.channel?.unref();
  host.child.unref();
}

function forget(host) {
  const hosts = idle.get(host.key);
  if (hosts?.includes(host)) hosts.splice(hosts.indexOf(host), 1);
  if (hosts && !hosts.length) idle.delete(host.key);
}

function start(key, env) {
  // The oldest idle hosts make room: a test file rarely has more than one environment for its commands.
  for (const hosts of [...idle.values()]) {
    for (const host of [...hosts]) {
      if (idleHosts() + running <= PROCESS_SLOTS + 1) break;
      forget(host);
      host.child.kill();
    }
  }
  const child = spawn(process.execPath, [program], {
    cwd: os.tmpdir(),
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: HIDES_CHILD_WINDOW,
  });
  const host = { key, child, pending: null, escaped: '' };
  // Nothing of an idle host keeps the test process alive; the host ends when its channel to this process closes.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref?.();
  quiet(host);
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text) => {
      host.escaped += text;
    });
  child.on('message', (reply) => host.pending?.resolve(reply));
  const gone = (reason) => {
    forget(host);
    host.pending?.reject(new Error(`The CLI host ended (${reason}) before the command did.\n${host.escaped}`));
  };
  child.once('error', (error) => gone(error.message));
  // The channel closes after the last message of the host has been read, the process may end before that.
  child.once('disconnect', () => gone(`exit ${child.exitCode ?? child.signalCode ?? 'pending'}`));
  return host;
}

async function command(key, env, request, signal) {
  while (running >= PROCESS_SLOTS) await new Promise((free) => waiting.push(free));
  if (signal?.aborted) {
    // Its turn goes to the next command that waits.
    waiting.shift()?.();
    throw signal.reason;
  }
  running++;
  let host, reply;
  try {
    do host = idle.get(key)?.pop() ?? start(key, env);
    while (!host.child.connected);
    const { promise, resolve, reject } = Promise.withResolvers();
    host.pending = { resolve, reject };
    // A command whose test has ended (its hang guard) takes the host with it: nothing else can stop it.
    const abort = () => {
      host.child.kill();
      reject(signal.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    host.child.ref();
    host.child.channel?.ref();
    try {
      host.child.send(request, (error) => {
        if (error) reject(error);
      });
      reply = await promise;
    } finally {
      signal?.removeEventListener('abort', abort);
      host.pending = null;
      if (host.child.connected) quiet(host);
    }
    if (reply.unsupported) throw new Error(`${request.argv.join(' ')}: ${reply.unsupported}`);
    if (!reply.ends) {
      // What a command writes around its captured console arrives beside the reply, not in it.
      await new Promise((done) => setImmediate(done));
      if (host.escaped) {
        const escaped = host.escaped;
        host.escaped = '';
        throw new Error(
          `${request.argv.join(' ')} wrote to the console of the test's CLI host, not into its result. Run this command line as a process of its own.\n${escaped}`,
        );
      }
    }
  } finally {
    running--;
    // A host that answered and goes on is the next command's; any other one has ended or is ended here.
    if (host && reply && !reply.ends && host.child.connected && !signal?.aborted) {
      if (!idle.has(key)) idle.set(key, []);
      idle.get(key).push(host);
    } else if (host && !reply?.ends) host.child.kill();
    waiting.shift()?.();
  }
  return { status: reply.status, stdout: reply.stdout, stderr: reply.stderr };
}

/**
 * Runs `paqvilo <argv>` from `cwd` with the environment `env` in a CLI host of this test file and resolves with its
 * `{ status, stdout, stderr }`. Commands asked for together run together, in as many hosts as the test file may have
 * processes; a command awaited before the next is asked for has ended by then. `signal` (a test's `t.signal`) ends a
 * command that outlives its test. `entry` names another program of the toolkit to run as `node <entry> <argv>` (a
 * script, or the command line of a tool).
 */
export function hostedCli(argv, { cwd = os.tmpdir(), env = process.env, signal, entry } = {}) {
  return command(keyOf(env), env, { id: ++lastId, entry, argv, cwd, env: { ...env } }, signal);
}
