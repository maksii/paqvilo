// @test-kind contract: a source change that the operating system does not report is found by comparing the watched files, and announced once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import chokidar from 'chokidar';
import { watchFiles } from '../lense/watch-files.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { createFixture } from './fixture.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { passFileClock, passFileTimes } from '../mirage/test/support/file-times.mjs';

/** A folder with `files`; its path is the real one, as a watcher reports it. */
function folder(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-files-')));
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  passFileTimes(dir);
  return dir;
}

/** The watcher underneath: it reports nothing unless the test does. */
function silentWatcher() {
  const watcher = new EventEmitter();
  watcher.add = () => watcher;
  watcher.close = async () => {};
  return watcher;
}

/** watchFiles() over a silent watcher, with what it announced as `event name`. */
function watching(t, dir, { options, ...context } = {}) {
  const inner = silentWatcher();
  // Only check() compares, unless a test asks for the automatic comparison.
  const watcher = watchFiles([dir], options, { create: () => inner, checkDelay: 2 ** 30, ...context });
  ownedFixture(t).add(() => watcher.close());
  const seen = [];
  watcher.on('all', (event, file) => seen.push(`${event} ${path.relative(dir, file).split(path.sep).join('/')}`));
  return { inner, watcher, seen, taken: () => seen.splice(0) };
}

test('a withheld change, addition, removal and replacement are each announced once', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'sub/b.yml': 'one', 'c.yml': 'one', 'd.yml': 'one' });
  const { inner, watcher, taken } = watching(t, dir);
  inner.emit('ready');
  await watcher.check();
  taken();
  // A new file dated up to a millisecond after the start of the watcher counts as one from before it.
  passFileClock(Date.now() + 1);
  fs.writeFileSync(path.join(dir, 'sub/b.yml'), 'changed');
  fs.writeFileSync(path.join(dir, 'new.yml'), 'new');
  fs.rmSync(path.join(dir, 'c.yml'));
  // An editor's save by rename, with the size and time of the file it replaces.
  const { atime, mtime } = fs.statSync(path.join(dir, 'd.yml'));
  fs.writeFileSync(path.join(dir, 'd.new'), 'two');
  fs.utimesSync(path.join(dir, 'd.new'), atime, mtime);
  fs.renameSync(path.join(dir, 'd.new'), path.join(dir, 'd.yml'));
  await watcher.check();
  assert.deepEqual(taken().sort(), ['add new.yml', 'change d.yml', 'change sub/b.yml', 'unlink c.yml']);
  await watcher.check();
  assert.deepEqual(taken(), []);
});

test('a link that leads elsewhere since the reading is news, also when its new target is older', async (t) => {
  const dir = folder(t, { 'one/a.yml': 'one', 'two/a.yml': 'another', 'root/z.yml': 'z' });
  const at = (name) => path.join(dir, name);
  fs.symlinkSync(at('one'), at('root/f'), 'junction');
  const since = fs.lstatSync(at('root/f')).ctimeMs;
  // The file system's clock goes on in ticks, up to some milliseconds behind Date.now(): wait until its times have.
  do fs.writeFileSync(at('tick'), '');
  while (fs.statSync(at('tick')).ctimeMs <= since + 2);
  const { inner, watcher, taken } = watching(t, at('root'), { since });
  fs.unlinkSync(at('root/f'));
  fs.symlinkSync(at('two'), at('root/f'), 'junction');
  inner.emit('ready');
  await watcher.check();
  assert.deepEqual(taken(), ['add f/a.yml']);
  await watcher.check();
  assert.deepEqual(taken(), []);
});

test('a removal that is reported when the file is there again is announced as what happened to the file', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'b.yml': 'one' });
  const { inner, watcher, taken } = watching(t, dir);
  const [a, b, c] = ['a.yml', 'b.yml', 'c.yml'].map((name) => path.join(dir, name));
  inner.emit('ready');
  await watcher.check();
  taken();
  // Replaced: one change, also when the watcher underneath reports both halves.
  fs.rmSync(a);
  fs.writeFileSync(a, 'another file');
  inner.emit('all', 'unlink', a);
  inner.emit('all', 'add', a, fs.statSync(a));
  assert.deepEqual(taken(), ['change a.yml']);
  // Before the first comparison, and with the time of a file that was read.
  const early = watching(t, dir, { since: Date.now() + 60_000 });
  early.inner.emit('ready');
  early.inner.emit('all', 'unlink', a);
  assert.deepEqual(early.taken(), ['add a.yml']);
  // The removal comes last: the addition was the news.
  fs.writeFileSync(c, 'new');
  inner.emit('all', 'add', c, fs.statSync(c));
  inner.emit('all', 'unlink', c);
  assert.deepEqual(taken(), ['add c.yml']);
  fs.rmSync(b);
  inner.emit('all', 'unlink', b);
  assert.deepEqual(taken(), ['unlink b.yml']);
  await watcher.check();
  assert.deepEqual(taken(), []);
});

test('an event that arrives after the comparison found the change is not announced again; the next save is', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'b.yml': 'one' });
  const { inner, watcher, taken } = watching(t, dir);
  const [a, b] = ['a.yml', 'b.yml'].map((name) => path.join(dir, name));
  inner.emit('ready');
  await watcher.check();
  taken();
  fs.writeFileSync(a, 'changed');
  fs.rmSync(b);
  await watcher.check();
  assert.deepEqual(taken().sort(), ['change a.yml', 'unlink b.yml']);
  inner.emit('all', 'change', a);
  inner.emit('all', 'unlink', b);
  assert.deepEqual(taken(), []);
  fs.writeFileSync(a, 'changed again');
  inner.emit('all', 'change', a);
  assert.deepEqual(taken(), ['change a.yml']);
  await watcher.check();
  assert.deepEqual(taken(), [], 'a reported change is not found once more');
});

test('a change between the start of reading and the ready watcher is announced, older files are not', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'b.yml': 'one' });
  const since = Math.max(...['a.yml', 'b.yml'].map((name) => fs.statSync(path.join(dir, name)).ctimeMs));
  // The change needs a later file time than the start of the reading.
  do fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
  while (fs.statSync(path.join(dir, 'a.yml')).ctimeMs <= since + 1);
  const { inner, watcher, taken } = watching(t, dir, { since });
  inner.emit('ready');
  await watcher.check();
  assert.deepEqual(taken(), ['add a.yml']);
});

test('a change while one watcher replaces another is announced by the new one', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'b.yml': 'one' });
  const first = watching(t, dir);
  first.inner.emit('ready');
  await first.watcher.check();
  first.taken();
  const second = watching(t, dir, { previous: first.watcher, since: Date.now() });
  fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
  await first.watcher.close();
  second.inner.emit('ready');
  await second.watcher.check();
  assert.deepEqual([first.taken(), second.taken()], [[], ['change a.yml']]);
});

for (const [name, trigger] of Object.entries({
  'another watcher becomes ready': (other) => other.inner.emit('ready'),
  'another watcher closes': (other) => other.watcher.close(),
  'the watcher underneath lost events': (_other, own) => own.inner.emit('lost'),
  'an event has no file name': (_other, own, dir) => own.inner.emit('raw', 'rename', null, { watchedPath: dir }),
  'an event names only a folder': (_other, own, dir) => own.inner.emit('raw', 'change', '.', { watchedPath: dir }),
  'the watcher underneath reports an error': (_other, own) => {
    own.watcher.on('error', () => {});
    own.inner.emit('error', new Error('Invented watcher failure.'));
  },
  'the watcher underneath starts again': (_other, own) => own.inner.emit('ready'),
  'the events of a burst have ended': (_other, own, dir) => {
    for (let count = 0; count < 10; count++) own.inner.emit('all', 'change', path.join(dir, 'b.yml'));
  },
}))
  test(`the files are compared without being asked when ${name}`, async (t) => {
    const dir = folder(t, { 'a.yml': 'one', 'b.yml': 'one' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const own = watching(t, dir, { checkDelay: 300, sharedStream: true });
    const other = watching(t, folder(t, {}), { sharedStream: true });
    own.inner.emit('ready');
    t.mock.timers.tick(300);
    await own.watcher.check();
    assert.deepEqual(own.taken(), []);
    const found = new Promise((resolve) =>
      own.watcher.on('all', (_event, file) => file.endsWith('a.yml') && resolve()),
    );
    fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
    await trigger(other, own, dir);
    t.mock.timers.tick(300);
    await found;
  });

test('a reader is told that changes were lost, but not for ordinary folder work', async (t) => {
  const dir = folder(t, { 'sub/a.yml': 'one' });
  const { inner, watcher } = watching(t, dir);
  let lost = 0;
  watcher.on('lost', () => lost++);
  watcher.on('error', () => {});
  const told = (notice) => {
    const before = lost;
    notice();
    return lost - before;
  };
  const raw = (event, name) => () => inner.emit('raw', event, name, { watchedPath: dir });
  const fail = () => inner.emit('error', new Error('Invented watcher failure.'));
  assert.equal(told(fail), 0, 'nothing relies on a watcher that is not ready');
  assert.equal(
    told(() => inner.emit('ready')),
    1,
    'it became ready late, after an error',
  );
  assert.equal(told(raw('change', 'sub')), 0, 'the first comparison is still to come');
  await watcher.check();
  assert.equal(told(raw('change', 'sub')), 1, 'scan this folder again');
  assert.equal(told(raw('change', null)), 1, 'the buffer was full');
  assert.equal(told(fail), 1);
  assert.equal(
    told(() => inner.emit('lost')),
    1,
  );
  assert.equal(
    told(() => inner.emit('ready')),
    1,
    'it started again',
  );
  assert.equal(told(raw('rename', 'sub')), 0, 'a new folder');
  assert.equal(told(raw('change', 'sub/a.yml')), 0);
});

for (const [notice, found] of [
  [
    ['change', 'sub'],
    ['change sub', 'unlink sub/a.yml'],
  ],
  [
    ['unlinkDir', 'sub/deep'],
    ['add sub', 'unlink sub/a.yml', 'unlinkDir sub/deep'],
  ],
])
  test(
    `the files are compared when a folder became a file and only "${notice.join(' ')}" is reported`,
    { timeout: 10_000 },
    async (t) => {
      const dir = folder(t, { 'sub/a.yml': 'one', 'z.yml': 'one' });
      // `since`: a file written in the millisecond in which the watcher became ready counts as read.
      const { inner, watcher, taken } = watching(t, dir, { checkDelay: 1, since: 0 });
      inner.emit('ready');
      await once(watcher, 'compared');
      taken();
      fs.rmSync(path.join(dir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sub'), 'a file now');
      const compared = once(watcher, 'compared');
      inner.emit('all', notice[0], path.join(dir, notice[1]));
      await compared;
      assert.deepEqual(taken().sort(), found);
    },
  );

test('a file that cannot be looked at is not announced as removed', async (t) => {
  const dir = folder(t, { 'sub/a.yml': 'one', 'z.yml': 'one' });
  const { inner, watcher, taken } = watching(t, dir);
  inner.emit('ready');
  await watcher.check();
  let code = 'EPERM';
  const { statSync, existsSync } = fs;
  const isLocked = (file) => code && String(file).startsWith(path.join(dir, 'sub'));
  t.mock.method(fs, 'statSync', (file, ...rest) => {
    if (isLocked(file)) throw Object.assign(new Error('Refused.'), { code });
    return statSync.call(fs, file, ...rest);
  });
  t.mock.method(fs, 'existsSync', (file) => !isLocked(file) && existsSync.call(fs, file));
  t.mock.method(fs.promises, 'readdir', async () => {
    throw Object.assign(new Error('Refused.'), { code });
  });
  await watcher.check();
  assert.deepEqual(taken(), []);
  // The folder of the file is a file now: there is nothing.
  code = 'ENOTDIR';
  await watcher.check();
  assert.deepEqual(taken(), ['unlink sub/a.yml']);
});

/** Refuses the looks of a comparison at `name` as long as `refusal.on`, and counts them. */
function refusing(t, dir, method, name) {
  const refusal = { on: false, count: 0 };
  const look = fs.promises[method];
  t.mock.method(fs.promises, method, async (file, ...rest) => {
    if (!refusal.on || file !== path.join(dir, name)) return look(file, ...rest);
    refusal.count++;
    throw Object.assign(new Error('Invented refusal.'), { code: 'ENFILE' });
  });
  return refusal;
}
const REFUSED = { 'its folder': ['readdir', 'sub'], 'the file': ['stat', 'sub/a.yml'], 'the root': ['stat', '.'] };
for (const [what, [method, name]] of Object.entries(REFUSED)) {
  test(`a change is announced by a comparison that cannot read ${what}`, async (t) => {
    const dir = folder(t, { 'sub/a.yml': 'one', 'z.yml': 'one' });
    const { inner, watcher, taken } = watching(t, dir);
    inner.emit('ready');
    await watcher.check();
    taken();
    const refusal = refusing(t, dir, method, name);
    refusal.on = true;
    fs.writeFileSync(path.join(dir, 'sub/a.yml'), 'changed');
    await watcher.check();
    assert.deepEqual([refusal.count, taken()], [1, ['change sub/a.yml']]);
    refusal.on = false;
    await watcher.check();
    assert.deepEqual(taken(), []);
  });

  test(`what a comparison cannot read is compared once more without being asked: ${what}`, async (t) => {
    const dir = folder(t, { 'sub/a.yml': 'one', 'z.yml': 'one' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { inner, watcher, taken } = watching(t, dir, { checkDelay: 300, since: 0 });
    const refusal = refusing(t, dir, method, name);
    let compared = 0;
    watcher.on('compared', () => compared++);
    refusal.on = true;
    inner.emit('ready');
    await watcher.check();
    assert.deepEqual([refusal.count, compared], [1, 0]);
    refusal.on = false;
    // `compared` comes just before a comparison ends, and check() answers with the one that runs.
    const next = async () => {
      const done = once(watcher, 'compared');
      t.mock.timers.tick(300);
      await done;
      await watcher.check();
    };
    await next();
    assert.ok(taken().includes('add sub/a.yml'), 'the file that was not read before');
    // What stays unreadable is not asked for again and again.
    refusal.on = true;
    refusal.count = 0;
    await watcher.check();
    await next();
    const compare = t.mock.method(watcher, 'check');
    t.mock.timers.tick(300);
    assert.deepEqual([refusal.count, compared, compare.mock.callCount(), taken()], [2, 2, 0, []]);
  });
}

for (const code of ['EPERM', 'EACCES', 'ELOOP', 'ENOTDIR', 'ENAMETOOLONG'])
  test(`a notice of a file whose look fails with ${code} does not end the process`, async (t) => {
    const dir = folder(t, { 'a.yml': 'one' });
    const { inner, watcher, taken } = watching(t, dir);
    inner.emit('ready');
    await watcher.check();
    t.mock.method(fs, 'statSync', () => {
      throw Object.assign(new Error('Refused.'), { code });
    });
    inner.emit('raw', 'rename', 'link', { watchedPath: dir });
    inner.emit('all', 'add', path.join(dir, 'b.yml'));
    assert.deepEqual(taken(), ['add b.yml']);
  });

test('a closed watcher adds nothing', async (t) => {
  const dir = folder(t, { 'a.yml': 'one' });
  const { inner, watcher } = watching(t, dir);
  const added = t.mock.method(inner, 'add');
  await watcher.close();
  assert.equal(watcher.add(dir), watcher);
  assert.equal(added.mock.callCount(), 0);
});

test('a single save is not followed by a comparison, and asking for one covers the one still to come', async (t) => {
  const dir = folder(t, { 'a.yml': 'one' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { inner, watcher, taken } = watching(t, dir, { checkDelay: 300 });
  inner.emit('ready');
  await watcher.check();
  const compare = t.mock.method(watcher, 'check');
  fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
  inner.emit('all', 'change', path.join(dir, 'a.yml'));
  t.mock.timers.tick(300);
  assert.deepEqual([compare.mock.callCount(), taken()], [0, ['change a.yml']]);
});

test('a failed close can be repeated', async (t) => {
  const { inner, watcher } = watching(t, folder(t, {}));
  let closes = 0;
  inner.close = async () => {
    if (++closes === 1) throw new Error('Invented close failure.');
  };
  await assert.rejects(watcher.close(), /Invented close failure/);
  await watcher.close();
  assert.equal(closes, 2);
});

test('a notice that arrives while the files are compared leads to another comparison', async (t) => {
  const dir = folder(t, { 'a.yml': 'one' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { inner, watcher, taken } = watching(t, dir, { checkDelay: 300 });
  inner.emit('ready');
  t.mock.timers.tick(300);
  const first = watcher.check();
  const compare = t.mock.method(watcher, 'check');
  inner.emit('raw', 'rename', null, { watchedPath: dir });
  t.mock.timers.tick(300);
  assert.equal(compare.mock.callCount(), 0, 'the running comparison ends first');
  await first;
  fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
  t.mock.timers.tick(300);
  assert.equal(compare.mock.callCount(), 1);
  await watcher.check();
  assert.deepEqual(taken(), ['change a.yml']);
});

test('a watcher that is not ready is not compared when another one opens', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starting = watching(t, folder(t, { 'a.yml': 'one' }), { checkDelay: 300, sharedStream: true });
  const compare = t.mock.method(starting.watcher, 'check');
  watching(t, folder(t, {}), { sharedStream: true }).inner.emit('ready');
  t.mock.timers.tick(300);
  assert.equal(compare.mock.callCount(), 0);
  starting.inner.emit('ready');
  t.mock.timers.tick(300);
  assert.equal(compare.mock.callCount(), 1);
  await starting.watcher.check();
  assert.deepEqual(starting.taken(), []);
});

test('a file still being written waits, and ignored, temporary and deeper files are left out', async (t) => {
  const dir = folder(t, { 'a.yml': 'one', 'skip/a.yml': 'one', 'deep/er/a.yml': 'one' });
  const ignored = (file) => path.basename(file) === 'skip';
  const writing = watching(t, dir, {
    options: { ignored, awaitWriteFinish: { stabilityThreshold: 3_600_000 } },
    since: 0,
  });
  await writing.watcher.check();
  assert.deepEqual(writing.taken(), []);
  fs.writeFileSync(path.join(dir, '.a.yml.swp'), 'x');
  fs.writeFileSync(path.join(dir, 'a.yml~'), 'x');
  const done = watching(t, dir, { options: { ignored, depth: 1 }, since: 0 });
  await done.watcher.check();
  assert.deepEqual(done.taken(), ['add a.yml']);
});

test(
  'linked folders are compared once and a link to a folder above ends',
  { skip: process.platform === 'win32' },
  async (t) => {
    const outside = folder(t, { 'linked.yml': 'one' });
    const dir = folder(t, { 'a.yml': 'one' });
    fs.symlinkSync(outside, path.join(dir, 'link'));
    fs.symlinkSync(dir, path.join(outside, 'back'));
    const { watcher, taken } = watching(t, dir, { since: 0 });
    await watcher.check();
    assert.deepEqual(taken().sort(), ['add a.yml', 'add link/linked.yml']);
  },
);

test('Lense stops testing roots at the first visible path and keeps explicit routes under ignored folders', (t) => {
  const dir = folder(t, { 'site.js': '', '.paqvilo/selected/asset.js': '' });
  const routes = [{ dir: '.paqvilo/selected' }, { file: '.git/explicit.js' }];
  const watch = t.mock.method(chokidar, 'watch', silentWatcher);
  const watcher = watchSources({ cfg: { sourceDir: dir, site: { routes } } }, {}, { gitWatch: false });
  ownedFixture(t).add(() => watcher.close());
  const { ignored } = watch.mock.calls[0].arguments[1];
  const relative = t.mock.method(path, 'relative');
  assert.equal(ignored(path.join(dir, 'site.js')), false);
  assert.equal(relative.mock.callCount(), 1);
  relative.mock.restore();
  assert.equal(ignored(path.join(dir, '.paqvilo/selected/asset.js')), false);
  assert.equal(ignored(path.join(dir, '.git/explicit.js')), false);
  assert.equal(ignored(path.join(dir, '.git/config')), true);
  assert.equal(ignored(path.join(dir, '.paqvilo/selected/node_modules/x.js')), true);
  assert.equal(ignored(path.join(dir, '../other/.portalconfig/x.js')), false);
});

test('Lense refreshes for a saved source whose event was lost', async (t) => {
  const fixture = createFixture();
  ownedFixture(t).remove(() => fixture.cleanup());
  fixture.write('web-files/late.js', 'one');
  passFileTimes(fixture.dir);
  const session = Object.assign(new EventEmitter(), {
    cfg: { sourceDir: fixture.dir, site: {} },
    rewriter: { unsupported: [] },
    refresh: () => {},
    rel: (file) => path.relative(fixture.dir, file),
  });
  const watchers = [];
  t.mock.method(chokidar, 'watch', () => {
    watchers.push(silentWatcher());
    return watchers.at(-1);
  });
  const watcher = watchSources(session, { pages: () => [] }, { reload: false, gitWatch: false, log: () => {} });
  ownedFixture(t).add(() => watcher.close());
  watchers[0].emit('ready');
  await watcher.ready;
  await watcher.check();
  const refreshed = once(session, 'refreshed');
  fixture.write('web-files/late.js', 'two');
  watchers[0].emit('lost');
  const [event] = await refreshed;
  assert.deepEqual(event.files, [fixture.file('web-files/late.js')]);
});

test('a reader is told when a comparison has named every change since the last loss', async (t) => {
  const dir = folder(t, { 'a.yml': 'one' });
  const { inner, watcher, taken } = watching(t, dir);
  let compared = 0;
  watcher.on('compared', () => compared++);
  inner.emit('ready');
  await watcher.check();
  assert.equal(compared, 1);
  fs.writeFileSync(path.join(dir, 'a.yml'), 'changed');
  const running = watcher.check();
  inner.emit('lost');
  await running;
  assert.equal(compared, 1, 'more was lost while it ran');
  await watcher.check();
  assert.deepEqual([compared, taken()], [2, ['change a.yml']]);
});
