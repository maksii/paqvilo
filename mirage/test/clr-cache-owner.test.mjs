// @test-kind contract: Paqvilo's cache rule: a start removes the CLR folders of ended processes only, whatever PID they had
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { lockHost, processIdentity } from '../../lense/process-identity.mjs';
import { makeClrDirectory, releaseClrDirectory, sweepClrDirectories } from '../lib/clr-cache-owner.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrProject } from './support/clr-solution.mjs';

const DAY = 24 * 60 * 60 * 1000;

async function cache(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-owner-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const folder = async (name) => {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'Contoso.Plugins.dll'), 'invented');
  };
  // The folders and the record another process left: `owner` is the text or value of its record.
  const left = async (tag, owner) => {
    for (const kind of ['pool', 'run', 'a'.repeat(32)]) await folder(`clr-${kind}-${tag}-AbCd12`);
    if (owner !== undefined)
      await fs.writeFile(
        path.join(root, `owner-${tag}.json`),
        typeof owner === 'string' ? owner : JSON.stringify(owner),
      );
  };
  const tags = async () =>
    [
      ...new Set((await fs.readdir(root)).map((name) => /[0-9a-f]{8}(?=-|\.json)/.exec(name.slice(-20))?.[0] ?? name)),
    ].sort();
  return { root, folder, left, tags };
}

async function runningProcess(t) {
  const child = spawn(process.execPath, ['-e', "console.log('up'); process.stdin.resume()"], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  await once(child.stdout, 'data');
  const end = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  };
  ownedFixture(t).add(end);
  return { pid: child.pid, identity: processIdentity(child.pid), end };
}

test('a folder names its owner, and the owner record goes with the last folder', async (t) => {
  const { root } = await cache(t);
  const pool = makeClrDirectory(root, 'clr-pool-'),
    run = makeClrDirectory(root, 'clr-run-');
  const [record] = (await fs.readdir(root)).filter((name) => name.startsWith('owner-'));
  const tag = record.slice(6, -5);
  assert.match(path.basename(pool), new RegExp(`^clr-pool-${tag}-.{6}$`));
  assert.match(path.basename(run), new RegExp(`^clr-run-${tag}-.{6}$`));
  const { machine, ...written } = JSON.parse(await fs.readFile(path.join(root, record), 'utf8'));
  assert.equal(typeof machine, process.platform === 'darwin' ? 'string' : 'undefined');
  assert.deepEqual(written, {
    host: lockHost(),
    pid: process.pid,
    identity: processIdentity(process.pid),
  });
  assert.deepEqual(await sweepClrDirectories(root), { removed: [], held: [] }, 'the own folders stay');
  await fs.rmdir(pool);
  releaseClrDirectory(pool);
  assert.deepEqual((await fs.readdir(root)).sort(), [path.basename(run), record].sort());
  await fs.rmdir(run);
  releaseClrDirectory(run);
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok((await fs.readdir(path.dirname(makeClrDirectory(root, 'clr-pool-')))).length === 2, 'a new record');
});

test('only the folders of a process that ended are removed: a reused PID neither protects nor endangers one', async (t) => {
  const { root, folder, left, tags } = await cache(t);
  const live = await runningProcess(t),
    ended = await runningProcess(t);
  await ended.end();
  const host = lockHost();
  await left('00000001', { host, pid: ended.pid, identity: ended.identity });
  await left('00000002', { host, pid: live.pid, identity: live.identity });
  // The PID of the ended owner now belongs to another program, started at another time.
  await left('00000003', { host, pid: live.pid, identity: ended.identity + ' earlier' });
  // The start of the owner could not be read when it was recorded: a running PID keeps the folders.
  await left('00000004', { host, pid: live.pid, identity: null });
  await left('00000005', { host: 'other/contoso-host', pid: ended.pid, identity: ended.identity });
  await folder('keep');
  await folder('clr-pool-notes');
  const { removed, held } = await sweepClrDirectories(root);
  assert.equal(removed.length, 6);
  assert.deepEqual(held, []);
  assert.deepEqual(await tags(), ['00000002', '00000004', '00000005', 'clr-pool-notes', 'keep']);
  await live.end();
  await sweepClrDirectories(root);
  assert.deepEqual(await tags(), ['00000005', 'clr-pool-notes', 'keep']);
});

test(
  'after the host name of a Mac changed, the folders of its ended processes are removed and no others',
  { skip: process.platform !== 'darwin' && 'only macOS changes the host name with the network' },
  async (t) => {
    const { root, left, tags } = await cache(t);
    const live = await runningProcess(t);
    const own = makeClrDirectory(root, 'clr-pool-');
    const record = (await fs.readdir(root)).find((name) => name.startsWith('owner-'));
    const { machine } = JSON.parse(await fs.readFile(path.join(root, record), 'utf8'));
    await fs.rmdir(own);
    releaseClrDirectory(own);
    const host = 'darwin/contoso-earlier-name';
    await left('00000001', { host, machine, pid: 2 ** 30, identity: 'ended' });
    await left('00000002', { host, machine, pid: live.pid, identity: live.identity });
    // Another Mac on a shared folder: its processes cannot be judged here.
    await left('00000003', { host, machine: 'f'.repeat(32), pid: 2 ** 30, identity: 'ended' });
    await left('00000004', { host, pid: 2 ** 30, identity: 'ended' });
    await sweepClrDirectories(root);
    assert.deepEqual(await tags(), ['00000002', '00000003', '00000004']);
  },
);

test('a folder without a readable owner record is removed only when no process of its time can still run', async (t) => {
  const { root, folder, left, tags } = await cache(t);
  // Names of an older version, a record cut short by a kill, and a folder whose record is gone.
  await folder(`clr-${'b'.repeat(64)}-AbCd12`);
  await folder('clr-pool-AbCd12');
  await folder('clr-run-AbCd12');
  await left('00000006', '{"host":');
  await left('00000007');
  const now = Date.now();
  const before = await tags();
  await sweepClrDirectories(root);
  await sweepClrDirectories(root, { now: now + 30 * DAY, bootedAt: now - DAY });
  await sweepClrDirectories(root, { now: now + 6 * DAY, bootedAt: now + 5 * DAY });
  assert.deepEqual(await tags(), before, 'made after the computer started, or less than a week ago');
  const { removed } = await sweepClrDirectories(root, { now: now + 8 * DAY, bootedAt: now + 5 * DAY });
  assert.equal(removed.length, 9);
  assert.deepEqual(await fs.readdir(root), []);
});

test('a folder another process holds open is left with its record, and the next sweep removes it', async (t) => {
  const { root, left } = await cache(t);
  await left('00000008', { host: lockHost(), pid: 2 ** 30, identity: 'ended' });
  const refused = (file, options) =>
    path.basename(file).startsWith('clr-pool-')
      ? Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' }))
      : fs.rm(file, options);
  const first = await sweepClrDirectories(root, { remove: refused });
  assert.deepEqual([first.removed.length, first.held], [2, ['clr-pool-00000008-AbCd12']]);
  assert.deepEqual((await fs.readdir(root)).sort(), ['clr-pool-00000008-AbCd12', 'owner-00000008.json']);
  assert.deepEqual((await sweepClrDirectories(root)).removed, ['clr-pool-00000008-AbCd12']);
  assert.deepEqual(await fs.readdir(root), []);
});

test(
  'a link with the name of a CLR folder is not followed or removed',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, folder } = await cache(t);
    await folder('keep');
    await fs.symlink(path.join(root, 'keep'), path.join(root, 'clr-pool-00000009-AbCd12'));
    await fs.writeFile(
      path.join(root, 'owner-00000009.json'),
      JSON.stringify({ host: lockHost(), pid: 2 ** 30, identity: 'ended' }),
    );
    assert.deepEqual((await sweepClrDirectories(root)).removed, []);
    assert.deepEqual((await fs.readdir(path.join(root, 'keep'))).length, 1);
  },
);

test('processes that start at once leave the folders of each other alone', async (t) => {
  const { root, left } = await cache(t);
  await left('0000000a', { host: lockHost(), pid: 2 ** 30, identity: 'ended' });
  const starter = path.join(root, 'starter.mjs');
  await fs.writeFile(
    starter,
    `import fs from 'node:fs';
import { makeClrDirectory, releaseClrDirectory, sweepClrDirectories } from ${JSON.stringify(new URL('../lib/clr-cache-owner.mjs', import.meta.url).href)};
process.once('message', async (root) => {
  const own = [];
  for (let round = 0; round < 25; round++) {
    const sweep = sweepClrDirectories(root);
    const directory = makeClrDirectory(root, 'clr-pool-');
    fs.writeFileSync(directory + '/file', 'x');
    own.push(directory);
    if (round % 3 === 0) { fs.rmSync(own[0], { recursive: true }); releaseClrDirectory(own.shift()); }
    await sweep;
  }
  process.send(own.every((directory) => fs.existsSync(directory + '/file')));
});
setInterval(() => {}, 1000); // runs until it is killed
process.send('ready');
`,
  );
  const starters = Array.from({ length: 3 }, () => fork(starter));
  ownedFixture(t).add(() => starters.forEach((child) => child.kill('SIGKILL')));
  await Promise.all(starters.map((child) => once(child, 'message')));
  const answers = starters.map((child) => once(child, 'message'));
  for (const child of starters) child.send(root);
  assert.deepEqual(
    (await Promise.all(answers)).map(([intact]) => intact),
    [true, true, true],
  );
  assert.ok(!(await fs.readdir(root)).some((name) => name.includes('0000000a')), 'the ended owner is swept');
  const exits = starters.map((child) => once(child, 'exit'));
  for (const child of starters) child.kill('SIGKILL');
  await Promise.all(exits);
  await sweepClrDirectories(root);
  assert.deepEqual(await fs.readdir(root), ['starter.mjs']);
});

for (const [name, host] of [
  ['portal', {}],
  ['project', { sourceDir: undefined, runtime: { kind: 'dataverse-api' } }],
])
  test(
    `after a kill and a restart only the folders of running runtimes exist: ${name}`,
    { skip: CLR_SKIP },
    async (t) => {
      const { dir, options } = await clrProject(t, {
        types: ['Stamp'],
        source: `public sealed class Stamp : Step {
        protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
          ((Entity)ctx.InputParameters["Target"])["x_name"] = "Stamped";
        }
      }`,
        steps: [{ n: 20, type: 'Stamp', entity: 'x_item', stage: 20 }],
      });
      const initial = {
        version: 1,
        mappings: {
          x_item: { entitySet: 'x_items', idColumn: 'x_itemid', fields: { x_name: { dataverseType: 'nvarchar' } } },
        },
        tables: { x_item: [] },
        permissions: [],
        plugins: [],
      };
      const settings = { ...options, ...host, initial, projectRoot: dir };
      const root = path.join(dir, '.paqvilo', 'plugin-assemblies');
      const stamped = async (app, id) => {
        await app.store.create('x_item', { x_itemid: clrId(id) }, { admin: true });
        return app.store.tableRows('x_item').at(-1).x_name;
      };
      const folders = async () => (await fs.readdir(root)).sort();
      const start = async (stateFile) => {
        const app = await createSimulator({ ...settings, stateFile: path.join(dir, stateFile) });
        ownedFixture(t).add(() => app.close());
        return app;
      };
      // Another runtime of the same project keeps running through all of this.
      const other = await start('other.json');
      assert.equal(await stamped(other, 1), 'Stamped');
      const live = await folders();
      assert.equal(live.length, 3, 'the prepared assembly, the host and the owner record');

      const killed = fork(fileURLToPath(new URL('./support/clr-runtime-child.mjs', import.meta.url)));
      ownedFixture(t).add(() => killed.kill('SIGKILL'));
      killed.send({ ...settings, stateFile: path.join(dir, 'killed.json'), row: { x_itemid: clrId(2) } });
      assert.deepEqual(await once(killed, 'message'), ['Stamped', undefined]);
      const exited = once(killed, 'exit');
      killed.kill('SIGKILL');
      await exited;
      assert.equal((await folders()).length, 6);

      const app = await start('killed.json');
      assert.equal(await stamped(app, 3), 'Stamped');
      await app.close();
      assert.deepEqual(await folders(), live);
      assert.equal(await stamped(other, 4), 'Stamped');
      await other.close();
      assert.deepEqual(await folders(), []);
    },
  );
