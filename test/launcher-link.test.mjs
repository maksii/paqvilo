// @test-kind contract: a foreground runtime ends with the command that owns it, a detached or directly started one does not.
// Real CLI processes that are killed, on every platform; the signals of both platforms are covered with an injected owner.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { followLauncher, ownedChildOptions, ownedRuntimeEnvironment } from '../lense/launcher-link.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { whenFilesShow } from './helpers/file-waits.mjs';
import { recordedRuntimeOwner, recordedRuntimes } from './helpers/mirage-runtimes.mjs';
import { alive, cli, workspace } from './mirage-stop-workspace.mjs';

const runtimeEntry = path.resolve(cli, '../../mirage/cli.mjs');

async function ended(pids) {
  while (pids.some((pid) => isAlive(pid))) await delay(50);
}

const SIGNALS = [
  { platform: 'linux', signal: 'SIGHUP', status: 129 },
  { platform: 'win32', signal: 'SIGTERM', status: 143 },
];

function ownedProcess(env, connected) {
  const exits = [];
  const channel = { unref: () => (channel.unreferenced = true) };
  return Object.assign(new EventEmitter(), { env, connected, channel, exits, exit: (code) => exits.push(code) });
}

for (const { platform, signal, status } of SIGNALS) {
  test(`${platform}: the loss of the launcher counts as ${signal}, and ends a runtime that still starts`, () => {
    const { env } = ownedChildOptions('inherit', { KEPT: 'yes' });
    const running = ownedProcess({ ...env }, true);
    followLauncher({ owner: running, platform });
    assert.deepEqual(running.env, { KEPT: 'yes' }, 'the processes it starts do not inherit the link');
    assert.equal(running.channel.unreferenced, true, 'the link does not keep the process running');
    const received = [];
    running.on(signal, (name) => received.push(name));
    running.emit('disconnect');
    assert.deepEqual([received, running.exits], [[signal], []], 'its own shutdown handles the loss');

    const starting = ownedProcess({ ...env }, true);
    followLauncher({ owner: starting, platform });
    starting.emit('disconnect');
    assert.deepEqual(starting.exits, [status]);

    const late = ownedProcess({ ...env }, false);
    followLauncher({ owner: late, platform });
    assert.deepEqual(late.exits, [status], 'the launcher was gone before the runtime followed it');
  });
}

test('a process without a link, or with one of another process, follows nobody', () => {
  // A program that forks the runtime itself has an IPC channel to it, and owns its stop.
  const forked = ownedProcess({}, true);
  followLauncher({ owner: forked });
  forked.emit('disconnect');
  const inherited = ownedProcess({ ...ownedChildOptions('inherit', {}).env }, undefined);
  followLauncher({ owner: inherited });
  assert.deepEqual([forked.exits, inherited.exits], [[], []]);
});

async function site(t, companionServices) {
  const { directory, defaults, run } = await workspace(t);
  const config = path.join(directory, 'catalogue.json');
  const portal = (source, services) => ({
    source,
    environments: { dev: `https://${source}.invalid` },
    mirage: { port: 0, profiles: { team: { companionServices: services } } },
  });
  await fs.cp(path.join(defaults, 'portal'), path.join(defaults, 'second'), { recursive: true });
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: portal('portal', companionServices), second: portal('second', []) },
    }),
  );
  return { directory, run, target: ['--config', config] };
}

/** Starts a program whose output shows the address of its runtime; `closed` settles when both have ended. */
async function serving(t, args, directory) {
  const child = spawn(process.execPath, args, {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let stdout = '';
  const closed = once(child, 'close');
  const { promise, resolve } = Promise.withResolvers();
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    const url = /"url": "([^"]+)"/.exec(stdout)?.[1];
    if (url) resolve(url);
  });
  const url = await Promise.race([promise, closed.then(() => assert.fail(stdout))]);
  const discoveries = path.join(directory, '.paqvilo', 'simulator');
  const [name] = (await fs.readdir(discoveries)).filter((file) => /^session-\d+\.json$/.test(file));
  const pid = Number(/\d+/.exec(name)[0]);
  ownedFixture(t).add(() => {
    for (const id of [child.pid, pid]) if (isAlive(id)) process.kill(id, 'SIGKILL');
  });
  return { child, closed, url, pid, discovery: path.join(discoveries, name) };
}

// The first test waits, on Windows for half a minute, until a connection to a pipe that nobody listens on is refused.
// It shares nothing with the runtimes of the tests after it, which run one at a time beside it.
describe('a launcher and what it started', { concurrency: true }, () => {
  test('a kept start channel connection outlasts the start and ends with the launcher', async (t) => {
    const module = JSON.stringify(new URL('../lense/start-channel.mjs', import.meta.url).href);
    const code = `import { openStartChannel } from ${module};
const channel = await openStartChannel();
process.stdout.write(channel.address);
process.stdin.once('data', async () => {
  await channel.close({ keepConnections: true });
  process.stdout.write('started');
});`;
    const launcher = spawn(process.execPath, ['--input-type=module', '--eval', code], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    t.after(() => launcher.kill('SIGKILL'));
    const [address] = await once(launcher.stdout.setEncoding('utf8'), 'data');
    const owner = ownedProcess(ownedRuntimeEnvironment(address));
    let lost = false;
    const hungUp = new Promise((resolve) => (owner.exit = resolve)).then(() => (lost = true));
    let socket;
    followLauncher({ owner, connect: (to) => (socket = net.connect(to)) });
    socket.ref();
    await once(socket, 'connect');
    launcher.stdin.write('ready');
    assert.deepEqual(await once(launcher.stdout, 'data'), ['started']);
    await delay(200);
    assert.equal(lost, false, 'the launcher finished the start and still runs');
    await assert.rejects(once(net.connect(address), 'connect'), 'nobody else can connect any more');
    launcher.kill('SIGKILL');
    await hungUp;

    const late = ownedProcess(ownedRuntimeEnvironment(address));
    const exited = new Promise((resolve) => (late.exit = resolve));
    followLauncher({ owner: late, connect: (to) => (socket = net.connect(to)) });
    socket.ref();
    assert.ok([129, 143].includes(await exited), 'the launcher was gone before the runtime connected');
  });

  describe('the runtimes of a command', { concurrency: false }, () => {
    test('a killed launcher of mirage serve ends the runtime and releases its state', async (t) => {
      const { directory, target } = await site(t, []);
      const args = [cli, 'mirage', 'serve', ...target, '--site', 'portal', '--port', '0'];
      const { child, closed, url, discovery } = await serving(t, args, directory);
      child.kill('SIGKILL');
      // The runtime holds the launcher's output until it has ended.
      await closed;
      await assert.rejects(fetch(url), /fetch failed/);
      // Windows ends the runtime in the same moment as its launcher, so it cannot stop in its usual order there.
      if (process.platform !== 'win32')
        await assert.rejects(fs.stat(discovery), { code: 'ENOENT' }, 'removed by a graceful stop only');
      // The same state file is free for the next runtime.
      const next = await serving(t, args, directory);
      await alive(next);
      next.child.kill('SIGKILL');
      await next.closed;
    });

    test('a runtime another program started directly keeps running after that program is killed', async (t) => {
      const { directory, target } = await site(t, []);
      const program = path.join(directory, 'program.mjs');
      await fs.writeFile(
        program,
        `import { spawn } from 'node:child_process';
spawn(process.execPath, process.argv.slice(2), { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], detached: true });
setInterval(() => {}, 1000);`,
      );
      const args = [program, runtimeEntry, 'serve', ...target, '--site', 'portal', '--port', '0'];
      const { child, closed, url, pid } = await serving(t, args, directory);
      child.kill('SIGKILL');
      await once(child, 'exit');
      await delay(1000);
      await alive({ url });
      process.kill(pid, 'SIGTERM');
      await closed;
    });

    // Answers, so that the start waits for it, but never reports that it is ready.
    const neverReady =
      "require('node:http').createServer((request, response) => { require('node:fs').writeFileSync('asked-' + process.pid, '');" +
      " response.writeHead(503).end(); }).listen(process.env.PORT, '127.0.0.1')";

    // With `ready` runtimes that have started while the command still waits for another one.
    for (const { selection, ready } of [
      { selection: ['--site', 'portal'], ready: 0 },
      { selection: ['--portals', 'all'], ready: 1 },
    ]) {
      test(`mirage dev ${selection.join(' ')}, killed while a runtime starts, leaves none behind`, async (t) => {
        const waiting = { name: 'waiting', command: [process.execPath, '-e', neverReady], port: 0, readinessPath: '/' };
        const { directory, target } = await site(t, [waiting]);
        const ownershipFile = path.join(directory, '.paqvilo', 'mirage', 'sessions.json');
        const runtimes = recordedRuntimeOwner(ownershipFile, { report: (line) => t.diagnostic(line) });
        const dev = spawn(process.execPath, [cli, 'mirage', 'dev', ...target, ...selection, '--profile', 'team'], {
          cwd: directory,
          stdio: 'ignore',
          windowsHide: true,
        });
        ownedFixture(t).add(async () => {
          dev.kill('SIGKILL');
          await runtimes.end();
        });
        const files = async (folder, name) =>
          (await fs.readdir(path.join(directory, folder)).catch(() => [])).filter((file) => name.test(file));
        const asked = () => files('.', /^asked-/);
        const published = () => files('.paqvilo/simulator', /^session-\d+\.json$/);
        const folders = ['.', '.paqvilo', '.paqvilo/simulator'].map((folder) => path.join(directory, folder));
        const startShows = async () => (await asked()).length > 0 && (await published()).length >= ready;
        // The files the runtimes write show how far the start is; dev ending first ends the wait without them.
        assert.ok(await whenFilesShow(folders, startShows, dev), 'dev is starting');
        await runtimes.note();
        const started = await recordedRuntimes(ownershipFile);
        assert.equal(started.length, 1 + ready);
        dev.kill('SIGKILL');
        await ended([...started.map(({ pid }) => pid), ...(await asked()).map((name) => Number(name.slice(6)))]);
        assert.deepEqual(await published(), [], 'removed by a graceful stop only');
      });
    }
  });
});
