// Smoke test of a built Paqvilo image (docs/docker.md): metadata, users, the demo through published ports, the
// healthcheck, the bundled browser and a clean stop. Built-in modules only, so CI runs it without installing packages.
import { isEntryPoint } from '../lense/entry-point.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const usage = `Usage: node scripts/docker-smoke.mjs --image <reference> [--variant browser|slim|msedge] [--version <x.y.z>]
                                     [--revision <commit>] [--port 8787] [--range 8800-8899]
Runs the image's demo with the compose file's hardening (no capabilities, no new privileges) on 127.0.0.1:<port> and
the range (pick free ones when other runtimes hold the defaults), and checks what docs/docker.md promises. --version defaults to package.json's; --revision is the commit the
image was built from (its identity names it). Uses the docker CLI and removes its container.`;

export function parseArguments(argv) {
  const options = { variant: 'browser', port: '8787', range: '8800-8899' };
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    if (name === '--help' || name === '-h') return { help: true };
    const value = argv[++index];
    if (!['--image', '--variant', '--version', '--revision', '--port', '--range'].includes(name) || value === undefined)
      throw new Error(`Unknown or incomplete option ${name}; see --help.`);
    options[name.slice(2)] = value;
  }
  if (!options.image) throw new Error('--image is required; see --help.');
  if (!['browser', 'slim', 'msedge'].includes(options.variant)) throw new Error(`Unknown variant ${options.variant}.`);
  if (!/^\d+-\d+$/.test(options.range)) throw new Error('--range must look like 8800-8899.');
  if (!/^\d{1,5}$/.test(options.port) || Number(options.port) < 1 || Number(options.port) > 65535)
    throw new Error('--port must be a port from 1 to 65535.');
  if (options.revision !== undefined && !/^[0-9a-f]{7,64}$/.test(options.revision))
    throw new Error('--revision must be a hexadecimal commit.');
  return options;
}

function docker(args, { allowFailure = false } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); // NOSONAR: fixed tool name resolved through PATH by developer tooling
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure)
    throw new Error(`docker ${args.slice(0, 3).join(' ')} … failed (${result.status}): ${result.stderr.trim()}`);
  return result;
}

const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition) });
  const described = detail ? `${name} (${detail})` : name;
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${described}`);
  if (!condition) throw new Error(`Smoke check failed: ${described}`);
}

async function waitFor(what, probe, { timeout = 240_000, interval = 1000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await delay(interval);
  }
}

function get(url, host) {
  // fetch() cannot set Host; a raw request sends the header the check needs.
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request(
      { host: target.hostname, port: target.port, path: target.pathname, headers: { host: host ?? target.host } },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode, body }));
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error(`timeout for ${url}`)));
    req.on('error', reject);
    req.end();
  });
}

function inspectImage(image) {
  return JSON.parse(docker(['image', 'inspect', image]).stdout)[0];
}

const BROWSER_PROBE = (port, channel) => `
import { chromium } from '/workspace/node_modules/playwright-core/index.mjs';
const browser = await chromium.launch(${channel ? `{ channel: '${channel}' }` : '{}'});
const page = await browser.newPage();
const response = await page.goto('http://127.0.0.1:${port}/');
console.log(response.status(), await page.title());
await browser.close();`;

/**
 * A container killed without `mirage stop` (a crash, a reboot, `docker rm -f`) leaves its records in the project. The
 * container that replaces it must start; one beside a running container must still be refused.
 */
async function replacement(image) {
  const volume = `paqvilo-smoke-project-${process.pid}`;
  const names = ['first', 'beside', 'next'].map((part) => `paqvilo-smoke-${part}-${process.pid}`);
  const project = '/workspace/demo/paqvilo-example';
  const mount = ['-v', `${volume}:/workspace/demo`];
  const start = (name) =>
    docker([
      'run',
      '-d',
      '--name',
      name,
      ...mount,
      '-w',
      project,
      image,
      'mirage',
      'start',
      '--config',
      'paqvilo.config.yml',
      '--portals',
      'all',
    ]);
  const settled = (name) =>
    waitFor(`${name} to start or end`, () => {
      const state = docker(['inspect', '-f', '{{.State.Status}} {{.State.Health.Status}}', name]).stdout.trim();
      return (state.startsWith('exited') && 'exited') || (state === 'running healthy' && 'healthy');
    });
  try {
    docker(['run', '--rm', ...mount, image, 'mirage', 'demo', '--scaffold', '--dir', project]);
    start(names[0]);
    check('mirage start keeps its container running', (await settled(names[0])) === 'healthy');
    start(names[1]);
    check(
      'a second container on the same state is refused',
      (await settled(names[1])) === 'exited' &&
        docker(['logs', names[1]]).stdout.includes('is recorded for state file'),
    );
    docker(['kill', names[0]]);
    docker(['rm', names[0]]);
    start(names[2]);
    const replaced = await settled(names[2]);
    const log = replaced === 'healthy' ? '' : docker(['logs', '--tail', '20', names[2]]).stdout;
    check('the container that replaces a killed one starts', replaced === 'healthy', log);
  } finally {
    docker(['rm', '-f', ...names], { allowFailure: true });
    docker(['volume', 'rm', '-f', volume], { allowFailure: true });
  }
}

/** Starts an HTTP listener in the container that answers with its label; resolves to its port. */
async function listener(name, label, options = []) {
  const script = `const server = require('node:http').createServer((_, response) => response.end('${label}'));
server.listen(0, '127.0.0.1', () => require('node:fs').writeFileSync('/tmp/${label}', String(server.address().port)));`;
  docker(['exec', '-d', ...options, name, 'node', '-e', script]);
  return waitFor(`the ${label} listener`, () =>
    Number(docker(['exec', name, 'cat', `/tmp/${label}`], { allowFailure: true }).stdout),
  );
}

export async function smoke(options) {
  const expected =
    options.version ?? JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const { image } = options;
  const config = inspectImage(image).Config;
  check('runs as the unprivileged node user', config.User === 'node', config.User);
  check('tini is PID 1', config.Entrypoint?.[0] === 'tini', config.Entrypoint?.join(' '));
  check('declares a healthcheck', config.Healthcheck?.Test?.join(' ').includes('healthcheck.mjs'));
  check('documents port 8787', Object.keys(config.ExposedPorts ?? {}).includes('8787/tcp'));
  check(
    'carries the source label',
    config.Labels?.['org.opencontainers.image.source']?.startsWith('https://github.com/'),
    config.Labels?.['org.opencontainers.image.source'],
  );
  const browserVariable = config.Env?.find((entry) => entry.startsWith('PAQVILO_BROWSER='));
  check(
    'selects the bundled browser only where one is installed',
    options.variant === 'slim' ? !browserVariable : browserVariable === 'PAQVILO_BROWSER=chromium',
    browserVariable ?? 'unset',
  );

  const version = docker(['run', '--rm', image, '--version']).stdout.trim();
  check('reports the toolkit version', version.includes(expected), version);
  const home = docker([
    'run',
    '--rm',
    '--user',
    '4321:4321',
    image,
    'node',
    '-e',
    "const fs=require('node:fs'),os=require('node:os');fs.writeFileSync(os.homedir()+'/probe','1');console.log(os.homedir())",
  ]);
  check('gives another --user a writable home', home.status === 0, home.stdout.trim() || home.stderr.trim());
  const owner = docker(['run', '--rm', '--entrypoint', 'sh', image, '-c', 'touch /workspace/node_modules/x'], {
    allowFailure: true,
  });
  check('keeps the toolkit read-only for the container user', owner.status !== 0);

  const name = `paqvilo-smoke-${process.pid}`;
  const [first, last] = options.range.split('-');
  try {
    // Docker keeps a container it created but could not start, such as one whose port is taken.
    docker([
      'run',
      '-d',
      '--name',
      name,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--sysctl',
      `net.ipv4.ip_local_port_range=${first} ${last}`,
      '-p',
      `127.0.0.1:${options.port}:${options.port}`,
      '-p',
      `127.0.0.1:${options.range}:${options.range}`,
      '-e',
      'PAQVILO_MIRAGE_NAME=smoke test',
      image,
      'demo',
      '--port',
      options.port,
    ]);
    const status = await waitFor('a healthy demo', () => {
      const state = docker(['inspect', '-f', '{{.State.Status}} {{.State.Health.Status}}', name]).stdout.trim();
      if (state.startsWith('exited')) throw new Error(`The demo exited: ${docker(['logs', name]).stderr}`);
      return state === 'running healthy' && state;
    });
    check('the healthcheck reports the demo healthy', status === 'running healthy');
    const origin = `http://127.0.0.1:${options.port}`;
    const page = await get(`${origin}/`);
    check('the demo answers through the published port', page.status === 200, `HTTP ${page.status}`);
    const refused = await get(`${origin}/`, `localhost:${options.port}`);
    check('Mirage still refuses a non-loopback Host header', refused.status === 403, `HTTP ${refused.status}`);
    const identity = JSON.parse((await get(`${origin}/.well-known/paqvilo`)).body);
    check(
      'the identity names the instance, its version and this image',
      identity.service === 'mirage' &&
        identity.toolkit.version === expected &&
        identity.instance.name === 'smoke test' &&
        identity.instance.container?.engine === 'docker' &&
        identity.instance.container.image?.variant === options.variant &&
        (options.revision === undefined || identity.instance.container.image.revision === options.revision),
      JSON.stringify({ name: identity.instance?.name, container: identity.instance?.container }),
    );
    const logs = docker(['logs', name]);
    const admin = /http:\/\/127\.0\.0\.1:(\d+)\/_sim\//.exec(logs.stdout + logs.stderr);
    const adminPort = Number(admin?.[1]);
    check('the administration port is in the published range', adminPort >= first && adminPort <= last, admin?.[0]);
    const administration = await get(admin[0]);
    check(
      'the administration page answers on the host',
      administration.status === 200,
      `HTTP ${administration.status}`,
    );
    const manifest = JSON.parse(docker(['exec', name, 'cat', '/workspace/node_modules/paqvilo/package.json']).stdout);
    if (manifest.files.includes('prism/')) {
      const help = docker(['run', '--rm', image, 'prism', '--help']).stdout;
      check('the image runs the packaged Prism CLI', help.includes('Usage: paqvilo prism'));
      // Started first, so the relay has seen it once it publishes the other one.
      const refract = await listener(name, 'private', ['-e', 'PAQVILO_CONTAINER_RELAY=off']);
      const other = await listener(name, 'public');
      const reach = (port) =>
        get(`http://127.0.0.1:${port}/`).then(
          (answer) => answer.body,
          () => null,
        );
      await waitFor('the relay to publish a new listener', async () => (await reach(other)) === 'public');
      check('a listener marked private, as Refract is, stays inside the container', (await reach(refract)) === null);
    }
    if (options.variant !== 'slim') {
      const chromium = docker(['exec', name, 'node', '--input-type=module', '-e', BROWSER_PROBE(options.port)], {
        allowFailure: true,
      });
      check(
        'the bundled Chromium opens the demo',
        chromium.stdout.startsWith('200 '),
        chromium.stdout.trim() || chromium.stderr,
      );
    }
    if (options.variant === 'msedge') {
      const edge = docker(['exec', name, 'node', '--input-type=module', '-e', BROWSER_PROBE(options.port, 'msedge')], {
        allowFailure: true,
      });
      check('the bundled Edge opens the demo', edge.stdout.startsWith('200 '), edge.stdout.trim() || edge.stderr);
    }
    const exec = docker(['exec', '--user', '4321:4321', name, 'sh', '-c', 'touch "$HOME/probe" && paqvilo --version'], {
      allowFailure: true,
    });
    check('docker exec as another user has a writable home', exec.status === 0, exec.stdout.trim() || exec.stderr);
    docker(['stop', '-t', '30', name]);
    const exit = docker(['inspect', '-f', '{{.State.ExitCode}}', name]).stdout.trim();
    check('docker stop ends the demo cleanly', exit === '0', `exit ${exit}`);
  } catch (error) {
    const logs = docker(['logs', '--tail', '80', name], { allowFailure: true });
    console.error(`--- container log ---\n${logs.stdout}${logs.stderr}`);
    throw error;
  } finally {
    docker(['rm', '-f', name], { allowFailure: true });
  }
  await replacement(image);
  return checks;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) console.log(usage);
    else {
      const passed = await smoke(options);
      console.log(`Docker smoke test passed: ${passed.length} checks on ${options.image} (${options.variant}).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
