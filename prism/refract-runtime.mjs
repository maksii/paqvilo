import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { prismError } from './state.mjs';

const EXECUTABLE = process.platform === 'win32' ? 'xrm-bridge.exe' : 'xrm-bridge';
const HOST_MARKER = 'XrmToolBox.Extensibility.dll';
// The renderer modules Prism serves from the selected Refract build, so the UI always matches its control contract.
export const REFRACT_KIT_FILES = Object.freeze(['live-controls.js', 'live-dialogs.js', 'live-affordances.js']);
const exists = (file) => fs.existsSync(file);

/**
 * Resolves a Refract build from `--refract` or PAQVILO_REFRACT. The folder is either a Refract checkout (its
 * `artifacts/refract` publish output and `artifacts/local-ui/host` staged host are used) or a publish output.
 * Returns the command to run, the host folder and the folder of the renderer kit.
 */
export function resolveRefract({ refract, host, env = process.env, cwd = process.cwd() } = {}) {
  const selected = refract ?? env.PAQVILO_REFRACT;
  if (!selected)
    throw prismError(
      'Prism needs a Refract build. Pass --refract DIR or set PAQVILO_REFRACT to a paqvilo-refract checkout or its publish folder.',
      'refract_not_configured',
      409,
    );
  const root = path.resolve(cwd, selected);
  if (!exists(root)) throw prismError(`Refract folder ${root} does not exist.`, 'refract_not_found', 404);
  const checkout = exists(path.join(root, 'Refract.slnx'));
  const bin = checkout ? path.join(root, 'artifacts', 'refract') : root;
  let command;
  if (exists(path.join(bin, EXECUTABLE))) command = [path.join(bin, EXECUTABLE)];
  else if (exists(path.join(bin, 'xrm-bridge.dll'))) command = ['dotnet', path.join(bin, 'xrm-bridge.dll')];
  else
    throw prismError(
      checkout
        ? `Refract is not published. In ${root} run: dotnet publish src/XrmToolBox.Bridge -c Release -o artifacts/refract`
        : `${bin} contains no xrm-bridge executable or xrm-bridge.dll.`,
      'refract_not_built',
      409,
    );
  const hostDirectory = path.resolve(
    cwd,
    host ??
      env.PAQVILO_REFRACT_HOST ??
      (checkout ? path.join(root, 'artifacts', 'local-ui', 'host') : path.join(bin, 'host')),
  );
  const kit = path.join(bin, 'wwwroot');
  return {
    root,
    bin,
    command,
    hostDirectory,
    hostStaged: exists(path.join(hostDirectory, HOST_MARKER)),
    kitDirectory: REFRACT_KIT_FILES.every((file) => exists(path.join(kit, file))) ? kit : null,
  };
}

// The daemon gets what a .NET process, a browser sign-in and outbound proxies need, not Prism's whole environment:
// Prism resolves connection secrets itself, so upstream secrets never reach Refract or the original tools.
const INHERITED = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'BROWSER',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  // Refract's machine policy and catalogue choice stay in force; its data, host and endpoint come from Prism.
  'XRM_BRIDGE_MACHINE_POLICY',
  'XRM_BRIDGE_CATALOG',
  'XRM_BRIDGE_REPOSITORIES',
]);
const INHERITED_PREFIXES = ['LC_', 'XDG_', 'DOTNET_', 'NUGET_'];
function daemonEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => {
      const upper = name.toUpperCase();
      return INHERITED.has(upper) || INHERITED_PREFIXES.some((prefix) => upper.startsWith(prefix));
    }),
  );
}

async function readReady(file) {
  try {
    const ready = JSON.parse(await fsp.readFile(file, 'utf8'));
    const endpoint = new URL(ready.endpoint);
    // Refract binds 127.0.0.1 only; anything else in the readiness file is not the daemon Prism started.
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.pathname !== '/') return null;
    return { endpoint: endpoint.origin, pid: ready.pid };
  } catch {
    return null;
  }
}

/**
 * Starts an API-only Refract daemon on an ephemeral loopback port and waits until it reports its status. `env` is
 * added to Prism's environment for the daemon (the token broker key). Returns the endpoint, the status document and
 * `stop()`, which ends the daemon and waits for it to exit. The daemon runs while its standard input is open, so it also
 * ends, after closing its tool sessions, when Prism itself ends in any way; Windows has no SIGTERM to ask for that.
 */
const exitReason = (exited) => exited.error?.message ?? `code ${exited.code ?? exited.signal}`;

export async function startRefract({ refract, data, run, logs, env = {}, timeoutMs = 90_000, signal } = {}) {
  await Promise.all([data, run, logs].map((folder) => fsp.mkdir(folder, { recursive: true, mode: 0o700 })));
  // Refract refuses an existing readiness file, so every start names a new one.
  const readyFile = path.join(run, `refract-ready-${randomUUID()}.json`);
  const log = fs.openSync(path.join(logs, 'refract.log'), 'a', 0o600);
  const [program, ...prefix] = refract.command;
  // --no-message-auto-start: a tool's message never opens another tool, so every original package Prism runs has passed
  // its consent gate.
  const args = [
    ...prefix,
    '--data',
    data,
    '--host',
    refract.hostDirectory,
    'serve',
    '--api-only',
    '--stop-with-stdin',
    '--no-message-auto-start',
    '--port',
    '0',
  ];
  const child = spawn(program, [...args, '--ready-file', readyFile], {
    env: {
      ...daemonEnvironment(process.env),
      // Plugin Registration may inspect every assembly the person selects; Refract reads it in an isolated process.
      XRM_BRIDGE_PRT_TRUSTED_FIXTURE_SHA256: '*',
      // Refract's API has no sign-in of its own: the container relay (docker/loopback-relay.mjs) leaves it out.
      PAQVILO_CONTAINER_RELAY: 'off',
      ...env,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    },
    stdio: ['pipe', log, log],
    // Detached, so neither a terminal interrupt nor (on Windows) the end of Prism ends the daemon before its clean-up.
    detached: true,
  });
  fs.closeSync(log);
  child.stdin.on('error', () => {}); // a daemon that has already exited
  let exited = null;
  const exit = new Promise((resolve) => {
    const settle = (outcome) => {
      exited = outcome;
      resolve(outcome);
    };
    child.once('exit', (code, exitSignal) => settle({ code, signal: exitSignal }));
    child.once('error', (error) => settle({ error }));
  });
  const stop = async () => {
    if (!exited) {
      child.stdin.end();
      const outcome = await Promise.race([exit, delay(10_000, null, { ref: false })]);
      if (!outcome) {
        child.kill('SIGKILL');
        await exit;
      }
    }
    await fsp.rm(readyFile, { force: true });
  };
  try {
    const deadline = Date.now() + timeoutMs;
    let ready = null;
    let status = null;
    while (!status) {
      signal?.throwIfAborted();
      if (exited)
        throw prismError(
          `Refract exited before it was ready (${exitReason(exited)}). See ${path.join(logs, 'refract.log')}.`,
          'refract_start_failed',
          502,
        );
      if (Date.now() > deadline)
        throw prismError(
          `Refract did not report readiness within ${timeoutMs / 1000} s.`,
          'refract_start_timeout',
          504,
        );
      ready ??= await readReady(readyFile);
      if (ready && ready.pid === child.pid) {
        status = await fetch(`${ready.endpoint}/api/v1/status`, { signal: AbortSignal.timeout(5_000) })
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null);
      }
      if (!status) await delay(100);
    }
    return { endpoint: ready.endpoint, pid: child.pid, status, stop, exited: exit };
  } catch (error) {
    await stop();
    throw error;
  }
}
