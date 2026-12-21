import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isEntryPoint } from '../../lense/entry-point.mjs';
import { endRecordedWindowsProcess, processIdentityAsync } from '../../lense/process-identity.mjs';
import { dependencyReadiness } from '../../scripts/ensure-dependencies.mjs';

export const sampleRoot = fileURLToPath(new URL('.', import.meta.url));
const toolkitRoot = fileURLToPath(new URL('../..', import.meta.url));
const functionsRoot = path.join(sampleRoot, 'functions');
const windows = process.platform === 'win32';
const secretVariable = 'IMPLICIT_GRANT_DATAVERSE_SECRET';
const exec = promisify(execFile);
const functionAddress = new URL('http://127.0.0.1:7071');
const endpoint = new URL('/api/contact-action', functionAddress).href;

function plainFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function coreToolsExecutable() {
  const override = process.env.IMPLICIT_GRANT_FUNC;
  if (override) return override;
  if (!windows) return 'func';
  // npm on Windows puts func.cmd on PATH. Resolve its native sibling without running a shell shim.
  for (const entry of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const directory = entry.replace(/^"|"$/g, '');
    const native = path.join(directory, 'func.exe');
    if (plainFile(native)) return native;
    const modules =
      path.basename(directory) === '.bin' ? path.dirname(directory) : path.join(directory, 'node_modules');
    const npmInstall = path.join(modules, 'azure-functions-core-tools', 'bin', 'func.exe');
    if (plainFile(npmInstall)) return npmInstall;
  }
  return 'func.exe';
}

async function version(command, hint, signal) {
  try {
    const { stdout } = await exec(command, ['--version'], { signal, timeout: 10_000, windowsHide: true });
    const release = /^v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/m.exec(stdout)?.[1];
    if (release) return release;
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(hint, { cause: error });
  }
  throw new Error(hint);
}

async function checkTooling(signal) {
  const command = coreToolsExecutable();
  const node = process.env.IMPLICIT_GRANT_FUNCTIONS_NODE || (windows ? 'node.exe' : 'node');
  const coreHint = 'Install Azure Functions Core Tools v4 or set IMPLICIT_GRANT_FUNC to its native executable.';
  const nodeHint = 'Install Node.js 22 or 24 for the Function and set IMPLICIT_GRANT_FUNCTIONS_NODE to its executable.';
  const [coreVersion, nodeVersion] = await Promise.all([
    version(command, coreHint, signal),
    version(node, nodeHint, signal),
  ]);
  if (!coreVersion.startsWith('4.')) throw new Error(`Core Tools ${coreVersion} is installed. ${coreHint}`);
  const major = Number(nodeVersion.split('.')[0]);
  if (![22, 24].includes(major) && !(major === 26 && process.platform === 'linux')) {
    throw new Error(`The Function would use Node.js ${nodeVersion}. ${nodeHint}`);
  }
  return { command, node, coreVersion, nodeVersion };
}

// Preflight checks that the fixed demo origins are available before opening any runtime.
async function checkPort(name, address) {
  const probe = net.createServer().listen(Number(address.port), address.hostname);
  try {
    await once(probe, 'listening');
    await new Promise((resolve) => probe.close(resolve));
  } catch (error) {
    const reason = error.code === 'EADDRINUSE' ? 'is already in use' : `could not be bound (${error.code})`;
    throw new Error(`${name} at ${address.origin} ${reason}. Free that port before starting the demo.`, {
      cause: error,
    });
  }
}

function checkDependencies() {
  const toolkit = dependencyReadiness(toolkitRoot);
  if (!toolkit.ready) throw new Error(toolkit.reason);
  const functions = dependencyReadiness(functionsRoot);
  const install = 'Run npm --prefix examples/implicit-grant/functions ci.';
  if (!functions.ready) throw new Error(`Function dependencies are missing or out of date. ${install}`);
  const require = createRequire(path.join(functionsRoot, 'package.json'));
  for (const dependency of functions.dependencies) {
    try {
      require.resolve(dependency);
    } catch {
      throw new Error(`Function dependency ${dependency} is missing. ${install}`);
    }
  }
}

async function checkLocal(signal) {
  const settings = JSON.parse(await readFile(path.join(functionsRoot, 'local.settings.example.json'), 'utf8')).Values;
  checkDependencies();
  const checks = await Promise.allSettled([
    checkTooling(signal),
    checkPort('Azure Function', functionAddress),
    checkPort('Mirage portal', new URL(settings.PORTAL_ORIGIN)),
    checkPort('Dataverse API', new URL(settings.DATAVERSE_ORIGIN)),
  ]);
  const errors = checks.flatMap((check) => (check.status === 'rejected' ? [check.reason.message] : []));
  if (errors.length) throw new Error(errors.join('\n'));
  return { settings, ...checks[0].value };
}

async function startFunctions({ command, env, log }) {
  const child = spawn(command, ['start', '--address', functionAddress.hostname, '--port', functionAddress.port], {
    cwd: functionsRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  let failure;
  child.on('error', (error) => {
    failure = error;
  });
  await once(child, 'spawn').catch((error) => {
    throw new Error('Install Azure Functions Core Tools v4 or set IMPLICIT_GRANT_FUNC to the func executable.', {
      cause: error,
    });
  });
  const identity = windows ? await processIdentityAsync(child.pid) : null;
  let stopping;
  return {
    failure: () => {
      const status = child.exitCode ?? child.signalCode;
      return failure ?? (status === null ? null : new Error(`Core Tools exited (${status}).`));
    },
    exited,
    close: () => (stopping ??= stopChild(child, identity)),
  };
}

async function stopChild(child, identity) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  if (windows) {
    const result = await endRecordedWindowsProcess(child.pid, identity, { tree: true });
    if (!['ended', 'gone'].includes(result)) child.kill();
  } else {
    child.kill('SIGTERM');
  }
  await exit;
}

async function waitForFunction(host, origin, signal) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const failure = host.failure();
    if (failure) throw failure;
    const timeout = AbortSignal.timeout(1_000);
    try {
      const response = await fetch(endpoint, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization, content-type',
        },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      await response.body?.cancel();
      if (response.status === 204 && response.headers.get('access-control-allow-origin') === origin) break;
    } catch {
      // The trigger may not be indexed yet.
    }
    await delay(250, undefined, { signal });
  }
  if (Date.now() >= deadline) {
    throw new Error(
      `The contact-action trigger did not allow ${origin}. Check the Core Tools output and local CORS settings.`,
    );
  }
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const result = await response.json().catch(() => null);
  if (
    response.status !== 401 ||
    result?.code !== 'invalid_token' ||
    response.headers.get('access-control-allow-origin') !== origin
  ) {
    throw new Error(
      `The contact-action trigger returned HTTP ${response.status} during startup. Check the Function log for its configuration error.`,
    );
  }
}

function workerEnvironment(settings, secret, node) {
  const configured = new Set([
    ...Object.keys(settings),
    'APPLICATIONINSIGHTS_AUTHENTICATION_STRING',
    'APPLICATIONINSIGHTS_CONNECTION_STRING',
    'APPINSIGHTS_INSTRUMENTATIONKEY',
    'DATAVERSE_MANAGED_IDENTITY',
    'IDENTITY_ENDPOINT',
    'IDENTITY_HEADER',
    'PORTAL_PUBLIC_KEY_PEM',
    'LANGUAGEWORKERS__NODE__DEFAULTEXECUTABLEPATH',
  ]);
  const hostedStorage = /^AZUREWEBJOBS(?:STORAGE(?:__|$)|SECRETSTORAGE)/i;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !configured.has(name.toUpperCase()) && !hostedStorage.test(name)),
  );
  return {
    ...inherited,
    ...settings,
    DATAVERSE_CLIENT_SECRET: secret,
    languageWorkers__node__defaultExecutablePath: node,
  };
}

export async function startLocal({
  stateFile,
  watch = true,
  log = (chunk) => process.stdout.write(chunk),
  signal,
} = {}) {
  const { settings, command, node } = await checkLocal(signal);
  const { createMirageContext } = await import('../../mirage/api.mjs');
  signal?.throwIfAborted();
  const previous = process.env[secretVariable];
  const secret = previous || randomBytes(32).toString('base64url');
  process.env[secretVariable] = secret;
  let simulator;
  try {
    const context = await createMirageContext({
      config: path.join(sampleRoot, 'paqvilo.config.yml'),
      site: 'implicit-grant',
    });
    const state = stateFile ?? (previous ? path.join(sampleRoot, '.paqvilo', 'local', 'guide-state.json') : null);
    if (state) await mkdir(path.dirname(state), { recursive: true });
    simulator = await context.createSimulator({
      port: Number(new URL(settings.PORTAL_ORIGIN).port),
      preset: 'implicit-grant-demo',
      presetMode: 'bootstrap',
      stateFile: state,
      watch,
    });
  } finally {
    if (previous === undefined) delete process.env[secretVariable];
    else process.env[secretVariable] = previous;
  }

  let host;
  let closing;
  const closeOwned = async () => {
    try {
      await host?.close();
    } finally {
      await simulator.close();
    }
  };
  const close = () => (closing ??= closeOwned());
  try {
    if (simulator.url !== settings.PORTAL_ORIGIN || simulator.dataverse?.origin !== settings.DATAVERSE_ORIGIN) {
      throw new Error('The sample needs Mirage on port 8788 and its Dataverse API on port 8789.');
    }
    signal?.throwIfAborted();
    host = await startFunctions({
      command,
      env: workerEnvironment(settings, secret, node),
      log,
    });
    await waitForFunction(host, simulator.url, signal);
    return { simulator, endpoint, close, exited: host.exited };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log(
      'Usage: node examples/implicit-grant/run-local.mjs [--check]\n--check  Check tools, dependencies and ports without starting the demo.',
    );
    return;
  }
  const controller = new AbortController();
  let demo;
  const stop = () => {
    controller.abort();
    void demo?.close().catch(() => {});
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (values.check) {
      const { settings, coreVersion, nodeVersion } = await checkLocal(controller.signal);
      console.log(
        `Ready: Azure Functions Core Tools ${coreVersion}, Function Node.js ${nodeVersion}, and locked dependencies.`,
      );
      console.log(`Available: ${settings.PORTAL_ORIGIN}, ${functionAddress.origin}, ${settings.DATAVERSE_ORIGIN}.`);
      return;
    }
    demo = await startLocal({ signal: controller.signal });
    console.log(
      `\nPortal: ${demo.simulator.url}\nFunction: ${demo.endpoint}\nDataverse: ${demo.simulator.dataverse.origin}`,
    );
    console.log('Open the portal, sign in as a demo contact, then choose Open the guide. Press Ctrl+C to stop.');
    const code = await demo.exited;
    if (!controller.signal.aborted) throw new Error(`Azure Functions Core Tools exited (${code ?? 'signal'}).`);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await demo?.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
