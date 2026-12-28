#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseOptions } from '../lense/cli-options.mjs';
import { failureDocument } from '../lense/cli-envelope.mjs';
import { endRecordedWindowsProcess, isAlive, lockHost, processIdentity } from '../lense/process-identity.mjs';
import { errorDetails, helpText, jsonRequested, reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { endOnLostReader, onShutdownSignals, shutdownSignalCounter } from '../lense/signal-forwarding.mjs';
import { PRISM_COMMAND_OPTIONS, PRISM_OPTIONS, prismHelp } from './cli-options.mjs';

endOnLostReader();

const fail = (message, code = 'invalid_argument') => Object.assign(new Error(message), { code });
const print = (json, value, text) => console.log(json ? JSON.stringify(reportResult(value)) : text);

// A recorded PID names the recorded process only while its start identity is unchanged (lense/process-identity.mjs).
const sameProcess = (pid, identity) =>
  Number.isInteger(pid) && isAlive(pid) && identity != null && processIdentity(pid) === identity;

// A stable address keeps the browser's per-site state (default connection, theme, tool settings) across runs.
const PREFERRED_PORT = 8797;
const HOST_MISMATCH = 'Stage the XrmToolBox connector and SDK versions required by this Refract build.';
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

async function runningSession(paths) {
  const { readJson } = await import('./state.mjs');
  const session = await readJson(paths.session, null);
  return session && (!session.host || session.host === lockHost()) && sameProcess(session.pid, session.identity)
    ? session
    : null;
}

async function waitForExit(pid, milliseconds) {
  for (let waited = 0; waited < milliseconds && isAlive(pid); waited += 100) await delay(100);
}

// The Refract daemon of a Prism that was killed outright ends by itself; one that does not would hold its data folder.
async function stopOrphanedDaemon(paths) {
  const { readJson } = await import('./state.mjs');
  const session = await readJson(paths.session, null);
  if (!session || (session.host && session.host !== lockHost()) || sameProcess(session.pid, session.identity)) return;
  if (!sameProcess(session.refractPid, session.refractIdentity)) return;
  await waitForExit(session.refractPid, 10_000);
  if (!sameProcess(session.refractPid, session.refractIdentity)) return;
  if (process.platform === 'win32') await endRecordedWindowsProcess(session.refractPid, session.refractIdentity);
  else process.kill(session.refractPid, 'SIGKILL');
  await waitForExit(session.refractPid, 10_000);
  if (sameProcess(session.refractPid, session.refractIdentity))
    throw fail('The previous Refract daemon has not exited.', 'refract_stop_failed');
}

async function dev(values, paths) {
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
  if (!refract.kitDirectory) throw fail('Publish Refract with its complete wwwroot renderer kit.', 'refract_not_built');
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
  const ignoreSignals = onShutdownSignals(shutdownSignalCounter({ onFirst: interrupt }));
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
    if (!values.json && refract.hostStaged && !prism.refract.status.stagedHostAbi?.legacyConcreteClientMatched)
      console.error(`prism: ${HOST_MISMATCH}`);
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
    await prism.close().finally(ignoreSignals);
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

async function stop(values, paths) {
  const session = await runningSession(paths);
  if (session) {
    // Prism sees this file and stops its Refract daemon on the way out, so a following start finds a clean state.
    const { writeJson } = await import('./state.mjs');
    await writeJson(paths.stop, session.startedAt);
    await waitForExit(session.pid, 30_000);
    // One that does not answer is ended, and its daemon with it.
    if (sameProcess(session.pid, session.identity)) {
      if (process.platform === 'win32') await endRecordedWindowsProcess(session.pid, session.identity);
      else process.kill(session.pid, 'SIGTERM');
      await waitForExit(session.pid, 10_000);
      if (sameProcess(session.pid, session.identity))
        throw fail(`Prism (pid ${session.pid}) is still stopping.`, 'prism_stop_failed');
    }
    await stopOrphanedDaemon(paths);
  }
  print(
    values.json,
    { stopped: Boolean(session) },
    session ? `Stopped Prism (pid ${session.pid}).` : 'Prism is not running.',
  );
  return 0;
}

async function doctor(values) {
  const { checkRefractIdentity, daemonEnvironment, resolveRefract, refractLaunchError } =
    await import('./refract-runtime.mjs');
  const refract = resolveRefract({ refract: values.refract, host: values['refract-host'] });
  const [program, ...prefix] = refract.command;
  const { output, code } = await new Promise((resolve, reject) => {
    const child = spawn(program, [...prefix, '--host', refract.hostDirectory, '--json', 'doctor'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: daemonEnvironment(process.env),
      windowsHide: true,
    });
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (text += chunk));
    child.on('error', (error) => reject(refractLaunchError(program, error)));
    child.on('close', (code) => resolve({ output: text, code }));
  });
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    throw fail('Refract doctor did not print JSON.', 'refract_doctor_failed');
  }
  if (code !== 0 || report?.ok !== true || !report.result) {
    const error = report?.errors?.[0];
    throw fail(error?.message ?? 'Refract doctor failed.', error?.code ?? 'refract_doctor_failed');
  }
  const result = report.result;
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
  let issue;
  try {
    checkRefractIdentity(result);
    if (!facts.kit) throw fail('Publish Refract with its complete wwwroot renderer kit.', 'refract_not_built');
    if (!facts.originalHostAvailable)
      throw fail('Stage the XrmToolBox host before running tools.', 'refract_host_missing');
    if (!facts.legacyConcreteClientMatched) throw fail(HOST_MISMATCH, 'refract_host_incompatible');
  } catch (error) {
    issue = errorDetails(error);
  }
  const ready = !issue;
  print(
    values.json,
    { ok: ready, ready, ...facts, error: issue },
    [
      `refract     ${facts.refract}`,
      `runtime     ${facts.runtime ?? 'unknown'} ${facts.platform ?? ''}`,
      `host        ${facts.hostDirectory} (${facts.originalHostAvailable ? 'staged' : 'missing'})`,
      `renderer    ${facts.kit ? 'available' : 'missing (publish Refract with its wwwroot)'}`,
      ready ? 'Prism can run original tools with this build.' : issue.message,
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
let phase = 'arguments';

async function main() {
  const args = process.argv.slice(2);
  const [first] = args;
  const overview = !first || first.startsWith('-') || first === 'help';
  const command = overview ? undefined : first;
  if (command && !Object.hasOwn(COMMANDS, command))
    throw unknownNameError(
      `Unknown prism command ${JSON.stringify(command)}. Choose ${Object.keys(COMMANDS).join(', ')}.`,
      {
        kind: 'command',
        name: command,
        names: Object.keys(COMMANDS),
        code: 'unknown_command',
        next: ' Run paqvilo prism --help for options.',
      },
    );
  const allowed = command ? PRISM_COMMAND_OPTIONS[command] : ['json'];
  const { values } = parseOptions(
    { args: overview && first !== 'help' ? args : args.slice(1), options: PRISM_OPTIONS },
    { accepted: () => allowed },
  );
  for (const key of Object.keys(values))
    if (key !== 'help' && !allowed.includes(key))
      throw fail(`--${key} does not apply to prism ${command ?? 'help'}.`, 'unsupported_option');
  if (overview || values.help) {
    console.log(helpText(prismHelp(command), values.json));
    return 0;
  }
  phase = 'execution';
  const { prismPaths } = await import('./state.mjs');
  return COMMANDS[command](values, prismPaths({ state: values.state }));
}

try {
  process.exitCode = await main();
} catch (error) {
  const args = process.argv.slice(2);
  if (jsonRequested(args))
    console.log(JSON.stringify(failureDocument(error, { command: `prism ${args[0] ?? ''}`.trim(), phase })));
  else console.error(`paqvilo prism: ${error.message.replace(/[\r\n]+/g, ' ')}`);
  process.exitCode = 1;
}
