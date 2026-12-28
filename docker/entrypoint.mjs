#!/usr/bin/env node
// Container entrypoint: runs a Paqvilo command (or any program) with the loopback relay, so ports published as
// 127.0.0.1:P:P on the host reach the runtime's loopback listeners. See docs/docker.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { hostNetwork, portFilter, startLoopbackRelay } from './loopback-relay.mjs';

const PAQVILO_COMMANDS = new Set([
  'lense',
  'mirage',
  'prism',
  'dataverse',
  'analyze',
  'init',
  'setup',
  'doctor',
  '--help',
  '-h',
  '--version',
]);
// Options of `mirage start` that `mirage stop` accepts, so the container stops exactly the runtimes it started.
const STOP_OPTIONS = new Set([
  '--site',
  '--env',
  '--source',
  '--repo',
  '--config',
  '--portals',
  '--project',
  '--portal',
  '--port',
  '--state',
  '--solution-root',
  '--runtime',
]);
const DEFAULT_EPHEMERAL_RANGE = '32768 60999';
const ENTRYPOINT = fileURLToPath(import.meta.url);
/** Where the image installs the toolkit, beside its production dependencies. */
export const TOOLKIT_DIR = '/workspace/node_modules/paqvilo';
const DEMO_DIR = '/workspace/demo/paqvilo-example';
/**
 * Written when `mirage start` has returned, so every runtime it started is ready; the healthcheck waits for it, because
 * the portals of a catalogue start in parallel and their listeners appear one by one. Removed at every container start.
 */
export const READY_FILE = path.join(os.tmpdir(), 'paqvilo-container-ready');

/** Names the lease folder for the toolkit (lense/process-identity.mjs), also in `docker exec`. */
const LEASES_FILE = '/opt/paqvilo-container/run/leases';

const usage = `Paqvilo container

Usage: docker run [docker options] IMAGE [command]

Commands
  demo [serve options]   copy the demo project to /workspace/demo/paqvilo-example (kept on later runs) and serve it on 8787
  mirage serve ...       any paqvilo command: lense, mirage, prism, dataverse, analyze, init, setup, doctor
  mirage start ...       starts background runtimes and keeps the container running until it is stopped
  <program> ...          any other program, such as npm test, node or sh
  help                   this help

Publish each runtime port as 127.0.0.1:P:P and the ephemeral range set with
--sysctl net.ipv4.ip_local_port_range="FIRST LAST" as 127.0.0.1:FIRST-LAST:FIRST-LAST.
Environment: PAQVILO_CONTAINER_RELAY_PORTS limits the relayed ports (for example 8787-8799,8800-8899);
PAQVILO_CONTAINER_RELAY_LOG=0 silences the relay messages.`;

/** What the container runs for its arguments: { kind, command, args }. */
export function plan(argv, { demoDir = DEMO_DIR } = {}) {
  const [first, ...rest] = argv;
  // `paqvilo mirage start` and `lense mirage start` are `mirage start`, supervised the same way.
  if ((first === 'paqvilo' && rest.length) || (first === 'lense' && rest[0] === 'mirage')) return plan(rest, { demoDir });
  if (!first || first === 'demo') return { kind: 'demo', demoDir, args: rest };
  if (first === 'help') return { kind: 'help' };
  if (PAQVILO_COMMANDS.has(first)) {
    // The help of `mirage start` starts nothing, so there is nothing to supervise.
    const help = rest.includes('--help') || rest.includes('-h');
    const kind = first === 'mirage' && rest[0] === 'start' && !help ? 'start' : 'paqvilo';
    return { kind, command: 'paqvilo', args: argv };
  }
  return { kind: 'program', command: first, args: rest };
}

/** Whether the container's command starts runtimes, whose ports the relay publishes and the healthcheck probes. */
export function servesRuntimes(argv) {
  if (!Array.isArray(argv)) return false;
  const step = plan(argv);
  if (step.kind === 'demo' || step.kind === 'start') return true;
  if (step.kind !== 'paqvilo') return false;
  // The command and its action, by position: `npm run dev` or `node x.mjs serve` is another program.
  const [command, action] = step.args[0] === 'lense' ? step.args.slice(1) : step.args;
  return (
    command === 'setup' ||
    command === 'dev' ||
    (command === 'prism' && action === 'dev') ||
    (command === 'mirage' && ['serve', 'dev', 'setup', 'demo'].includes(action))
  );
}

/** The arguments the entrypoint was started with, from a process command line such as PID 1's; null without it. */
export function containerCommand(cmdline, entrypoint = ENTRYPOINT) {
  const index = cmdline.findIndex((arg) => arg === entrypoint || arg.endsWith('/paqvilo-container/entrypoint.mjs'));
  return index < 0 ? null : cmdline.slice(index + 1);
}

/** The `mirage stop` arguments that select the runtimes a `mirage start` invocation started. */
export function stopArguments(startArgs) {
  const args = ['mirage', 'stop'];
  for (let index = 2; index < startArgs.length; index++) {
    const token = startArgs[index];
    const [name, inline] = token.split(/=(.*)/s, 2);
    if (!STOP_OPTIONS.has(name)) continue;
    if (token.includes('=')) args.push(`${name}=${inline}`);
    else if (index + 1 < startArgs.length) args.push(name, startArgs[++index]);
  }
  return args;
}

/** A diagnostic when the working directory's own node_modules holds another copy of Paqvilo. */
export function shadowedToolkit(cwd, toolkitDir) {
  const local = path.join(cwd, 'node_modules', 'paqvilo', 'package.json');
  if (!fs.existsSync(local) || !toolkitDir) return null;
  if (fs.realpathSync(path.dirname(local)) === fs.realpathSync(toolkitDir)) return null;
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')).version ?? 'unknown';
    } catch {
      return 'unknown';
    }
  };
  return (
    `${cwd}/node_modules holds paqvilo ${read(local)}; the container's toolkit is ${read(path.join(toolkitDir, 'package.json'))}. ` +
    'Project data packs would import the project copy. Mount an empty folder over node_modules ' +
    '(--tmpfs /workspace/project/node_modules:mode=1777, as the compose file does) so they import the container toolkit.'
  );
}

/**
 * Links the container toolkit into the project's node_modules when that folder is a container mount (another device
 * than the project, as a tmpfs or volume mounted over it is): project scripts and tests that name
 * node_modules/paqvilo/... or node_modules/.bin/paqvilo then find the container toolkit. A node_modules on the project's
 * own device belongs to the host and is never written. Returns the created link paths.
 */
export function linkToolkit(cwd, toolkitDir) {
  const modules = path.join(cwd, 'node_modules');
  let stat;
  try {
    stat = fs.statSync(modules);
  } catch {
    return [];
  }
  if (!toolkitDir || !stat.isDirectory() || stat.dev === fs.statSync(cwd).dev) return [];
  const links = [
    [path.join(modules, 'paqvilo'), toolkitDir],
    [path.join(modules, '.bin', 'paqvilo'), path.join(toolkitDir, 'bin', 'paqvilo.mjs')],
  ];
  const created = [];
  for (const [link, target] of links) {
    let current = null;
    try {
      current = fs.readlinkSync(link);
    } catch (error) {
      if (error.code !== 'ENOENT') continue; // a real file or folder the project installed: leave it
    }
    if (current === target) continue;
    if (current !== null) fs.unlinkSync(link);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    created.push(link);
  }
  return created;
}

function ephemeralRange() {
  try {
    return fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().replaceAll(/\s+/g, ' ');
  } catch {
    return null;
  }
}

function writableHome() {
  const home = process.env.HOME;
  try {
    if (home) {
      fs.accessSync(home, fs.constants.W_OK);
      return;
    }
  } catch {
    /* fall through */
  }
  // A container started with --user <host uid> has no writable home; npm, Git and Playwright need one.
  const fallback = path.join(os.tmpdir(), 'paqvilo-home');
  fs.mkdirSync(fallback, { recursive: true });
  process.env.HOME = fallback;
}

function run(command, args, { forward = true } = {}) {
  const child = spawn(command, args, { stdio: 'inherit' });
  // Ctrl+C in `docker run -it` reaches the whole foreground process group, the child included: forwarding that SIGINT
  // too would deliver it twice. Without a terminal (docker kill -s INT) only this process gets it, so it is forwarded.
  const relay = (signal) => {
    if (signal !== 'SIGINT' || !process.stdin.isTTY) child.kill(signal);
  };
  if (forward) for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, relay);
  return new Promise((resolve) => {
    child.on('error', (error) => {
      console.error(`paqvilo-container: cannot run ${command}: ${error.message}`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      if (forward) for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, relay);
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
    });
  });
}

/**
 * Holds a kernel lock on `<cwd>/.paqvilo/containers/<machine name>.lock` until this container ends, however it ends. A
 * recreated container has another machine name, so this is how it knows that the runtimes and locks a killed one left in
 * the project are gone, while those of a running one are still refused. Returns a function that ends the lease and, when
 * `clean`, removes its file; without a lease (a read-only project) records are judged by the machine name alone.
 */
async function holdLease(cwd, log) {
  const folder = path.join(cwd, '.paqvilo', 'containers');
  const lease = path.join(folder, `${os.hostname()}.lock`);
  let holder;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.closeSync(fs.openSync(lease, 'a', 0o666));
    // `cat` ends with this process's pipe. Its own process group keeps Ctrl+C from ending it before the runtimes.
    holder = spawn('/usr/bin/flock', ['--wait', '5', lease, 'sh', '-c', 'echo held; exec cat'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: true,
    });
    const held = await Promise.race([
      once(holder.stdout, 'data').then(() => true),
      once(holder, 'exit').then(() => false),
    ]);
    if (!held) throw new Error(`another container named ${os.hostname()} holds ${lease}`);
    fs.writeFileSync(LEASES_FILE, `${folder}\n`, { mode: 0o644 });
  } catch (error) {
    holder?.kill();
    log(`no container lease: ${error.message}`);
    return () => {};
  }
  return (clean) => {
    if (clean) fs.rmSync(lease, { force: true });
    holder.stdin.end();
  };
}

// After `mirage start` returns, the runtimes run in the background: keep the container while they listen, and stop
// them through the toolkit (which saves their state) when the container is asked to stop.
async function supervise(relay, startArgs) {
  const stop = stopArguments(startArgs);
  return new Promise((resolve) => {
    let quietSince = null;
    const timer = setInterval(() => {
      if (relay.listening().size) quietSince = null;
      else if ((quietSince ??= Date.now()) < Date.now() - 5000) void finish(1, 'no runtime is listening any more');
    }, 1000);
    const onSignal = (signal) =>
      void finish(signal === 'SIGINT' ? 130 : 0, `${signal}: running paqvilo ${stop.join(' ')}`);
    let finishing = false;
    async function finish(code, reason) {
      if (finishing) return;
      finishing = true;
      clearInterval(timer);
      console.error(`paqvilo-container: ${reason}`);
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, onSignal);
      if (code !== 1) await run('paqvilo', stop, { forward: false });
      resolve(code);
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);
  });
}

async function main(argv) {
  const step = plan(argv);
  if (step.kind === 'help') {
    console.log(usage);
    return 0;
  }
  fs.rmSync(READY_FILE, { force: true });
  writableHome();
  const quiet = process.env.PAQVILO_CONTAINER_RELAY_LOG === '0';
  const log = (message) => {
    if (!quiet) console.error(`paqvilo-container: ${message}`);
  };
  try {
    const linked = linkToolkit(process.cwd(), TOOLKIT_DIR);
    if (linked.length) log(`linked the container toolkit at ${linked.join(', ')}`);
  } catch (error) {
    log(`cannot link the container toolkit into node_modules: ${error.message}`);
  }
  const shadowed = shadowedToolkit(process.cwd(), TOOLKIT_DIR);
  if (shadowed) console.error(`paqvilo-container: warning: ${shadowed}`);
  const range = ephemeralRange();
  // Only commands that start runtimes need published ephemeral ports, and on the machine's own network nothing is published.
  const shared = hostNetwork();
  const serving = servesRuntimes(argv) && !shared;
  if (range === DEFAULT_EPHEMERAL_RANGE && serving)
    log(
      'the ephemeral port range is the kernel default, so the administration, apps and sign-in ports cannot be published; ' +
        'start the container with --sysctl net.ipv4.ip_local_port_range="8800 8899" and -p 127.0.0.1:8800-8899:8800-8899',
    );
  else if (range && serving) log(`ephemeral ports ${range.replace(' ', '-')}`);
  // On the machine's own network the runtimes' 127.0.0.1 is the machine's: nothing needs a relay, and one would publish
  // them on its network addresses.
  if (shared)
    log(
      'host network: open the runtimes on 127.0.0.1; nothing is relayed. Docker Desktop needs "Enable host networking" in its settings',
    );
  const relay = startLoopbackRelay({
    accept: portFilter(process.env.PAQVILO_CONTAINER_RELAY_PORTS),
    log,
    ...(shared ? { bindHosts: [] } : {}),
  });
  await relay.started;
  const endLease = await holdLease(process.cwd(), log);
  try {
    if (step.kind === 'demo') {
      const scaffold = await run('paqvilo', ['mirage', 'demo', '--scaffold', '--dir', step.demoDir]);
      if (scaffold !== 0) return scaffold;
      const config = path.join(step.demoDir, 'paqvilo.config.yml');
      return await run('paqvilo', ['mirage', 'serve', '--config', config, '--site', 'example', ...step.args]);
    }
    const code = await run(step.command, step.args);
    if (step.kind !== 'start' || code !== 0) return code;
    // Created exclusively and private: in the shared temporary folder an existing file or link is never written through.
    fs.writeFileSync(READY_FILE, `${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o600 });
    return await supervise(relay, step.args);
  } finally {
    // A runtime still listening ends with the container and leaves its records: the lease file must outlive it.
    const left = await relay.close();
    endLease(left.length === 0);
  }
}

// The image copies this folder without the toolkit's lense/entry-point.mjs; this is its check for a started script.
const started = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(ENTRYPOINT);
if (started) process.exitCode = await main(process.argv.slice(2));
