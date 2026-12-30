// @test-kind contract: linked source folders are watched by their real path and reported as configured, documented in mirage/docs/runtime-performance.md; no hosted behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { watchFiles, watchPaths } from '../lense/watch-files.mjs';
import { polls } from '../lense/watch-options.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { recordedChokidar } from './helpers/recorded-chokidar.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
// The same logic runs on every system over a recorded chokidar, below; these tests use the real one and its events.
const macOnly = { ...guarded, skip: process.platform !== 'darwin' && 'only macOS has one watch for a folder tree' };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A folder with `files` and `linked` (link: target); its path is the real one. */
function workspace(t, files, linked = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-links-')));
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (name) => path.join(dir, name);
  const write = (name, text = 'x') => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  for (const file of files) write(file);
  // Windows: a junction, which needs no privilege.
  const link = (name, target) => fs.symlinkSync(at(target), at(name), 'junction');
  for (const [name, target] of Object.entries(linked)) link(name, target);
  const relink = (name, target) => {
    fs.unlinkSync(at(name));
    link(name, target);
  };
  return { dir, at, write, link, relink };
}

/** The watcher of `roots` and what it reported. The comparison that finds unreported changes runs once a second only while
 * a test waits: macOS can drop a change made just after a watch opened or closed. */
async function watching(t, { dir, at, write }, roots, options) {
  const watcher = watchFiles(roots.map(at), { ignoreInitial: true, ...options }, { checkDelay: 2 ** 30 });
  ownedFixture(t).add(() => watcher.close());
  const seen = [];
  watcher.on('all', (event, file) => seen.push(`${event} ${path.relative(dir, file)}`));
  await once(watcher, 'ready');
  // A file written in the millisecond in which the watcher became ready counts as read: when its event is lost as well,
  // nobody reports it.
  for (const readyAt = Date.now(); Date.now() <= readyAt + 1;);
  const when = async (reported) => {
    for (let count = 1; !t.signal.aborted && !reported(); count++) {
      if (count % 50 === 0) await watcher.check();
      await pause(20);
    }
  };
  const until = async (...expected) => {
    await when(() => expected.every((event) => seen.includes(event)));
    return seen.splice(0);
  };
  // For the same reason an edit is written until it is reported.
  const edited = async (name, reported) => {
    for (let count = 0; !t.signal.aborted && !seen.includes(`change ${reported}`); count++) {
      if (count % 10 === 0) write(name, `edit ${count}`);
      await pause(20);
    }
    await pause(100);
    return new Set(seen.splice(0));
  };
  return { watcher, seen, when, until, edited };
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
  const later = await until('change root/f/z.yml');
  await pause(200);
  // macOS can report one write twice; the earlier target would be named below the link.
  const others = [...later, ...seen.splice(0)].filter((event) => event !== 'change root/f/z.yml');
  assert.deepEqual(others, [], 'the earlier target is not watched');
  fs.rmSync(space.at('two'), { recursive: true });
  await until('unlink root/f/link/second.yml');
  space.write('two/again.yml');
  await until('add root/f/link/again.yml');
  // The folder with the link moves: the link is gone at one place and new at the other.
  fs.renameSync(space.at('root/f'), space.at('root/g'));
  await until('unlink root/f/link/again.yml', 'add root/g/link/again.yml');
  fs.rmSync(space.at('root/g/link'));
  await until('unlink root/g/link/again.yml');
});

test('roots that share a folder report a change once for each name', macOnly, async (t) => {
  // As Lense and Mirage do: a file that is seen while it is written changes twice.
  const awaitWriteFinish = { stabilityThreshold: 60, pollInterval: 20 };
  const space = workspace(t, ['real/sub/one.yml'], { first: 'real', second: 'real', part: 'real/sub' });
  const { seen, until, edited } = await watching(
    t,
    space,
    ['first', 'second', 'part', 'real', 'real/sub', 'first/sub'],
    { awaitWriteFinish },
  );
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

test('the files are compared after a watch opened or closed for a link', guarded, async (t) => {
  const space = workspace(t, ['one/a.yml', 'root/z.yml'], { 'root/link': 'one' });
  const recorder = recordedChokidar();
  const create = (roots, options) => watchPaths(roots, options, { platform: 'darwin', watch: recorder.watch });
  const watcher = watchFiles([space.at('root')], { ignoreInitial: true }, { create, checkDelay: 1 });
  ownedFixture(t).add(() => watcher.close());
  await once(watcher, 'compared');
  // Dropped by the system: only the comparison finds it.
  space.write('root/z.yml', 'longer');
  fs.unlinkSync(space.at('root/link'));
  const found = new Promise((resolve) => watcher.on('all', (_event, file) => file.endsWith('z.yml') && resolve()));
  recorder.changed(space.at('root/link'));
  await found;
});

test('polling stays with chokidar', () => {
  assert.equal(polls({}, {}), false);
  assert.equal(polls({ usePolling: true }, {}), true);
  assert.equal(polls({}, { CHOKIDAR_USEPOLLING: '1' }), true);
  assert.equal(polls({ usePolling: true }, { CHOKIDAR_USEPOLLING: 'False' }), false);
});

test(
  'a link in a root whose target is missing at the start is followed once the target is there',
  macOnly,
  async (t) => {
    const space = workspace(t, ['root/z.yml', 'kept/file.yml'], { 'root/link': 'later/real' });
    fs.symlinkSync(space.at('later/file.yml'), space.at('root/file.yml'));
    const { until, edited } = await watching(t, space, ['root']);
    await edited('root/z.yml', 'root/z.yml');
    space.write('later/real/a/one.yml');
    await until('add root/link/a/one.yml');
    await edited('later/real/a/one.yml', 'root/link/a/one.yml');
    space.write('later/file.yml');
    await until('add root/file.yml');
    await edited('later/file.yml', 'root/file.yml');
  },
);

test('Lense follows a linked source folder that leads elsewhere', guarded, async (t) => {
  const space = workspace(t, ['one/a.yml', 'one/only.yml', 'two/a.yml', 'two/more.yml'], { source: 'one' });
  const refreshed = new Set();
  const session = Object.assign(new EventEmitter(), {
    cfg: { sourceDir: space.at('source'), site: {} },
    rewriter: { unsupported: [] },
    refresh: () => {},
    rel: (file) => path.relative(space.dir, file).split(path.sep).join('/'),
  });
  session.on('refreshed', ({ files }) => files.forEach((file) => refreshed.add(session.rel(file))));
  const watcher = watchSources(session, { pages: () => [] }, { reload: false, gitWatch: false, log: () => {} });
  ownedFixture(t).add(() => watcher.close());
  await watcher.ready;
  await watcher.check();
  space.relink('source', 'two');
  const names = ['source/a.yml', 'source/only.yml', 'source/more.yml'];
  while (!t.signal.aborted && !names.every((name) => refreshed.has(name))) await pause(20);
  refreshed.clear();
  // The new target is watched; a change just after a watch opened can be dropped.
  for (let count = 0; !t.signal.aborted && !refreshed.has('source/a.yml'); count++) {
    if (count % 25 === 0) space.write('two/a.yml', `edit ${count}`);
    await pause(20);
  }
});

/** The watcher of macOS over a recorded chokidar: `did(name)` reports a change as chokidar does there. */
async function recorded(t, { dir, at }, roots, { platform = 'darwin', ignored, atomic } = {}) {
  const recorder = recordedChokidar({ atomic });
  const options = { ignoreInitial: true, ignored };
  const watcher = watchPaths(roots.map(at), options, { platform, watch: recorder.watch });
  ownedFixture(t).add(() => watcher.close());
  const seen = [];
  const slashed = (file) => path.relative(dir, file).split(path.sep).join('/');
  watcher.on('all', (event, file) => seen.push(`${event} ${slashed(file)}`));
  watcher.on('raw', (_event, name, { watchedPath }) => seen.push(`raw ${slashed(path.resolve(watchedPath, name))}`));
  await once(watcher, 'ready');
  const did = async (name) => {
    recorder.changed(at(name));
    // The watcher of a link that is found now reads its folder first.
    await new Promise((resolve) => setImmediate(resolve));
    return seen.splice(0).filter((event) => !event.startsWith('raw'));
  };
  return { recorder, watcher, seen, did };
}

test(
  'recorded: one watch for each linked folder, where chokidar opens one for each folder below it',
  guarded,
  async (t) => {
    const parts = Array.from({ length: 60 }, (_, index) => `real/part-${index}/a.yml`);
    const space = workspace(t, [...parts, 'root/a.yml'], { link: 'real', 'root/link': 'real' });
    for (const [platform, root, expected] of [
      ['darwin', 'real', 1],
      ['darwin', 'link', 1],
      ['darwin', 'root', 2],
      // chokidar itself, as before: the target and its 60 folders.
      ['other', 'link', 61],
      ['other', 'root', 62],
    ]) {
      const { recorder, watcher } = await recorded(t, space, [root], { platform });
      assert.equal(recorder.opened(), expected, `${platform} ${root}`);
      await watcher.close();
      assert.equal(recorder.closed(), expected, `${platform} ${root}`);
    }
  },
);

for (const [kind, root, name] of [
  ['linked root', 'link', 'link'],
  ['link in a root', 'root', 'root/sub/link'],
])
  test(
    `recorded: work below a ${kind} has the configured path in events, notices and the filter`,
    guarded,
    async (t) => {
      const space = workspace(t, ['real/a/one.yml', 'real/skip/one.yml', 'root/sub/z.yml'], {
        link: 'real',
        'root/sub/link': 'real',
      });
      const asked = new Set();
      const ignored = (file) => {
        asked.add(path.relative(space.dir, file).split(/[\\/]/)[0]);
        return path.basename(file) === 'skip';
      };
      const { recorder, seen, did } = await recorded(t, space, [root], { ignored });
      recorder.changed(space.at('real/a/one.yml'));
      assert.deepEqual(seen.splice(0), [`raw ${name}/a/one.yml`, `change ${name}/a/one.yml`]);
      space.write('real/a/two.yml');
      assert.deepEqual(await did('real/a/two.yml'), [`add ${name}/a/two.yml`]);
      fs.renameSync(space.at('real/a'), space.at('real/b'));
      assert.deepEqual(await did('real/a'), [
        `unlink ${name}/a/one.yml`,
        `unlink ${name}/a/two.yml`,
        `unlinkDir ${name}/a`,
      ]);
      assert.deepEqual(await did('real/b'), [`addDir ${name}/b`, `add ${name}/b/one.yml`, `add ${name}/b/two.yml`]);
      assert.deepEqual(await did('real/skip/one.yml'), []);
      assert.deepEqual([...asked], [root]);
    },
  );

test(
  'recorded: a link in a root that is replaced, moved or removed is followed, and its watch is closed',
  guarded,
  async (t) => {
    const space = workspace(t, ['one/first.yml', 'two/second.yml', 'root/f/z.yml'], { 'root/f/link': 'one' });
    const { recorder, did } = await recorded(t, space, ['root']);
    const open = () => recorder.opened() - recorder.closed();
    assert.equal(open(), 2);
    space.relink('root/f/link', 'two');
    assert.deepEqual(await did('root/f/link'), [
      'unlink root/f/link/first.yml',
      'unlinkDir root/f/link',
      'addDir root/f/link',
      'add root/f/link/second.yml',
    ]);
    assert.equal(open(), 2);
    assert.deepEqual(await did('one/first.yml'), [], 'the earlier target is not watched');
    fs.renameSync(space.at('root/f'), space.at('root/g'));
    assert.deepEqual((await did('root/f')).slice(0, 2), ['unlink root/f/link/second.yml', 'unlinkDir root/f/link']);
    assert.ok((await did('root/g')).includes('add root/g/link/second.yml'));
    fs.unlinkSync(space.at('root/g/link'));
    assert.deepEqual(await did('root/g/link'), ['unlink root/g/link/second.yml', 'unlinkDir root/g/link']);
    assert.equal(open(), 1);
  },
);

test('recorded: roots that share a folder report a change once for each name, and a loop ends', guarded, async (t) => {
  const space = workspace(t, ['real/one.yml'], { first: 'real', second: 'real', 'real/loop': 'real' });
  const { recorder, did } = await recorded(t, space, ['first', 'second', 'real', 'first/loop']);
  space.write('real/one.yml', 'longer');
  assert.deepEqual((await did('real/one.yml')).sort(), [
    'change first/loop/one.yml',
    'change first/one.yml',
    'change real/one.yml',
    'change second/one.yml',
  ]);
  assert.equal(recorder.opened(), 4, 'one for each root');
});

test('recorded: a link in a root is followed when its missing target appears', guarded, async (t) => {
  const space = workspace(t, ['root/z.yml'], { 'root/link': 'later' });
  const { recorder, seen } = await recorded(t, space, ['root']);
  assert.equal(recorder.opened(), 1);
  space.write('later/a.yml');
  while (!t.signal.aborted && !seen.includes('add root/link/a.yml')) await pause(20);
  assert.equal(recorder.opened(), 2);
});

for (const [when, files] of [
  ['is missing at the start', []],
  ['is there at the start', ['out/late.yml']],
]) {
  // A link to a file needs a privilege on Windows, where this watcher is not used.
  const linksFiles = { ...guarded, skip: process.platform === 'win32' };
  test(`recorded: a link to a file that ${when} is followed each time the file comes back`, linksFiles, async (t) => {
    const space = workspace(t, ['out/z.yml', 'root/z.yml', ...files], {});
    fs.symlinkSync(space.at('out/late.yml'), space.at('root/link.yml'));
    const { seen, did } = await recorded(t, space, ['root']);
    const target = 'out/late.yml';
    if (!files.length) {
      space.write(target);
      while (!t.signal.aborted && !seen.includes('add root/link.yml')) await pause(20);
      seen.length = 0;
    }
    for (let round = 0; round < 3; round++) {
      space.write(target, `edit ${round}`);
      assert.deepEqual(await did(target), ['change root/link.yml']);
      fs.rmSync(space.at(target));
      assert.deepEqual(await did(target), ['unlink root/link.yml']);
      space.write(target);
      assert.deepEqual(await did(target), ['add root/link.yml']);
    }
    fs.unlinkSync(space.at('root/link.yml'));
    assert.deepEqual(await did('root/link.yml'), ['unlink root/link.yml']);
  });

  for (const root of ['root', 'root/link.yml'])
    test(
      `a link to a file that ${when} is followed each time the file comes back, with the root ${root}`,
      macOnly,
      async (t) => {
        const space = workspace(t, ['out/z.yml', 'root/z.yml', ...files], { 'root/link.yml': 'out/late.yml' });
        const { until, edited } = await watching(t, space, [root]);
        if (!files.length) {
          space.write('out/late.yml');
          await until('add root/link.yml');
        }
        for (let round = 0; round < 2; round++) {
          await edited('out/late.yml', 'root/link.yml');
          fs.rmSync(space.at('out/late.yml'));
          await until('unlink root/link.yml');
          space.write('out/late.yml');
          await until('add root/link.yml');
        }
        await edited('out/late.yml', 'root/link.yml');
      },
    );
}

// What takes the place of what, and the events of the watcher underneath.
const REPLACED = [
  ['a file', 'a link', ['unlink', 'add']],
  ['a link', 'a file', ['unlink', 'add']],
  ['a link', 'another link', ['unlink', 'add']],
  ['a link without a target', 'a link', ['add']],
  ['a link without a target', 'a file', ['add']],
];
const OUT = ['out/one.yml', 'out/two.yml'];
function placeIn(space) {
  const targets = { 'a link': 'out/one.yml', 'another link': 'out/two.yml', 'a link without a target': 'out/none.yml' };
  return (kind, name) => {
    fs.rmSync(space.at(name), { force: true });
    if (kind === 'a file') space.write(name, 'its own text');
    else fs.symlinkSync(space.at(targets[kind]), space.at(name));
  };
}

for (const [before, after, expected] of REPLACED) {
  const linksFiles = { ...guarded, skip: process.platform === 'win32' };
  test(`recorded: ${before} that ${after} replaces is reported last as there`, linksFiles, async (t) => {
    const space = workspace(t, [...OUT, 'root/z.yml']);
    const place = placeIn(space);
    place(before, 'root/a.yml');
    const { recorder, seen, did } = await recorded(t, space, ['root'], { atomic: true });
    place(after, 'root/a.yml');
    const events = await did('root/a.yml');
    recorder.settle();
    assert.deepEqual(
      [...events, ...seen.splice(0)],
      expected.map((event) => `${event} root/a.yml`),
    );
    // The removal of the file itself is still reported.
    fs.rmSync(space.at('root/a.yml'));
    const removed = await did('root/a.yml');
    recorder.settle();
    assert.deepEqual([...removed, ...seen], ['unlink root/a.yml']);
  });

  test(`${before} that ${after} replaces is reported last as there`, macOnly, async (t) => {
    const space = workspace(t, [...OUT, 'root/z.yml']);
    const place = placeIn(space);
    place(before, 'root/a.yml');
    const { seen, when, until, edited } = await watching(t, space, ['root']);
    place(after, 'root/a.yml');
    await when(() => seen.some((event) => /^(add|change) /.test(event)));
    // chokidar reports in order: what it held back is out before the removal of a later file.
    space.write('root/later.yml');
    await edited('root/later.yml', 'root/later.yml').then((events) => seen.unshift(...events));
    fs.rmSync(space.at('root/later.yml'));
    const own = (await until('unlink root/later.yml')).filter((event) => event.endsWith(' root/a.yml'));
    assert.notEqual(own.at(-1), 'unlink root/a.yml');
    const watched = { 'a file': 'root/a.yml', 'a link': 'out/one.yml', 'another link': 'out/two.yml' }[after];
    await edited(watched, 'root/a.yml');
  });
}

test('recorded: a removal that is noticed before the link comes is not reported after the link', guarded, async (t) => {
  // Folders: Windows links those without a privilege. The file lies in both.
  const space = workspace(t, ['one/a.yml', 'one/b.yml', 'two/a.yml', 'root/z.yml', 'root/f/a.yml', 'root/f/b.yml']);
  const { recorder, seen, did } = await recorded(t, space, ['root'], { atomic: true });
  fs.rmSync(space.at('root/f'), { recursive: true });
  assert.deepEqual(await did('root/f'), ['unlinkDir root/f']);
  space.link('root/f', 'two');
  assert.deepEqual(await did('root/f'), ['addDir root/f', 'add root/f/a.yml']);
  recorder.settle();
  assert.deepEqual(seen, ['unlink root/f/b.yml'], 'the file that is not in the new folder');
});

/** watchFiles() of macOS over a recorded chokidar. An event is lost when the test does not name its file; `compared()`
 * runs the comparison. While `gate.closed`, a new watcher does not start before `gate.open()`. */
async function comparing(t, { dir, at }, roots) {
  const waiting = [];
  const gate = {
    closed: false,
    open() {
      gate.closed = false;
      for (const start of waiting.splice(0)) start();
    },
  };
  const recorder = recordedChokidar({ begin: (start) => (gate.closed ? waiting.push(start) : queueMicrotask(start)) });
  const create = (paths, options) => watchPaths(paths, options, { platform: 'darwin', watch: recorder.watch });
  const watcher = watchFiles(roots.map(at), { ignoreInitial: true }, { create, checkDelay: 2 ** 30 });
  ownedFixture(t).add(() => watcher.close());
  const seen = [];
  watcher.on('all', (event, file) => seen.push(`${event} ${path.relative(dir, file).split(path.sep).join('/')}`));
  await once(watcher, 'ready');
  const taken = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return seen.splice(0);
  };
  const did = (name) => {
    recorder.changed(at(name));
    return taken();
  };
  const compared = async () => {
    await watcher.check();
    return taken();
  };
  return { recorder, gate, did, compared };
}

// Folders, because Windows links those without a privilege: `root/f` leads to `one`, `two` or `three`.
const FOLDERS = ['one/a.yml', 'two/a.yml', 'three/a.yml', 'root/z.yml'];
async function followsOnly(space, { did }, target) {
  for (const name of ['one', 'two', 'three']) {
    space.write(`${name}/a.yml`, `a later edit of ${name}`);
    assert.deepEqual(await did(`${name}/a.yml`), name === target ? ['change root/f/a.yml'] : [], name);
  }
}
const lastOf = (events) => events.findLast((event) => event.endsWith(' root/f/a.yml'));

for (const [when, compareFirst] of [
  ['before the first comparison', false],
  ['after it', true],
])
  test(`recorded: a link that leads elsewhere is followed when its event is lost ${when}`, guarded, async (t) => {
    const space = workspace(t, FOLDERS, { 'root/f': 'one' });
    const watcher = await comparing(t, space, ['root']);
    if (compareFirst) assert.deepEqual(await watcher.compared(), []);
    space.relink('root/f', 'two');
    assert.match(lastOf(await watcher.compared()) ?? 'nothing', /^(?:add|change) /);
    await followsOnly(space, watcher, 'two');
    assert.equal(watcher.recorder.opened() - watcher.recorder.closed(), 2);
  });

for (const lost of [false, true])
  test(
    `recorded: a link replaced before its new target is watched${lost ? ', without an event,' : ''} is followed to the last one`,
    guarded,
    async (t) => {
      const space = workspace(t, FOLDERS, { 'root/f': 'one' });
      const watcher = await comparing(t, space, ['root']);
      await watcher.compared();
      watcher.gate.closed = true;
      space.relink('root/f', 'two');
      const events = await watcher.did('root/f');
      space.relink('root/f', 'three');
      if (!lost) events.push(...(await watcher.did('root/f')));
      watcher.gate.open();
      events.push(...(await watcher.compared()));
      assert.match(lastOf(events) ?? 'nothing', /^(?:add|change) /);
      await followsOnly(space, watcher, 'three');
    },
  );

test(
  'recorded: a link that took the place of a folder or is new is followed when its event is lost',
  guarded,
  async (t) => {
    const space = workspace(t, [...FOLDERS, 'root/f/a.yml', 'root/f/only.yml'], { 'root/g': 'three' });
    const watcher = await comparing(t, space, ['root']);
    await watcher.compared();
    fs.rmSync(space.at('root/f'), { recursive: true });
    space.link('root/f', 'one');
    // A link inside a linked folder.
    space.link('three/deep', 'two');
    const events = await watcher.compared();
    assert.match(lastOf(events), /^(?:add|change) /);
    assert.ok(events.includes('unlink root/f/only.yml'));
    assert.ok(events.includes('add root/g/deep/a.yml'));
    space.write('one/a.yml', 'a later edit');
    assert.deepEqual(await watcher.did('one/a.yml'), ['change root/f/a.yml']);
    space.write('two/a.yml', 'a later edit');
    assert.deepEqual(await watcher.did('two/a.yml'), ['change root/g/deep/a.yml']);
  },
);

/** From `refuse()` on, every look at a file below `folder` fails with `code`, as with a folder that denies the user. */
function lockable(t, folder, code) {
  let locked = false;
  for (const name of ['statSync', 'lstatSync', 'readlinkSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...rest) => {
      if (locked && String(file).startsWith(folder + path.sep)) throw Object.assign(new Error('Refused.'), { code });
      return original.call(fs, file, ...rest);
    });
  }
  return { refuse: () => (locked = true), allow: () => (locked = false) };
}

test('recorded: a link whose folder became a file is reported as removed', guarded, async (t) => {
  const space = workspace(t, ['one/a.yml', 'root/f/z.yml', 'root/y.yml'], { 'root/f/link': 'one' });
  const { recorder, did } = await recorded(t, space, ['root']);
  fs.unlinkSync(space.at('root/f/link'));
  fs.rmSync(space.at('root/f'), { recursive: true });
  space.write('root/f', 'a file now');
  assert.deepEqual((await did('root/f')).slice(0, 2), ['unlink root/f/link/a.yml', 'unlinkDir root/f/link']);
  assert.equal(recorder.opened() - recorder.closed(), 1, 'the target is not watched any more');
  space.write('root/y.yml', 'longer');
  assert.deepEqual(await did('root/y.yml'), ['change root/y.yml']);
});

for (const code of ['EACCES', 'EPERM'])
  test(`recorded: a link that cannot be looked at (${code}) is not removed until it is`, guarded, async (t) => {
    const space = workspace(t, ['one/a.yml', 'root/f/z.yml'], { 'root/f/link': 'one', 'root/f/empty': 'later' });
    const { did } = await recorded(t, space, ['root']);
    const folder = lockable(t, space.at('root/f'), code);
    folder.refuse();
    assert.deepEqual(await did('root/f'), ['change root/f']);
    folder.allow();
    space.write('one/a.yml', 'longer');
    assert.deepEqual(await did('one/a.yml'), ['change root/f/link/a.yml']);
    fs.unlinkSync(space.at('root/f/link'));
    assert.deepEqual(await did('root/f/link'), ['unlink root/f/link/a.yml', 'unlinkDir root/f/link']);
  });

test('a root below a file does not stop the start', guarded, async (t) => {
  const space = workspace(t, ['root/a.yml']);
  const watcher = watchPaths([space.at('root/a.yml/none')], { ignoreInitial: true }, { platform: 'darwin' });
  ownedFixture(t).add(() => watcher.close());
  await once(watcher, 'ready');
});

test('a folder added to a closed watcher opens no watch', guarded, async (t) => {
  const space = workspace(t, ['real/a.yml', 'root/z.yml'], { link: 'real' });
  const { recorder, watcher } = await recorded(t, space, ['root']);
  await watcher.close();
  watcher.add([space.at('link'), space.at('real')]);
  // The stand-in opens its watches after the call, as chokidar does.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(recorder.opened(), recorder.closed());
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
