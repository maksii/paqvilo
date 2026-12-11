import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from '../../lense/entry-point.mjs';
import { endRecordedWindowsProcess, processIdentityAsync } from '../../lense/process-identity.mjs';
import { createMirageContext } from '../../mirage/api.mjs';

export const sampleRoot = fileURLToPath(new URL('.', import.meta.url));
const windows = process.platform === 'win32';
const secretVariable = 'IMPLICIT_GRANT_DATAVERSE_SECRET';

// Verify that we can own the configured port before starting Core Tools.
async function checkPort(endpoint) {
  const probe = net.createServer().listen(Number(endpoint.port), endpoint.hostname);
  await once(probe, 'listening');
  await new Promise((resolve) => probe.close(resolve));
}

async function startFunctions({ cwd, address, env, log }) {
  const command = process.env.IMPLICIT_GRANT_FUNC ?? (windows ? 'func.exe' : 'func');
  const child = spawn(command, ['start', '--address', address.hostname, '--port', address.port], {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
    exited: once(child, 'exit'),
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

async function waitForFunction(host, endpoint, origin) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (host.failure()) throw host.failure();
    try {
      const response = await fetch(endpoint, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
        redirect: 'error',
        signal: AbortSignal.timeout(1_000),
      });
      await response.body?.cancel();
      if (response.status === 204 && response.headers.get('access-control-allow-origin') === origin) return;
    } catch {
      // The trigger may not be indexed yet.
    }
    await delay(250);
  }
  throw new Error('Core Tools did not expose the contact-action trigger. Check its startup output and CORS settings.');
}

export async function startLocal({ stateFile, watch = true, log = (chunk) => process.stdout.write(chunk) } = {}) {
  const cwd = path.join(sampleRoot, 'functions');
  const settings = JSON.parse(await readFile(path.join(cwd, 'local.settings.example.json'), 'utf8')).Values;
  const address = new URL('http://127.0.0.1:7071');
  const endpoint = new URL('/api/contact-action', address).href;
  await checkPort(address);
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
    const node = process.env.IMPLICIT_GRANT_FUNCTIONS_NODE;
    host = await startFunctions({
      cwd,
      address,
      env: {
        ...process.env,
        ...settings,
        DATAVERSE_CLIENT_SECRET: secret,
        ...(node ? { languageWorkers__node__defaultExecutablePath: node } : {}),
      },
      log,
    });
    await waitForFunction(host, endpoint, simulator.url);
    return { simulator, endpoint, close, exited: host.exited };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  const demo = await startLocal();
  console.log(
    `\nPortal: ${demo.simulator.url}\nFunction: ${demo.endpoint}\nDataverse: ${demo.simulator.dataverse.origin}`,
  );
  console.log('Open the portal, sign in as a demo contact, then choose Open the guide. Press Ctrl+C to stop.');
  const stop = () => demo.close().catch((error) => console.error(error.message));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await demo.exited;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await demo.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
