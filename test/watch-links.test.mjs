// @test-kind contract: linked source folders are watched by their real path and reported as configured, documented in mirage/docs/runtime-performance.md; no hosted behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, once } from 'node:events';
import chokidar from 'chokidar';
import { watchFiles } from '../lense/watch-files.mjs';
import { watchLinkedFolders } from '../lense/watch-links.mjs';
import { polls } from '../lense/watch-options.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const links = { timeout: SCENARIO_HANG_GUARD_MS, skip: process.platform === 'win32' && 'links need a privilege here' };
// Elsewhere chokidar watches every folder in any case, and follows the links itself.
const macOnly = { ...links, skip: process.platform !== 'darwin' && 'only macOS has one watch for a folder tree' };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A folder with `files` and `linked` (link: target); its path is the real one. */
function workspace(t, files, linked = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-links-')));
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (name) => path.join(dir, name);
  const write = (name, text = 'x') => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  for (const file of files) write(file);
  for (const [link, target] of Object.entries(linked)) fs.symlinkSync(at(target), at(link));
  return { dir, at, write, relink: (link, target) => relink(at(link), at(target)) };
}
/** Puts another link in place of `link`, in one step. */
function relink(link, target) {
  fs.symlinkSync(target, `${link}.next`);
  fs.renameSync(`${link}.next`, link);
}

/** The watcher of `roots` without the comparison that finds unreported changes, and what it reported. */
async function watching(t, { dir, at, write }, roots, options) {
  const watcher = watchFiles(roots.map(at), { ignoreInitial: true, ...options }, { checkDelay: 2 ** 30 });
  ownedFixture(t).add(() => watcher.close());
  const seen = [];
  watcher.on('all', (event, file) => seen.push(`${event} ${path.relative(dir, file)}`));
  await once(watcher, 'ready');
  const until = async (...expected) => {
    while (!t.signal.aborted && !expected.every((event) => seen.includes(event))) await pause(20);
    return seen.splice(0);
  };
  // macOS can drop a change made just after a watch opened or closed: it is written until it is reported.
  const edited = async (name, reported) => {
    for (let count = 0; !t.signal.aborted && !seen.includes(`change ${reported}`); count++) {
      if (count % 10 === 0) write(name, `edit ${count}`);
      await pause(20);
    }
    await pause(100);
    return new Set(seen.splice(0));
  };
  return { watcher, seen, until, edited };
}

/** Counts the watches that the process opens and closes. */
function countWatches(t) {
  const count = { opened: 0, closed: 0 };
  const { watch } = fs;
  t.mock.method(fs, 'watch', (...args) => {
    count.opened++;
    const handle = watch(...args);
    const { close } = handle;
    handle.close = () => {
      count.closed++;
      return close.call(handle);
    };
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return count;
}

test('a linked folder opens and closes one watch, however many folders it has', macOnly, async (t) => {
  const parts = Array.from({ length: 60 }, (_, index) => `real/part-${index}/a.yml`);
  const space = workspace(t, [...parts, 'root/a.yml'], { link: 'real', 'root/link': 'real' });
  const count = countWatches(t);
  for (const [root, expected] of [
    ['real', 1],
    ['link', 1],
    // The root and the link in it.
    ['root', 2],
  ]) {
    Object.assign(count, { opened: 0, closed: 0 });
    const { watcher } = await watching(t, space, [root]);
    assert.equal(count.opened, expected, root);
    await watcher.close();
    assert.equal(count.closed, expected, root);
  }
});

for (const [kind, root, name] of [
  ['folder', 'real', 'real'],
  ['linked root', 'link', 'link'],
  ['link in a root', 'root', 'root/sub/link'],
])
  test(`work below a ${kind} is reported with the configured path`, macOnly, async (t) => {
    const space = workspace(t, ['real/a/one.yml', 'real/skip/one.yml', 'root/sub/z.yml'], {
      link: 'real',
      'root/sub/link': 'real',
    });
    const asked = new Set();
    const ignored = (file) => {
      asked.add(path.relative(space.dir, file).split(path.sep)[0]);
      return path.basename(file) === 'skip';
    };
    const { until, edited } = await watching(t, space, [root], { ignored });
    assert.deepEqual(await edited('real/a/one.yml', `${name}/a/one.yml`), new Set([`change ${name}/a/one.yml`]));
    space.write('real/skip/one.yml', 'ignored');
    space.write('real/a/two.yml');
    await until(`add ${name}/a/two.yml`);
    fs.renameSync(space.at('real/a/two.yml'), space.at('real/a/three.yml'));
    await until(`unlink ${name}/a/two.yml`, `add ${name}/a/three.yml`);
    fs.rmSync(space.at('real/a/three.yml'));
    await until(`unlink ${name}/a/three.yml`);
    space.write('real/new/deep/four.yml');
    await until(`addDir ${name}/new`, `add ${name}/new/deep/four.yml`);
    fs.rmSync(space.at('real/new'), { recursive: true });
    const events = await until(`unlink ${name}/new/deep/four.yml`, `unlinkDir ${name}/new`);
    assert.ok(events.every((event) => !event.includes('skip')));
    assert.deepEqual([...asked].filter(Boolean), [root], 'the filter sees configured paths only');
  });

test('a link in a root that is replaced, removed or loses its target is followed', macOnly, async (t) => {
  const space = workspace(t, ['one/a/x.yml', 'one/first.yml', 'two/a/x.yml', 'two/second.yml', 'root/f/z.yml'], {
    'root/f/link': 'one',
  });
  const { seen, until, edited } = await watching(t, space, ['root']);
  await edited('one/a/x.yml', 'root/f/link/a/x.yml');
  space.relink('root/f/link', 'two');
  await until('unlink root/f/link/first.yml', 'add root/f/link/second.yml');
  await edited('two/a/x.yml', 'root/f/link/a/x.yml');
  space.write('one/a/x.yml', 'the earlier target');
  space.write('root/f/z.yml', 'later');
  await until('change root/f/z.yml');
  await pause(200);
  assert.deepEqual(seen, [], 'the earlier target is not watched');
  fs.rmSync(space.at('two'), { recursive: true });
  await until('unlink root/f/link/second.yml', 'unlinkDir root/f/link');
  space.write('two/again.yml');
  await until('add root/f/link/again.yml');
  // The folder with the link moves: the link is gone at one place and new at the other.
  fs.renameSync(space.at('root/f'), space.at('root/g'));
  await until('unlink root/f/link/again.yml', 'add root/g/link/again.yml');
  fs.rmSync(space.at('root/g/link'));
  await until('unlink root/g/link/again.yml', 'unlinkDir root/g/link');
});

test('roots that share a folder report a change once for each name', macOnly, async (t) => {
  const space = workspace(t, ['real/sub/one.yml'], { first: 'real', second: 'real', part: 'real/sub' });
  const { seen, until, edited } = await watching(t, space, [
    'first',
    'second',
    'part',
    'real',
    'real/sub',
    'first/sub',
  ]);
  const names = ['first/sub', 'second/sub', 'part', 'real/sub'];
  await edited('real/sub/one.yml', 'first/sub/one.yml');
  for (const [event, work] of [
    ['add', () => space.write('real/sub/two.yml')],
    ['change', () => space.write('real/sub/two.yml', 'longer')],
    ['unlink', () => fs.rmSync(space.at('real/sub/two.yml'))],
  ]) {
    work();
    const expected = names.map((name) => `${event} ${name}/two.yml`);
    const events = await until(...expected);
    await pause(200);
    assert.deepEqual([...events, ...seen.splice(0)].sort(), expected.sort());
  }
});

test('a link to a missing folder is ready and reports the folder once it is there', macOnly, async (t) => {
  const space = workspace(t, ['root/z.yml'], { link: 'later/real', 'root/none': 'nowhere', 'root/loop': 'root' });
  const { until, edited } = await watching(t, space, ['link', 'root']);
  await edited('root/z.yml', 'root/z.yml');
  space.write('later/real/a.yml');
  await until('add link/a.yml');
  await edited('later/real/a.yml', 'link/a.yml');
});

test('polling stays with chokidar', () => {
  assert.equal(polls({}, {}), false);
  assert.equal(polls({ usePolling: true }, {}), true);
  assert.equal(polls({}, { CHOKIDAR_USEPOLLING: '1' }), true);
  assert.equal(polls({ usePolling: true }, { CHOKIDAR_USEPOLLING: 'False' }), false);
});

/** Chokidar watchers that report only what the test emits. */
function silentChokidar(t) {
  const watchers = [];
  t.mock.method(chokidar, 'watch', (paths, options) => {
    const watcher = Object.assign(new EventEmitter(), { paths, options, closes: 0, getWatched: () => watcher.content });
    watcher.content = {};
    watcher.close = async () => void watcher.closes++;
    watchers.push(watcher);
    return watcher;
  });
  return watchers;
}

test('each linked folder has one watcher on its real path, and all its paths are translated', links, async (t) => {
  const { at } = workspace(t, ['real/a.yml', 'root/z.yml', 'inner/b.yml'], { link: 'real', 'root/deep': 'inner' });
  const watchers = silentChokidar(t);
  const filtered = [];
  const watcher = watchLinkedFolders([at('root'), at('link')], { ignored: (file) => void filtered.push(file) });
  const seen = [];
  for (const name of ['all', 'raw', 'ready']) watcher.on(name, (...args) => seen.push([name, ...args]));
  assert.deepEqual(
    watchers.map((item) => item.paths),
    [[at('root')], [at('real')]],
  );
  const [root, real] = watchers;
  real.options.ignored(at('real/a.yml'));
  assert.deepEqual(filtered, [at('link/a.yml')]);
  // chokidar finds the link while it reads the root.
  assert.equal(root.options.ignored(at('root/deep'), fs.lstatSync(at('root/deep'))), true);
  assert.deepEqual(watchers[2].paths, [at('inner')]);
  root.emit('ready');
  real.emit('ready');
  assert.deepEqual(seen, [], 'ready once all are');
  watchers[2].emit('ready');
  real.emit('raw', 'change', 'a.yml', { watchedPath: at('real') });
  watchers[2].emit('all', 'change', at('inner/b.yml'));
  assert.deepEqual(seen.splice(0), [
    ['ready'],
    ['raw', 'change', 'a.yml', { watchedPath: at('link') }],
    ['all', 'change', at('root/deep/b.yml')],
  ]);
  watchers[2].content = { [at('')]: ['inner'], [at('inner')]: ['b.yml'] };
  fs.rmSync(at('root/deep'));
  root.emit('raw', 'rename', 'deep', { watchedPath: at('root') });
  assert.deepEqual(seen.slice(0, 2), [
    ['all', 'unlink', at('root/deep/b.yml')],
    ['all', 'unlinkDir', at('root/deep')],
  ]);
  assert.equal(watchers[2].closes, 1);
  await watcher.close();
  assert.deepEqual([root.closes, real.closes, watchers[2].closes], [1, 1, 1]);
});

test('a runtime with a linked source folder reloads for an edit and closes its few watches', macOnly, async (t) => {
  const page = (copy) => `adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_copy: ${copy}\n`;
  const parts = Array.from({ length: 40 }, (_, index) => `real/web-files/part-${index}/note.txt`);
  const space = workspace(t, parts, { portal: 'real' });
  space.write('real/website.yml', 'adx_websiteid: contoso\nadx_name: Contoso\n');
  space.write('real/web-pages/home/Home.webpage.yml', page('one'));
  const count = countWatches(t);
  const app = await createSimulator({ sourceDir: space.at('portal'), projectRoot: space.dir, port: 0, watch: true });
  ownedFixture(t).add(() => app.close());
  for (let edit = 0; !t.signal.aborted && !app.portal.pages[0].html.startsWith('two'); edit++) {
    if (edit % 40 === 0) space.write('real/web-pages/home/Home.webpage.yml', page(`two ${edit}`));
    await pause(50);
  }
  await app.close();
  assert.equal(count.closed, count.opened);
  assert.ok(count.closed < parts.length, `${count.closed} watches for ${parts.length} folders`);
});
