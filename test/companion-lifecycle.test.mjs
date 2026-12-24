// @test-kind contract: companion services and dev servers never outlive a killed or hung-up owner unnoticed.
// Real CLI processes, real detached runtimes and real signals. Windows has no SIGHUP and no process groups; there the
// launch wrapper ends its own tree when its owner is gone, at once and without SIGTERM. The records on Windows are covered
// with an injected platform in test/child-groups.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isAlive } from '../lense/process-identity.mjs';
import { isRunning, killWithWatchdogs, ownerOf, watchdogsOf, windowsProcesses } from './helpers/process-state.mjs';
import { holdLoopbackPort } from '../mirage/lib/loopback-port.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { cli, workspace } from './mirage-stop-workspace.mjs';

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS && 'SIGHUP and process groups are POSIX';

// Notes its own process, a grandchild that has no output of its own, every SIGTERM it receives and the end of its input.
const service = `
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const note = (line) => fs.appendFileSync(process.env.NOTES, line + '\\n');
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.on('SIGTERM', () => { note('SIGTERM'); process.exit(0); });
if (process.env.COOPERATIVE) {
  process.stdin.resume();
  process.stdin.on('end', () => { note('input ended'); grandchild.kill(); process.exit(0); });
}
http.createServer((request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1', () =>
  note('pids ' + process.pid + ' ' + grandchild.pid));
`;

// Behind a command file, as npm and most tools on Windows. The system itself ends a direct child of a killed Node.js process,
// but not what that child has started.
const COMMAND_FILE = `@"${process.execPath}" service.mjs\r\n`;
const SERVICE = WINDOWS ? ['./service.cmd'] : [process.execPath, 'service.mjs'];

// A build: it fails while a service of an earlier start still runs, as it does when that service holds its output files.
const build = `
import fs from 'node:fs';
const services = fs.existsSync('notes.txt') ? fs.readFileSync('notes.txt', 'utf8').match(/^pids .*/gm) ?? [] : [];
for (const pid of services.flatMap((line) => line.split(' ').slice(1).map(Number)))
  try { process.kill(pid, 0); console.log('still in use by ' + pid); process.exitCode = 3; } catch {}
`;

const notes = async (file) => (await fs.readFile(file, 'utf8')).trim().split('\n');
const pidsOf = (lines) =>
  lines
    .findLast((line) => line.startsWith('pids '))
    .split(' ')
    .slice(1)
    .map(Number);
async function ended(pids) {
  while (pids.some((pid) => isAlive(pid))) await delay(50);
}
const endGroup = (pid) => {
  try {
    process.kill(WINDOWS ? pid : -pid, 'SIGKILL');
  } catch {
    /* it has ended */
  }
};

async function site(t) {
  const { directory, defaults, start, run } = await workspace(t);
  const file = path.join(directory, 'notes.txt');
  const config = path.join(directory, 'catalogue.json');
  await fs.writeFile(path.join(directory, 'service.mjs'), service);
  await fs.writeFile(path.join(directory, 'service.cmd'), COMMAND_FILE);
  await fs.writeFile(path.join(directory, 'build.mjs'), build);
  const worker = {
    name: 'worker',
    command: SERVICE,
    port: 0,
    readinessPath: '/',
    env: { NOTES: file },
  };
  // Holds a stop for the whole grace a service gets before it is ended.
  const stubborn = {
    ...worker,
    command: [
      process.execPath,
      '-e',
      "process.on('SIGTERM', () => {}); require('node:http').createServer((q, s) => s.end()).listen(process.env.PORT, '127.0.0.1', () => require('node:fs').appendFileSync(process.env.NOTES, `pids ${process.pid}\\n`))",
    ],
  };
  const profiles = {
    team: { companionServices: [worker] },
    built: { companionServices: [worker], preStart: [[process.execPath, 'build.mjs']] },
    stubborn: { companionServices: [stubborn] },
    cooperative: { companionServices: [{ ...worker, stdin: 'pipe', env: { ...worker.env, COOPERATIVE: 'yes' } }] },
  };
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: {
        portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage: { port: 0, profiles } },
      },
    }),
  );
  const target = ['--config', config, '--site', 'portal'];
  const services = async () => {
    const pids = pidsOf(await notes(file));
    // Ended here only when the code under test left it running.
    ownedFixture(t).add(() => endGroup(pids[0]));
    return pids;
  };
  return { file, target, directory, start, run, services };
}

test('a hang-up of the runtime ends its companion services with their children', { skip: POSIX_ONLY }, async (t) => {
  const { target, start, services, file } = await site(t);
  const { pid } = await start([...target, '--profile', 'team']);
  const pids = await services();
  process.kill(pid, 'SIGHUP');
  await ended([pid, ...pids]);
  assert.deepEqual((await notes(file)).slice(1), ['SIGTERM'], 'the service was stopped once, by the runtime');
});

test('a killed runtime takes its services and their children with it', async (t) => {
  for (const [profile, noted] of [
    ['team', ['SIGTERM']],
    ['stubborn', []],
  ]) {
    const { target, start, run, services, file, directory } = await site(t);
    const { pid } = await start([...target, '--profile', profile]);
    const pids = await services();
    process.kill(pid, 'SIGKILL');
    await ended([pid, ...pids]);
    assert.deepEqual((await notes(file)).slice(1), WINDOWS ? [] : noted);
    // No watchdog removes the records on Windows; the next stop does.
    if (WINDOWS) assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
    const records = path.join(directory, '.paqvilo', 'mirage', 'children');
    while ((await fs.readdir(records)).length) await delay(20);
  }
});

test('the watchdog of a runtime ends with an ordinary stop', { skip: POSIX_ONLY }, async (t) => {
  const { target, start, run, services } = await site(t);
  const { pid } = await start([...target, '--profile', 'team']);
  const pids = await services();
  const watchdogs = watchdogsOf(pid);
  assert.equal(watchdogs.length, 1);
  assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
  await ended([...pids, ...watchdogs]);
});

test('a killed mirage serve runtime takes its services with it', async (t) => {
  const { closed, pids } = await serve(t);
  process.kill(ownerOf(pids[0]), 'SIGKILL');
  await closed;
  await ended(pids);
});

const embedded = `
import { createSimulator } from ${JSON.stringify(new URL('../mirage/api.mjs', import.meta.url).href)};
await createSimulator({ runtime: { kind: 'dataverse-api' }, dataverse: { enabled: true, port: 0 }, watch: false,
  projectRoot: process.cwd(), companionServices: [{ name: 'worker', command: ${JSON.stringify(SERVICE)}, port: 0,
    readinessPath: '/', env: { NOTES: process.argv[2] } }] });
console.log('ready');
`;

test('a killed program with an embedded simulator takes its services with it', async (t) => {
  const { directory, file, services } = await site(t);
  await fs.writeFile(path.join(directory, 'embedded.mjs'), embedded);
  const owner = spawn(process.execPath, ['embedded.mjs', file], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  ownedFixture(t).add(() => owner.kill('SIGKILL'));
  await once(owner.stdout, 'data');
  const pids = await services();
  assert.ok(pids.every(isAlive), 'it runs until its owner is killed');
  owner.kill('SIGKILL');
  await ended(pids);
});

test('a killed start takes the running preStart command with it', async (t) => {
  const { directory, file, target, services } = await site(t);
  // The command that never ends stands in for a build; it is the service without its port.
  const build = `require('node:fs').writeFileSync(${JSON.stringify(file)}, 'pids ' + process.pid); setInterval(() => {}, 1000)`;
  await fs.writeFile(path.join(directory, 'forever.js'), build);
  await fs.writeFile(path.join(directory, 'forever.cmd'), COMMAND_FILE.replace('service.mjs', 'forever.js'));
  const config = target[1];
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  catalogue.sites.portal.mirage.profiles.built.preStart = [
    WINDOWS ? ['./forever.cmd'] : [process.execPath, 'forever.js'],
  ];
  await fs.writeFile(config, JSON.stringify(catalogue));
  const command = spawn(process.execPath, [cli, 'mirage', 'start', ...target, '--profile', 'built'], {
    cwd: directory,
    stdio: 'ignore',
  });
  ownedFixture(t).add(() => command.kill('SIGKILL'));
  while (!(await fs.readFile(file, 'utf8').catch(() => ''))) await delay(20);
  const pids = await services();
  assert.ok(pids.every(isAlive), 'it runs until its owner is killed');
  process.kill(ownerOf(pids[0]), 'SIGKILL');
  await ended(pids);
});

// The owner starts its command, waits until the command runs and kills itself before spawn() has returned, so the number of
// the process is not known to anybody else.
const suddenOwner = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const load = (file) => import(new URL(file, ${JSON.stringify(new URL('../', import.meta.url).href)}));
const { childGroupRecorder } = await load('lense/child-groups.mjs');
const [kind, file] = process.argv.slice(2);
const spawnChild = (...args) => {
  spawn(...args);
  while (!(fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\\n')));
  process.kill(process.pid, 'SIGKILL');
  for (;;);
};
const command = ${JSON.stringify(SERVICE)};
const env = { NOTES: file, PORT: '0' };
const groups = childGroupRecorder('.paqvilo');
if (kind === 'preStart') {
  const { preStartRunner } = await load('lense/pre-start.mjs');
  Object.assign(process.env, env);
  await preStartRunner({ groups, spawnChild, openLog: async () => 'start.log' })([{ command, cwd: '.' }]);
} else {
  const { startCodeAppDevServers } = await load('lense/code-app-dev-servers.mjs');
  await startCodeAppDevServers([{ name: 'worker', dir: '.', localAppUrl: 'http://127.0.0.1:9/', devServer: { command, env } }],
    { groups, spawnChild, reuse: false, output: null });
}
`;

test(
  'an owner killed before it knows the process it started takes that process with it',
  { skip: POSIX_ONLY },
  async (t) => {
    for (const kind of ['preStart', 'service']) {
      const { directory, file, services } = await site(t);
      await fs.writeFile(path.join(directory, 'sudden.mjs'), suddenOwner);
      const owner = spawn(process.execPath, ['sudden.mjs', kind, file], { cwd: directory, stdio: 'inherit' });
      const [, signal] = await once(owner, 'close');
      assert.equal(signal, 'SIGKILL', kind);
      await ended(await services());
      assert.deepEqual((await notes(file)).slice(1), ['SIGTERM'], kind);
    }
  },
);

const stageRunner = `
import { runBoundedStage } from ${JSON.stringify(new URL('../mirage/lib/bounded-stage.mjs', import.meta.url).href)};
const [command, ...args] = ${JSON.stringify(SERVICE)};
await runBoundedStage({ command, args, timeoutMs: 600_000,
  env: { ...process.env, PORT: '0', NOTES: process.argv[2] } });
`;

test('a killed runner takes its bounded stage with it', async (t) => {
  const { directory, file, services } = await site(t);
  await fs.writeFile(path.join(directory, 'runner.mjs'), stageRunner);
  const runner = spawn(process.execPath, ['runner.mjs', file], { cwd: directory, stdio: 'ignore' });
  ownedFixture(t).add(() => runner.kill('SIGKILL'));
  while (!(await fs.readFile(file, 'utf8').catch(() => ''))) await delay(20);
  const pids = await services();
  assert.ok(pids.every(isAlive), 'it runs until its owner is killed');
  runner.kill('SIGKILL');
  await ended(pids);
});

test(
  'when the watchdog is killed too, stop ends the companion services of the runtime and names them',
  { skip: POSIX_ONLY },
  async (t) => {
    const { target, start, run, services } = await site(t);
    const { pid } = await start([...target, '--profile', 'team']);
    const pids = await services();
    killWithWatchdogs(pid);
    await ended([pid]);
    assert.ok(pids.every(isAlive), 'the killed runtime could not stop its services');
    const stop = await run(['mirage', 'stop', ...target, '--json']);
    assert.equal(stop.status, 0, stop.stderr);
    assert.deepEqual(JSON.parse(stop.stdout).endedServices, [{ name: 'worker', pid: pids[0] }]);
    assert.deepEqual(await Promise.all(pids.map(isRunning)), [false, false], 'they have ended when stop returns');
  },
);

test('after a kill, the next start ends the companion services of the old runtime', { skip: POSIX_ONLY }, async (t) => {
  const { target, start, run, services } = await site(t);
  const { pid } = await start([...target, '--profile', 'team']);
  const old = await services();
  killWithWatchdogs(pid);
  await ended([pid]);
  await start([...target, '--profile', 'team']);
  const current = await services();
  assert.deepEqual(await Promise.all(old.map(isRunning)), [false, false]);
  assert.ok(current.every(isAlive), 'the services of the new runtime run');
  assert.equal((await run(['mirage', 'stop', ...target])).status, 0);
  assert.deepEqual(await Promise.all(current.map(isRunning)), [false, false]);
});

test('after a kill, the preStart commands run once the old services have ended', { skip: POSIX_ONLY }, async (t) => {
  const { target, start, services } = await site(t);
  const { pid } = await start([...target, '--profile', 'built']);
  const old = await services();
  killWithWatchdogs(pid);
  await ended([pid]);
  await start([...target, '--profile', 'built']);
  assert.deepEqual(await Promise.all(old.map(isRunning)), [false, false]);
  assert.ok((await services()).every(isAlive), 'the services of the new runtime run');
});

test('a companion with a stdin pipe sees its end when the runtime is killed', async (t) => {
  const { target, start, services, file } = await site(t);
  const { pid } = await start([...target, '--profile', 'cooperative']);
  const pids = await services();
  process.kill(pid, 'SIGKILL');
  await ended(pids);
  assert.deepEqual((await notes(file)).slice(1), ['input ended']);
});

async function serve(t, profile = 'team') {
  const { target, directory, services, file } = await site(t);
  // The launcher leads its own process group, as a job of a shell does.
  const child = spawn(process.execPath, [cli, 'mirage', 'serve', ...target, '--profile', profile, '--port', '0'], {
    cwd: directory,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownedFixture(t).add(() => endGroup(child.pid));
  const closed = once(child, 'close');
  const output = { stdout: '', stderr: '' };
  const { promise, resolve } = Promise.withResolvers();
  for (const name of ['stdout', 'stderr'])
    child[name].setEncoding('utf8').on('data', (chunk) => {
      output[name] += chunk;
      const url = /"url": "([^"]+)"/.exec(output.stdout)?.[1];
      if (url) resolve(url);
    });
  const url = await Promise.race([promise, closed.then(() => assert.fail(output.stdout + output.stderr))]);
  return { child, closed, output, url, pids: await services(), file };
}

test('SIGINT sent only to the launcher of mirage serve stops the runtime', { skip: POSIX_ONLY }, async (t) => {
  const { child, closed, output, url, pids, file } = await serve(t);
  child.kill('SIGINT');
  assert.deepEqual(await closed, [0, null], output.stderr);
  await assert.rejects(fetch(url), /fetch failed/);
  assert.deepEqual(await Promise.all(pids.map(isRunning)), [false, false]);
  assert.deepEqual((await notes(file)).slice(1), ['SIGTERM']);
});

test('mirage stop says what the runtime waits for, and keeps its JSON clean', { skip: POSIX_ONLY }, async (t) => {
  const { target, start, run, services } = await site(t);
  const { pid } = await start([...target, '--profile', 'stubborn']);
  const pids = await services();
  const stop = await run(['mirage', 'stop', ...target, '--json']);
  assert.equal(JSON.parse(stop.stdout).stopped[0].pid, pid);
  assert.match(
    stop.stderr,
    new RegExp(`^mirage +pid ${pid} is still stopping: waiting for 1 companion service\\.$`, 'm'),
  );
  assert.match(stop.stderr, /Press Ctrl\+C to end it without waiting\./);
  assert.deepEqual(await Promise.all(pids.map(isRunning)), [false]);
});

test('a terminal sees what serve waits for, and the next Ctrl+C ends it', { skip: POSIX_ONLY }, async (t) => {
  const { child, closed, output } = await serve(t, 'stubborn');
  // The launcher repeats the first Ctrl+C for a runtime that did not get it, so the runtime has counted two.
  process.kill(-child.pid, 'SIGINT');
  while (!output.stderr.includes('stopping: ')) await once(child.stderr, 'data');
  assert.match(output.stderr, /waiting for 1 companion service\. Press Ctrl\+C again to end it now\./);
  process.kill(-child.pid, 'SIGINT');
  assert.deepEqual(await closed, [130, null], output.stderr);
  assert.match(output.stderr, /Forced exit: cleanup did not finish\./);
  assert.doesNotMatch(output.stdout, /stopping|Forced/);
});

test('a killed launcher of mirage serve ends the runtime and its services', async (t) => {
  const { child, closed, output, url, pids, file } = await serve(t);
  child.kill('SIGKILL');
  assert.deepEqual(await closed, [null, 'SIGKILL'], output.stderr);
  await assert.rejects(fetch(url), /fetch failed/);
  if (WINDOWS) return ended(pids); // They end a moment after the runtime, without a cleanup of their own.
  assert.deepEqual(await Promise.all(pids.map(isRunning)), [false, false]);
  assert.deepEqual((await notes(file)).slice(1), ['SIGTERM'], 'one cleanup');
});

test('Ctrl+C in a terminal, sent to the whole process group, still cleans up once', { skip: POSIX_ONLY }, async (t) => {
  const { child, closed, output, pids, file } = await serve(t);
  // A terminal signals the launcher and the runtime together.
  process.kill(-child.pid, 'SIGINT');
  assert.deepEqual(await closed, [0, null], output.stderr);
  assert.doesNotMatch(output.stderr, /forc/i);
  assert.deepEqual(await Promise.all(pids.map(isRunning)), [false, false]);
  assert.deepEqual((await notes(file)).slice(1), ['SIGTERM'], 'one cleanup');
});

test(
  'Ctrl+C while the services run and the runtime still starts stops both cleanly',
  { skip: POSIX_ONLY },
  async (t) => {
    const { target, directory, services, file } = await site(t);
    // The phase is reported in the middle of the start, so the signal arrives before the runtime prints its address.
    const interrupt = path.join(directory, 'interrupt.mjs');
    await fs.writeFile(
      interrupt,
      `const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  const written = write(chunk, ...rest);
  if (String(chunk).includes('"listener-ready"')) process.kill(process.pid, 'SIGINT');
  return written;
};`,
    );
    const child = spawn(
      process.execPath,
      [
        ...['--import', pathToFileURL(interrupt).href, path.resolve(cli, '../../mirage/cli.mjs')],
        ...['serve', ...target, '--profile', 'team', '--port', '0'],
      ],
      { cwd: directory, detached: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    ownedFixture(t).add(() => endGroup(child.pid));
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const exit = await once(child, 'close');
    const pids = await services();
    assert.deepEqual(exit, [0, null], stderr);
    assert.deepEqual(await Promise.all(pids.map(isRunning)), [false, false]);
    assert.deepEqual((await notes(file)).slice(1), ['SIGTERM'], 'one cleanup');
  },
);

const devServerOwner = `
import { startCodeAppDevServers } from ${JSON.stringify(new URL('../lense/code-app-dev-servers.mjs', import.meta.url).href)};
import { childGroupRecorder } from ${JSON.stringify(new URL('../lense/child-groups.mjs', import.meta.url).href)};
import { registerRuntimeShutdown } from ${JSON.stringify(new URL('../mirage/lib/runtime-shutdown.mjs', import.meta.url).href)};
const [dir, port, stateDir, notes] = process.argv.slice(2);
const servers = await startCodeAppDevServers([{ name: 'app', dir, localAppUrl: 'http://127.0.0.1:' + port + '/',
  devServer: { command: [process.execPath, 'service.mjs'], env: { PORT: port, NOTES: notes } } }],
  { reuse: false, output: null, groups: childGroupRecorder(stateDir) });
registerRuntimeShutdown({ close: () => servers.close(), discovery: dir + '/none.json' });
console.log('ready');
setInterval(() => {}, 1000);
`;

test(
  'a Code App dev server ends with a hung-up or killed owner, and with the next stop when its watchdog is gone',
  { skip: POSIX_ONLY },
  async (t) => {
    const { directory, run } = await workspace(t);
    const stateDir = path.join(directory, '.paqvilo');
    await fs.writeFile(path.join(directory, 'service.mjs'), service);
    await fs.writeFile(path.join(directory, 'owner.mjs'), devServerOwner);
    const config = path.join(directory, 'catalogue.json');
    await fs.writeFile(
      config,
      JSON.stringify({ sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' } } } }),
    );
    // The last one is killed together with its watchdog.
    for (const [index, signal] of ['SIGHUP', 'SIGKILL', 'both'].entries()) {
      const file = path.join(directory, index + '.txt');
      const reservation = await holdLoopbackPort();
      const { port } = reservation.address();
      await new Promise((resolve) => reservation.close(resolve));
      const owner = spawn(process.execPath, ['owner.mjs', directory, String(port), stateDir, file], {
        cwd: directory,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      ownedFixture(t).add(() => owner.kill('SIGKILL'));
      await once(owner.stdout, 'data');
      const pids = pidsOf(await notes(file));
      ownedFixture(t).add(() => endGroup(pids[0]));
      const exit = once(owner, 'exit');
      if (signal === 'both') killWithWatchdogs(owner.pid);
      else owner.kill(signal);
      await exit;
      if (signal === 'both') {
        assert.ok(pids.every(isAlive));
        const stop = await run(['mirage', 'stop', '--config', config, '--site', 'portal']);
        assert.equal(stop.status, 0, stop.stderr);
        assert.match(stop.stdout, new RegExp(`ended left-over service app \\(process group ${pids[0]}\\)`));
      }
      await ended(pids);
    }
  },
);

// @test-kind tooling: the tests above read the list of all processes, also beside a stranger with an arrow in its command line.
test(
  'the process list of Windows is read whatever a command line holds',
  { skip: !WINDOWS && 'the list of Windows PowerShell' },
  async (t) => {
    const program = '/* \u2192 */ process.stdout.write("ready"); setInterval(() => {}, 1000)';
    const stranger = spawn(process.execPath, ['-e', program], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    t.after(() => stranger.kill());
    await once(stranger.stdout, 'data');
    assert.match(windowsProcesses().get(stranger.pid).CommandLine, /\u2192/);
  },
);
