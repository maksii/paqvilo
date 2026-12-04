#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseOptions } from '../lense/cli-options.mjs';
import { failureDocument } from '../lense/cli-envelope.mjs';
import { endRecordedWindowsProcess, isAlive, processIdentity } from '../lense/process-identity.mjs';
import { detectContainer } from '../mirage/lib/runtime-identity.mjs';

const PRISM_HELP = `Usage: paqvilo prism <command> [options]

Run original XrmToolBox tools through Paqvilo Refract against Mirage and online organizations.

  dev          Start Prism and the Refract daemon it owns; Ctrl+C stops both.
  status       Show the Prism instance started from this state folder.
  stop         Stop that instance.
  doctor       Check the selected Refract build without starting it.
  connections  List stored connections (credential sources only, never secrets).
  pptb         Write a Power Platform ToolBox tool package for one featured tool (--tool, --out).

Options:
  --refract DIR       Refract checkout or publish folder (default: PAQVILO_REFRACT)
  --refract-host DIR  Staged XrmToolBox host folder (default: PAQVILO_REFRACT_HOST, else the checkout's artifacts/local-ui/host)
  --state DIR         Prism state folder (default: ./.paqvilo/prism)
  --port N            Loopback port for dev (default 8797 when free, else any free port; 0 always picks one)
  --mirage-dir DIR    Also discover Mirage runtimes started from DIR (repeatable; default: the working directory)
  --open              Open Prism in your system browser (dev)
  --tool ID           Featured tool for pptb, for example fetchxml-builder
  --out DIR           Folder pptb writes the package to
  --json              Print one JSON document
`;

const OPTIONS = {
  refract: { type: 'string' },
  'refract-host': { type: 'string' },
  state: { type: 'string' },
  port: { type: 'string' },
  'mirage-dir': { type: 'string', multiple: true },
  open: { type: 'boolean' },
  tool: { type: 'string' },
  out: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};
const COMMAND_OPTIONS = {
  dev: ['refract', 'refract-host', 'state', 'port', 'mirage-dir', 'open', 'json'],
  status: ['state', 'json'],
  stop: ['state', 'json'],
  doctor: ['refract', 'refract-host', 'json'],
  connections: ['state', 'json'],
  pptb: ['refract', 'refract-host', 'tool', 'out', 'json'],
};

const fail = (message, code = 'invalid_argument') => Object.assign(new Error(message), { code });
const print = (json, value, text) =>
  console.log(json ? JSON.stringify({ schemaVersion: 1, ok: true, ...value }) : text);

// A recorded PID names the recorded process only while its start identity is unchanged (lense/process-identity.mjs).
const sameProcess = (pid, identity) =>
  Number.isInteger(pid) && isAlive(pid) && identity != null && processIdentity(pid) === identity;

// A stable address keeps the browser's per-site state (default connection, theme, tool settings) across runs.
const PREFERRED_PORT = 8797;
async function freePort(port) {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** The preferred port when it is free, otherwise any free port. */
const defaultPort = async () => ((await freePort(PREFERRED_PORT)) ? PREFERRED_PORT : 0);

function stopMessage(session) {
  if (!session) return 'Prism is not running.';
  return isAlive(session.pid) ? `Prism (pid ${session.pid}) is still stopping.` : `Stopped Prism (pid ${session.pid}).`;
}

async function runningSession(paths) {
  const { readJson } = await import('./state.mjs');
  const session = await readJson(paths.session, null);
  return session && sameProcess(session.pid, session.identity) ? session : null;
}

async function waitForExit(pid, milliseconds) {
  for (let waited = 0; waited < milliseconds && isAlive(pid); waited += 100) await delay(100);
}

// The Refract daemon of a Prism that was killed outright ends by itself; one that does not would hold its data folder.
async function stopOrphanedDaemon(paths) {
  const { readJson } = await import('./state.mjs');
  const session = await readJson(paths.session, null);
  if (!session || sameProcess(session.pid, session.identity)) return;
  if (!sameProcess(session.refractPid, session.refractIdentity)) return;
  await waitForExit(session.refractPid, 10_000);
  if (sameProcess(session.refractPid, session.refractIdentity)) process.kill(session.refractPid, 'SIGKILL');
}

// SIGHUP is a closed terminal (on Windows a closed console window), SIGBREAK is Ctrl+Break.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];

async function dev(values, paths) {
  if (detectContainer()?.image)
    throw fail(
      'Run Prism on the host to keep Refract private. The Paqvilo Docker image relays loopback listeners.',
      'prism_container_not_supported',
    );
  const [{ resolveRefract }, { startPrism }, { openSetupUrl }] = await Promise.all([
    import('./refract-runtime.mjs'),
    import('./server.mjs'),
    import('../lense/commands/setup.mjs'),
  ]);
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
    throw fail('--port must be an integer between 0 and 65535.');
  if (await runningSession(paths)) throw fail(`Prism already runs from ${paths.root}. Stop it first.`, 'prism_running');
  await stopOrphanedDaemon(paths);
  const refract = resolveRefract({ refract: values.refract, host: values['refract-host'] });
  if (!refract.hostStaged && !values.json)
    console.error(
      `prism: no staged XrmToolBox host in ${refract.hostDirectory}; tool sessions will fail until it is staged.`,
    );
  // Signals end the run from the start: an interrupt while Refract is still starting stops the daemon too.
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const starting = new AbortController();
  const interrupt = (signal) => {
    starting.abort();
    stop(signal);
  };
  for (const name of STOP_SIGNALS) process.once(name, interrupt);
  const ignoreSignals = () => STOP_SIGNALS.forEach((name) => process.off(name, interrupt));
  let prism;
  try {
    prism = await startPrism({
      paths,
      refract,
      port: values.port === undefined ? await defaultPort() : Number(values.port),
      directories: [process.cwd(), ...(values['mirage-dir'] ?? [])],
      log: (line) => !values.json && console.error(`prism: ${line}`),
      signal: starting.signal,
    });
  } catch (error) {
    ignoreSignals();
    if (starting.signal.aborted) return 130;
    throw error;
  }
  void prism.daemonExit.then(() => stop('refract-exited'));
  void prism.stopRequested.then(() => stop('requested'));
  try {
    print(
      values.json,
      { url: prism.url, refract: { pid: prism.refract.pid, runtime: prism.refract.status.runtime }, state: paths.root },
      `prism       ${prism.url}\nrefract     ${prism.refract.status.runtime} ${prism.refract.status.platform} (pid ${prism.refract.pid})\nCtrl+C stops Prism and its Refract daemon.`,
    );
    if (values.open) openSetupUrl(prism.url);
    const reason = await stopped;
    if (reason === 'refract-exited') {
      console.error('prism: the Refract daemon exited; stopping Prism.');
      return 1;
    }
  } finally {
    ignoreSignals();
    await prism.close();
  }
  return 0;
}

async function status(values, paths) {
  const session = await runningSession(paths);
  if (!session) {
    print(values.json, { running: false, state: paths.root }, `No Prism instance runs from ${paths.root}.`);
    return 0;
  }
  print(
    values.json,
    { running: true, ...session, state: paths.root },
    `prism       ${session.url} (pid ${session.pid})`,
  );
  return 0;
}

// Asks the running Prism to stop, signed in with the address it recorded for this user.
async function requestStop({ url }) {
  const { origin } = new URL(url);
  const signal = AbortSignal.timeout(10_000);
  const signIn = await fetch(url, { redirect: 'manual', signal });
  const headers = { cookie: signIn.headers.get('set-cookie')?.split(';')[0] ?? '', origin };
  const { csrf } = await (await fetch(`${origin}/api/prism/status`, { headers, signal })).json();
  const response = await fetch(`${origin}/api/prism/stop`, {
    method: 'POST',
    headers: { ...headers, 'x-paqvilo-prism-csrf': csrf },
    signal,
  });
  if (!response.ok) throw new Error(`Prism answered HTTP ${response.status}.`);
}

async function stop(values, paths) {
  const session = await runningSession(paths);
  if (session) {
    try {
      await requestStop(session);
    } catch {
      // A Prism that is already stopping refuses requests; one that cannot answer is ended, and its daemon with it.
      await waitForExit(session.pid, 10_000);
      if (process.platform === 'win32') await endRecordedWindowsProcess(session.pid, session.identity);
      else if (sameProcess(session.pid, session.identity)) process.kill(session.pid, 'SIGTERM');
    }
    // Prism stops its Refract daemon on the way out; wait for that so a following start finds a clean state.
    await waitForExit(session.pid, 30_000);
  }
  print(values.json, { stopped: Boolean(session) }, stopMessage(session));
  return 0;
}

async function doctor(values) {
  const { resolveRefract } = await import('./refract-runtime.mjs');
  const refract = resolveRefract({ refract: values.refract, host: values['refract-host'] });
  const [program, ...prefix] = refract.command;
  const output = await new Promise((resolve, reject) => {
    const child = spawn(program, [...prefix, '--host', refract.hostDirectory, '--json', 'doctor'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let text = '';
    child.stdout.on('data', (chunk) => (text += chunk));
    child.on('error', reject);
    child.on('exit', () => resolve(text));
  });
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    throw fail('Refract doctor did not print JSON.', 'refract_doctor_failed');
  }
  const result = report.result ?? {};
  const facts = {
    refract: refract.root,
    command: refract.command,
    hostDirectory: refract.hostDirectory,
    hostStaged: refract.hostStaged,
    kit: Boolean(refract.kitDirectory),
    runtime: result.runtime ?? null,
    platform: result.platform ?? null,
    originalHostAvailable: result.originalHostAvailable ?? false,
    legacyConcreteClientMatched: result.stagedHostAbi?.legacyConcreteClientMatched ?? false,
    capabilities: result.capabilities ?? null,
  };
  const ready = report.ok && facts.originalHostAvailable && facts.kit;
  print(
    values.json,
    { ready, ...facts },
    [
      `refract     ${facts.refract}`,
      `runtime     ${facts.runtime ?? 'unknown'} ${facts.platform ?? ''}`,
      `host        ${facts.hostDirectory} (${facts.originalHostAvailable ? 'staged' : 'missing'})`,
      `renderer    ${facts.kit ? 'available' : 'missing (publish Refract with its wwwroot)'}`,
      ready ? 'Prism can run original tools with this build.' : 'Prism cannot run original tools with this build yet.',
    ].join('\n'),
  );
  return ready ? 0 : 1;
}

async function connections(values, paths) {
  const { ConnectionStore } = await import('./connections.mjs');
  const list = await new ConnectionStore(paths.connections).list();
  print(
    values.json,
    { connections: list },
    list.length
      ? list
          .map((item) => `${item.name.padEnd(28)} ${item.environment.padEnd(6)} ${item.url}  (${item.auth.type})`)
          .join('\n')
      : 'No connections. Add one in Prism (paqvilo prism dev).',
  );
  return 0;
}

async function pptb(values) {
  if (!values.tool || !values.out) throw fail('prism pptb needs --tool ID and --out DIR.');
  const [{ resolveRefract }, { writePptbPackage }, fs] = await Promise.all([
    import('./refract-runtime.mjs'),
    import('./pptb-package.mjs'),
    import('node:fs/promises'),
  ]);
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const refract = resolveRefract({ refract: values.refract, host: values['refract-host'] });
  const written = await writePptbPackage({ toolId: values.tool, out: values.out, refract, version });
  print(
    values.json,
    { package: written.root, tool: written.tool },
    `pptb        ${written.root}\nThe package declares the Refract worker; see docs/prism.md#pptb-packages before installing it in PPTB.`,
  );
  return 0;
}

const COMMANDS = { dev, status, stop, doctor, connections, pptb };

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['--help', '-h', 'help'].includes(command)) {
    console.log(PRISM_HELP);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command))
    throw fail(
      `Unknown prism command ${JSON.stringify(command)}. Choose ${Object.keys(COMMANDS).join(', ')}.`,
      'unknown_command',
    );
  const { values, positionals } = parseOptions({ args, options: OPTIONS, allowPositionals: true });
  if (values.help) {
    console.log(PRISM_HELP);
    return 0;
  }
  if (positionals.length) throw fail(`prism ${command} takes no positional arguments.`);
  for (const key of Object.keys(values))
    if (key !== 'help' && !COMMAND_OPTIONS[command].includes(key))
      throw fail(`--${key} does not apply to prism ${command}.`, 'unsupported_option');
  const { prismPaths } = await import('./state.mjs');
  return COMMANDS[command](values, prismPaths({ state: values.state }));
}

try {
  process.exitCode = await main();
} catch (error) {
  const args = process.argv.slice(2);
  if (args.includes('--json'))
    console.log(
      JSON.stringify(failureDocument(error, { command: `prism ${args[0] ?? ''}`.trim(), phase: 'execution' })),
    );
  else console.error(`paqvilo prism: ${error.message.replace(/[\r\n]+/g, ' ')}`);
  process.exitCode = 1;
}
