// @test-kind contract+security: a dev server behind a .cmd file and npm ends with everything it started, and no process of another command is ended.
// Real Windows process trees: cmd.exe, npm, the shell of the npm script and a server that listens on a port. An npm script
// starts its server outside every job of its parents, so the tree is only connected by its parent process numbers.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { childGroupRecorder, endLeftoverGroups } from '../lense/child-groups.mjs';
import { startCodeAppDevServers } from '../lense/code-app-dev-servers.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { endProcessTree } from '../lense/process-tree.mjs';
import { holdLoopbackPort } from '../mirage/lib/loopback-port.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

const WINDOWS_ONLY = process.platform !== 'win32' && 'POSIX process trees are covered in test/child-groups.test.mjs';

const SERVER = `import http from 'node:http';
http
  .createServer((request, response) => response.end(String(process.pid)))
  .listen(Number(process.env.CTSO_PORT), '127.0.0.1', () => console.log('listening'));
`;
const SUPERVISOR = `import { spawn } from 'node:child_process';
import { startCodeAppDevServers } from ${JSON.stringify(new URL('../lense/code-app-dev-servers.mjs', import.meta.url).href)};
let wrapper;
await startCodeAppDevServers([JSON.parse(process.argv[2])], {
  output: null,
  spawnChild: (...launch) => (wrapper = spawn(...launch)),
});
console.log(String(wrapper.pid)); // a number is printed in colour where FORCE_COLOR is set
`;

async function devServer(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo tree '));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  await fs.writeFile(path.join(dir, 'server.mjs'), SERVER);
  await fs.writeFile(path.join(dir, 'supervisor.mjs'), SUPERVISOR);
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'ctso-dev-server', private: true, scripts: { dev: 'node server.mjs' } }),
  );
  await fs.writeFile(path.join(dir, 'dev.cmd'), '@echo off\r\ncall npm run dev\r\n');
  return dir;
}

async function freePort() {
  const listener = await holdLoopbackPort();
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

/** The app whose server the command file starts, and the PID of the process that answers on its port. */
async function app(dir) {
  const port = await freePort();
  const localAppUrl = `http://127.0.0.1:${port}/`;
  return {
    port,
    entry: { name: 'ctso-app', dir, localAppUrl, devServer: { command: ['./dev.cmd'], env: { CTSO_PORT: `${port}` } } },
    answering: async () => Number(await (await fetch(localAppUrl, { headers: { connection: 'close' } })).text()),
  };
}

const LIST =
  'Get-CimInstance Win32_Process | Where-Object CreationDate | ' +
  'ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.Name)" }';
async function processTable() {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST], {
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(' '))
    .map(([pid, ppid, started, name]) => ({ pid: Number(pid), ppid: Number(ppid), started: BigInt(started), name }));
}

/** The processes under `root`. A console host is left out: Windows ends it with the last process of its console. */
function treeOf(root, table) {
  const tree = table.filter(({ pid }) => pid === root);
  for (const parent of tree)
    tree.push(...table.filter(({ ppid, started }) => ppid === parent.pid && started >= parent.started));
  const running = tree.filter(({ name }) => name !== 'conhost.exe');
  const related = table.filter((row) => tree.some(({ pid }) => pid === row.pid || pid === row.ppid));
  const listed = related.map(({ name, pid, ppid, started }) => `${name} ${pid}, started by ${ppid} at ${started}`);
  assert.ok(running.length >= 4, `cmd.exe, npm, the shell of the script and the server: ${listed.join('; ')}`);
  return running;
}

/** The processes of a tree that still run; a PID that names a later process does not count. */
async function survivors(tree) {
  if (!tree.some(({ pid }) => isAlive(pid))) return [];
  const table = await processTable();
  return tree.filter(
    ({ pid, started }) => isAlive(pid) && table.some((row) => row.pid === pid && row.started === started),
  );
}

// Only a failed assertion leaves something to end here.
const endAfter = (t, tree) =>
  ownedFixture(t).add(async () => {
    for (const { pid } of await survivors(tree)) process.kill(pid);
  });

/** Resolves once the port can be bound again: Windows closes the sockets of an ended process a moment later. */
async function released(port) {
  for (;;) {
    try {
      const listener = await holdLoopbackPort({ rangeStart: async () => null, pick: () => port });
      return await new Promise((resolve) => listener.close(resolve));
    } catch {
      await delay(50);
    }
  }
}

async function assertEnded({ tree, server, port }) {
  assert.ok(
    tree.some(({ pid }) => pid === server),
    'the process that answers on the port is part of the tree',
  );
  assert.deepEqual(await survivors(tree), []);
  await released(port);
}
async function assertUntouched({ tree, server, answering }) {
  assert.equal(await answering(), server);
  assert.deepEqual(
    tree.filter(({ pid }) => !isAlive(pid)),
    [],
  );
}

test('ending a command file ends npm, its script and the listening server', { skip: WINDOWS_ONLY }, async (t) => {
  const dir = await devServer(t);
  const start = async () => {
    const { port, answering } = await app(dir);
    const child = spawn(process.env.ComSpec, ['/d', '/s', '/c', '".\\dev.cmd"'], {
      cwd: dir,
      env: { ...process.env, CTSO_PORT: `${port}` },
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    ownedFixture(t).add(() => child.exitCode ?? child.signalCode ?? endProcessTree(child.pid, {}));
    for await (const line of createInterface({ input: child.stdout })) if (line === 'listening') break;
    return { child, port, answering, server: await answering() };
  };
  // The same command, once for the owner and once for somebody else.
  const [own, foreign] = await Promise.all([start(), start()]);
  const table = await processTable();
  for (const item of [own, foreign]) endAfter(t, (item.tree = treeOf(item.child.pid, table)));
  await endProcessTree(own.child.pid, {});
  await assertEnded(own);
  await assertUntouched(foreign);
});

test('the clean-up of leftovers ends the recorded tree and no reused PID', { skip: WINDOWS_ONLY }, async (t) => {
  const dir = await devServer(t);
  const start = async (name) => {
    const { entry, port, answering } = await app(dir);
    const stateDir = path.join(dir, name);
    const servers = await startCodeAppDevServers([entry], { output: null, groups: childGroupRecorder(stateDir) });
    ownedFixture(t).add(() => servers.close());
    const folder = path.join(stateDir, 'mirage', 'children');
    const file = path.join(folder, (await fs.readdir(folder))[0]);
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    return { stateDir, file, record, pid: record.groups[0].pid, port, answering, server: await answering() };
  };
  const [own, foreign] = await Promise.all([start('own'), start('foreign')]);
  const table = await processTable();
  for (const item of [own, foreign]) endAfter(t, (item.tree = treeOf(item.pid, table)));
  assert.deepEqual(await endLeftoverGroups(own.stateDir), { ended: [], kept: [] }, 'its owner, this process, runs');
  // As after a kill of the owner whose PID, and the PID of a second tree, went to other programs since.
  own.record.owner.identity = '1';
  own.record.groups.push({ name: 'reused', pid: foreign.pid, identity: null, marker: 'c'.repeat(32) });
  await fs.writeFile(own.file, JSON.stringify(own.record));
  assert.deepEqual(await endLeftoverGroups(own.stateDir), { ended: [{ name: 'ctso-app', pid: own.pid }], kept: [] });
  await assertEnded(own);
  await assertUntouched(foreign);
});

test('a terminated supervisor leaves nothing of its dev server behind', { skip: WINDOWS_ONLY }, async (t) => {
  const dir = await devServer(t);
  const { entry, port, answering } = await app(dir);
  const supervisor = spawn(process.execPath, [path.join(dir, 'supervisor.mjs'), JSON.stringify(entry)], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(supervisor, 'exit');
  ownedFixture(t).add(() => supervisor.kill());
  const [line] = await once(createInterface({ input: supervisor.stdout }), 'line');
  const wrapper = Number(line);
  const tree = treeOf(wrapper, await processTable());
  endAfter(t, tree);
  const server = await answering();
  // TerminateProcess, as taskkill /f and the task manager call it: no handler of the supervisor runs.
  supervisor.kill('SIGKILL');
  await exited;
  // The wrapper ends last, once its tree has ended.
  while (isAlive(wrapper)) await delay(50);
  await assertEnded({ tree, server, port });
});
