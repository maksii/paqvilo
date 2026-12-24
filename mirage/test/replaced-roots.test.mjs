// @test-kind contract: Mirage's own source watcher follows a replaced source folder, documented in mirage/docs/bootstrap-and-sources.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import chokidar from 'chokidar';
import { createSimulator } from '../server.mjs';
import { watchPaths } from '../../lense/watch-files.mjs';
import { watchReplacedRoots } from '../lib/replaced-roots.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
// Windows has its own watcher for replaced folders, and refuses to rename a folder while chokidar watches one in it.
const chokidarOnly = {
  ...guarded,
  skip: process.platform === 'win32' && 'the watcher of source-watcher.mjs is tested in startup-cost.test.mjs',
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function workspace(t) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-replaced-')));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  };
  return { dir, owned, write };
}
/** Writes until the watcher reports the file: the platform can drop a change made just after a watch starts. */
async function reported(t, events, file, write) {
  for (let count = 0; !t.signal.aborted && !events.includes(file); count++) {
    if (count % 10 === 0) await write(`${count}`);
    await pause(20);
  }
}

test('a folder added after the close is neither watched nor polled', guarded, async (t) => {
  const { dir, write } = await workspace(t);
  await write('root/a.xml', '1');
  await write('more/b.xml', '1');
  const added = [];
  const create = () =>
    Object.assign(new EventEmitter(), { add: (paths) => added.push(...paths), close: async () => {} });
  const watcher = watchReplacedRoots([path.join(dir, 'root')], create);
  await watcher.close();
  const polled = t.mock.method(fsSync, 'watchFile', () => {});
  watcher.add([path.join(dir, 'more')]);
  assert.deepEqual([added, polled.mock.callCount()], [[], 0]);
});

test('the links that a comparison found reach the watcher underneath', guarded, async (t) => {
  const { dir, owned, write } = await workspace(t);
  await write('root/a.xml', '1');
  const asked = [];
  const create = () =>
    Object.assign(new EventEmitter(), { relink: (links) => asked.push(links), close: async () => {} });
  const watcher = watchReplacedRoots([path.join(dir, 'root')], create);
  owned.add(() => watcher.close());
  const links = [path.join(dir, 'root/link')];
  watcher.relink(links);
  assert.deepEqual(asked, [links]);
});

const REPLACEMENTS = {
  'renamed away': async ({ dir }) => {
    await fs.rename(path.join(dir, 'up/root'), path.join(dir, 'up/old'));
    await fs.rename(path.join(dir, 'next'), path.join(dir, 'up/root'));
  },
  deleted: async ({ dir }) => {
    await fs.rm(path.join(dir, 'up/root'), { recursive: true });
    await pause(60);
    await fs.rename(path.join(dir, 'next'), path.join(dir, 'up/root'));
  },
  'moved with its parent folder': async ({ dir }) => {
    await fs.rename(path.join(dir, 'up'), path.join(dir, 'old'));
    await fs.mkdir(path.join(dir, 'up'));
    await fs.rename(path.join(dir, 'next'), path.join(dir, 'up/root'));
  },
  'put back as the same folder': async ({ dir }) => {
    await fs.rename(path.join(dir, 'up/root'), path.join(dir, 'up/old'));
    await pause(200);
    await fs.rename(path.join(dir, 'up/old'), path.join(dir, 'up/root'));
  },
};
for (const [how, replace] of Object.entries(REPLACEMENTS))
  test(`a source folder ${how} is reported and stays watched`, chokidarOnly, async (t) => {
    const { dir, owned, write } = await workspace(t);
    await write('up/root/a/one.xml', '1');
    await write('next/a/one.xml', '2');
    const root = path.join(dir, 'up/root');
    const file = path.join(root, 'a/one.xml');
    const watcher = watchReplacedRoots([root], (paths) => chokidar.watch(paths, { ignoreInitial: true }), {
      interval: 20,
    });
    owned.add(() => watcher.close());
    const events = [];
    watcher.on('all', (event, changed) => events.push(event === 'addDir' && changed === root ? 'root' : changed));
    await once(watcher, 'ready');
    await reported(t, events, file, (text) => write('up/root/a/one.xml', text));
    // Changes beside and inside the folder are not a replacement.
    await write('up/beside.txt', '1');
    await write('up/root/b/two.xml', '1');
    await pause(100);
    assert.ok(!events.includes('root'));
    await replace({ dir });
    while (!t.signal.aborted && !events.includes('root')) await pause(20);
    events.length = 0;
    await reported(t, events, file, (text) => write('up/root/a/one.xml', text));
  });

test('a link that leads to another folder is reported', chokidarOnly, async (t) => {
  const { dir, owned, write } = await workspace(t);
  await write('first/one.xml', '1');
  await write('second/one.xml', '2');
  const root = path.join(dir, 'current');
  await fs.symlink(path.join(dir, 'first'), root);
  const watcher = watchReplacedRoots([root], (paths) => chokidar.watch(paths, { ignoreInitial: true }), {
    interval: 20,
  });
  owned.add(() => watcher.close());
  const events = [];
  watcher.on('all', (_event, changed) => events.push(changed));
  await once(watcher, 'ready');
  await fs.symlink(path.join(dir, 'second'), path.join(dir, 'link'));
  await fs.rename(path.join(dir, 'link'), root);
  while (!t.signal.aborted && !events.includes(root)) await pause(20);
  await reported(t, events, path.join(root, 'one.xml'), (text) => write('second/one.xml', text));
});

/** `current` is a root that is a link to `first`, a file or a folder. `edit(name)` changes the content of that target. */
async function linkedRoot(t, kind) {
  const { dir, owned, write } = await workspace(t);
  const at = (name) => path.join(dir, name);
  const inside = kind === 'folder' ? '/one.xml' : '';
  const edit = (name) => write(`${name}${inside}`, `a later edit of ${name}`);
  // The next target is older than the one before.
  for (const name of ['third', 'second', 'first']) await write(`${name}${inside}`, name);
  await fs.mkdir(at('links'));
  const root = at('links/current');
  const lead = async (name) => {
    await fs.rm(root, { force: true });
    await fs.symlink(at(name), root, 'junction');
  };
  await lead('first');
  return { at, owned, root, edited: path.join(root, inside), inside, edit, lead };
}
/** A stand-in for chokidar.watch(). Its watch stays with what each path led to when it began, as those of the system do.
 * While `gate.closed`, a new watcher does not begin before `gate.open()`. */
function watchesOfTargets() {
  const live = new Set();
  const waiting = [];
  const gate = {
    closed: false,
    open() {
      gate.closed = false;
      for (const begin of waiting.splice(0)) begin();
    },
  };
  const watch = (paths) => {
    const watcher = Object.assign(new EventEmitter(), {
      getWatched: () => ({}),
      close: async () => live.delete(watcher),
    });
    const begin = () => {
      watcher.targets = paths.map((name) => [name, fsSync.realpathSync.native(name)]);
      live.add(watcher);
      watcher.emit('ready');
    };
    if (gate.closed) waiting.push(begin);
    else queueMicrotask(begin);
    return watcher;
  };
  /** The system reports a change of the real path `file`. */
  const changed = (file) => {
    for (const watcher of live)
      for (const [name, target] of watcher.targets)
        if (file === target || file.startsWith(target + path.sep))
          watcher.emit('all', 'change', path.join(name, path.relative(target, file)));
  };
  return { watch, live, gate, changed };
}

for (const platform of ['darwin', 'linux'])
  for (const kind of ['file', 'folder']) {
    // A link to a file needs a privilege on Windows.
    const links = { ...guarded, skip: kind === 'file' && process.platform === 'win32' };
    test(`a root that is a link is followed to another ${kind} (${platform})`, links, async (t) => {
      const { at, owned, root, edited, inside, edit, lead } = await linkedRoot(t, kind);
      const looks = [];
      t.mock.method(fsSync, 'watchFile', (_file, _options, look) => looks.push(look));
      const { watch, live, gate, changed } = watchesOfTargets();
      const watcher = watchReplacedRoots([root], (paths) =>
        watchPaths(paths, { ignoreInitial: true }, { platform, watch }),
      );
      owned.add(() => watcher.close());
      const events = [];
      watcher.on('all', (event, file) => events.push([event, file]));
      await once(watcher, 'ready');
      const look = () => Promise.all(looks.map((each) => each()));
      const followsOnly = async (target) => {
        for (const name of ['first', 'second', 'third']) {
          await edit(name);
          changed(at(name) + inside.split('/').join(path.sep));
          assert.deepEqual(events.splice(0), name === target ? [['change', path.normalize(edited)]] : [], name);
        }
      };
      const found = [kind === 'file' ? 'add' : 'addDir', root];
      await look();
      await followsOnly('first');
      await look();
      assert.deepEqual(events, [], 'an edit is no replacement');
      await lead('second');
      await look();
      assert.deepEqual(events.splice(0), [found]);
      await followsOnly('second');
      // Once more, while the watch of the new target begins.
      await lead('first');
      gate.closed = true;
      const looked = look();
      while (live.size && !t.signal.aborted) await new Promise((resolve) => setImmediate(resolve));
      await lead('third');
      const again = look();
      gate.open();
      await Promise.all([looked, again]);
      assert.deepEqual(events.pop(), found);
      events.length = 0;
      await followsOnly('third');
      assert.equal(live.size, 1);
    });
  }

const MANIFEST =
  '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>';
const table = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><attributes><attribute PhysicalName="${name}id"><Name>${name}id</Name><LogicalName>${name}id</LogicalName><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>`;
for (const kind of ['power-pages', 'dataverse-api'])
  test(`a ${kind} runtime reloads sources whose folders were replaced`, guarded, async (t) => {
    const { dir, owned, write } = await workspace(t);
    const page = (copy) => `adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_copy: ${copy}\n`;
    for (const [folder, name, copy] of [
      ['', 'x_first', 'one'],
      ['next-', 'x_second', 'two'],
    ]) {
      await write(`${folder}portal/website.yml`, 'adx_websiteid: contoso\nadx_name: Contoso\n');
      await write(`${folder}portal/web-pages/home/Home.webpage.yml`, page(copy));
      await write(`${folder}solution/Other/Solution.xml`, MANIFEST);
      await write(`${folder}solution/Entities/${name}/Entity.xml`, table(name));
    }
    const app = await createSimulator({
      ...(kind === 'power-pages' ? { sourceDir: path.join(dir, 'portal') } : { runtime: { kind } }),
      projectRoot: dir,
      solutionRoots: [path.join(dir, 'solution')],
      port: 0,
      watch: true,
    });
    owned.add(() => app.close());
    const eventually = async (check, again) => {
      for (let count = 1; !t.signal.aborted && !check(); count++) {
        // The platform can drop a change made just after a watch starts.
        if (count % 40 === 0) await again?.(count);
        await pause(50);
      }
    };
    for (const folder of kind === 'power-pages' ? ['solution', 'portal'] : ['solution']) {
      await fs.rename(path.join(dir, folder), path.join(dir, `old-${folder}`));
      await fs.rename(path.join(dir, `next-${folder}`), path.join(dir, folder));
    }
    await eventually(() => app.store.state.mappings.x_second);
    if (kind === 'power-pages') await eventually(() => app.portal.pages[0].html === 'two');
    await app.reload();
    const add = (count) => write('solution/Entities/x_third/Entity.xml', `${table('x_third')}<!-- ${count} -->`);
    await add(0);
    await eventually(() => app.store.state.mappings.x_third, add);
  });
