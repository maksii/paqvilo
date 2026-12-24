// @test-kind contract: both Mirage hosts reload for a saved source whose file event was lost, also while a reload replaces the watcher; no hosted behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createSimulator } from '../mirage/server.mjs';
import { watchSources } from '../mirage/lib/source-watcher.mjs';
import { watchPackFiles } from '../mirage/lib/pack-change-notice.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { ENTITY, SOLUTION, silentWatchers, workspace } from './helpers/silent-sources.mjs';

// Windows has its own watcher underneath; what finds the change is the same.
const guarded = { timeout: SCENARIO_HANG_GUARD_MS, skip: process.platform === 'win32' };
const HOSTS = {
  'Power Pages': (root) => ({ sourceDir: path.join(root, 'portal') }),
  standalone: () => ({ runtime: { kind: 'dataverse-api' } }),
};
const entitySet = (sim) => sim.store.state.mappings.x_item?.entitySet;
// No event tells that a reload has published. The pause only paces the reads; the hang guard ends a reload that never comes.
async function applied(sim, name) {
  while (entitySet(sim) !== name) await new Promise((resolve) => setTimeout(resolve, 20));
}

for (const [host, options] of Object.entries(HOSTS)) {
  const start = async (t, root) => {
    const sim = await createSimulator({
      ...options(root),
      projectRoot: root,
      solutionRoots: [path.join(root, 'solutions')],
      port: 0,
      watch: true,
    });
    ownedFixture(t).add(() => sim.close());
    return sim;
  };

  test(`${host}: a saved Solution file whose event was lost is applied`, guarded, async (t) => {
    const { root, write } = await workspace(t);
    const watchers = silentWatchers(t);
    const sim = await start(t, root);
    assert.equal(entitySet(sim), 'x_items');
    await write('solutions/one/Entities/x_item/Entity.xml', ENTITY('x_jobs'));
    watchers.at(-1).emit('lost');
    await applied(sim, 'x_jobs');
  });

  // `reported`: the watcher being replaced still reports the save; otherwise nothing does.
  for (const reported of [false, true])
    test(
      `${host}: a file saved while a reload replaces the watcher is applied (${reported ? 'reported by the old one' : 'not reported'})`,
      guarded,
      async (t) => {
        const { root, write } = await workspace(t);
        const edited = Promise.withResolvers();
        const isSources = (watcher) => watcher.roots.includes(path.join(root, 'solutions'));
        const watchers = silentWatchers(t, async (watcher, all) => {
          // The second source watcher is the replacement: the save comes before it is ready, and nothing reports it.
          if (isSources(watcher) && all.filter(isSources).length === 2) {
            await write('solutions/one/Entities/x_item/Entity.xml', ENTITY('x_jobs'));
            if (reported)
              all.find(isSources).emit('all', 'change', path.join(root, 'solutions/one/Entities/x_item/Entity.xml'));
            edited.resolve();
          }
          watcher.emit('ready');
        });
        const sim = await start(t, root);
        await write('solutions/two/Other/Solution.xml', SOLUTION('InventedTwo'));
        watchers.findLast(isSources).emit('all', 'add', path.join(root, 'solutions/two/Other/Solution.xml'));
        await edited.promise;
        await applied(sim, 'x_jobs');
      },
    );
}

/** The Windows watcher of `portal` with native watches that report only what a test tells their listener. */
function windowsWatcher(t, portal) {
  silentWatchers(t);
  const handles = [];
  const watchFolder = (folder, _options, listener) => {
    const handle = Object.assign(new EventEmitter(), { folder, listener, close: () => {} });
    handles.push(handle);
    return handle;
  };
  const watcher = watchSources([portal], { ignoreInitial: true }, { platform: 'win32', watchFolder });
  t.after(() => watcher.close());
  // The last one: a replaced folder is watched again.
  return { watcher, handle: (folder = portal) => handles.findLast((item) => item.folder === folder) };
}

const COMPARES = 'the Windows watcher compares the sources after an event without a name and after an error';
/** What the watcher announces for `a.yml` after an event without a name, and for `b.yml` after an error. */
const afterLosses = async (t, begin = () => {}) => {
  const { root, write } = await workspace(t, { 'portal/a.yml': 'one', 'portal/b.yml': 'one' });
  const portal = path.join(root, 'portal');
  const { watcher, handle } = windowsWatcher(t, portal);
  await once(watcher, 'ready');
  begin(portal);
  // A busy system can refuse a look at the sources. Then another comparison follows, and until it has read them, a saved
  // file is a new one.
  const compared = once(watcher, 'compared');
  await watcher.check();
  await compared;
  const next = async (notice) => {
    const announced = once(watcher, 'all');
    notice(handle());
    const [event, file] = await announced;
    return `${event} ${path.relative(portal, file)}`;
  };
  await write('portal/a.yml', 'changed');
  const unnamed = await next(({ listener }) => listener('change', null));
  await write('portal/b.yml', 'changed');
  const failure = Object.assign(new Error('Invented failure.'), { code: 'EPERM' });
  return [unnamed, await next((watch) => watch.emit('error', failure))];
};
test(COMPARES, async (t) => {
  assert.deepEqual(await afterLosses(t), ['change a.yml', 'change b.yml']);
});
test(`${COMPARES}, also when the first comparison could not read them`, async (t) => {
  let refused = 0;
  const announced = await afterLosses(t, (portal) => {
    const { readdir } = fs;
    t.mock.method(fs, 'readdir', async (folder, ...rest) => {
      if (folder === portal && !refused++) throw Object.assign(new Error('Invented refusal.'), { code: 'ENFILE' });
      return readdir(folder, ...rest);
    });
  });
  assert.deepEqual(announced, ['change a.yml', 'change b.yml']);
  assert.ok(refused > 1, 'the first look was refused');
});

for (const kind of ['file', 'folder']) {
  // A link to a file needs a privilege on Windows.
  const links = { timeout: SCENARIO_HANG_GUARD_MS, skip: kind === 'file' && process.platform === 'win32' };
  test(`the Windows watcher reports a root that is a link when it leads to another ${kind}`, links, async (t) => {
    const inside = kind === 'folder' ? '/a.yml' : '';
    const { root } = await workspace(t, { [`one${inside}`]: 'one', [`two${inside}`]: 'two', 'links/z.yml': 'z' });
    const link = path.join(root, 'links/current');
    await fs.symlink(path.join(root, 'one'), link, 'junction');
    const { watcher, handle } = windowsWatcher(t, link);
    await once(watcher, 'ready');
    await watcher.check();
    const first = handle();
    await fs.rm(link);
    await fs.symlink(path.join(root, 'two'), link, 'junction');
    const announced = once(watcher, 'all');
    handle(path.join(root, 'links')).listener('rename', 'current');
    assert.deepEqual((await announced).slice(0, 2), [kind === 'file' ? 'add' : 'addDir', link]);
    if (kind === 'folder') assert.notEqual(handle(), first, 'the new target is watched');
  });
}

test('the Windows watcher reports a file as removed when its folder became a file', async (t) => {
  const { root, write } = await workspace(t, { 'portal/sub/a.yml': 'one' });
  const portal = path.join(root, 'portal');
  const { watcher, handle } = windowsWatcher(t, portal);
  await once(watcher, 'ready');
  await watcher.check();
  await fs.rm(path.join(portal, 'sub'), { recursive: true });
  await write('portal/sub', 'a file now');
  const announced = once(watcher, 'all');
  handle().listener('rename', path.join('sub', 'a.yml'));
  assert.deepEqual((await announced).slice(0, 2), ['unlink', path.join(portal, 'sub/a.yml')]);
});

test('an event without a name in a folder above the sources only tells the Windows watcher to look whether they were replaced', async (t) => {
  const { root } = await workspace(t, { 'portal/a.yml': 'one' });
  const portal = path.join(root, 'portal');
  const { watcher, handle } = windowsWatcher(t, portal);
  await once(watcher, 'ready');
  await watcher.check();
  let losses = 0;
  watcher.on('lost', () => losses++);
  const first = handle();
  // The buffer of a busy folder, such as the temp folder, overflows again and again.
  for (let notice = 0; notice < 3; notice++) handle(root).listener('rename', null);
  assert.equal(losses, 0, 'the sources have lost nothing');
  await fs.rename(portal, path.join(root, 'earlier'));
  await fs.mkdir(portal);
  const announced = once(watcher, 'all');
  handle(root).listener('rename', null);
  assert.deepEqual((await announced).slice(0, 2), ['addDir', portal]);
  assert.notEqual(handle(), first, 'the new folder is watched');
  handle().listener('change', null);
  assert.equal(losses, 1, 'in the sources themselves it is a loss');
});

test('the Windows watcher announces a new file or folder as added, whichever of its notices comes last', async (t) => {
  const { root, write } = await workspace(t, { 'portal/a.yml': 'one' });
  const portal = path.join(root, 'portal');
  const { watcher, handle } = windowsWatcher(t, portal);
  await once(watcher, 'ready');
  await watcher.check();
  const announced = async (name, ...notices) => {
    const all = once(watcher, 'all');
    await write(`portal/${name}`, 'new content');
    for (const notice of notices) handle().listener(notice, name);
    return (await all).slice(0, 2);
  };
  // As Windows does it: the name of the new file, then its first write.
  assert.deepEqual(await announced('b.yml', 'rename', 'change'), ['add', path.join(portal, 'b.yml')]);
  assert.deepEqual(await announced('c.yml', 'change', 'rename'), ['add', path.join(portal, 'c.yml')]);
  assert.deepEqual(await announced('a.yml', 'change', 'change'), ['change', path.join(portal, 'a.yml')]);
  // Still being written when its notices have been taken: the look after the first delay finds a longer file.
  const growing = path.join(portal, 'd.yml');
  const { stat } = fs;
  let looks = 0;
  t.mock.method(fs, 'stat', async (file, ...rest) => {
    if (file === growing && ++looks === 3) await fs.appendFile(growing, ' and more');
    return stat(file, ...rest);
  });
  const events = [];
  watcher.on('all', (event, file) => events.push([event, file]));
  assert.deepEqual(await announced('d.yml', 'rename', 'change'), ['add', growing]);
  assert.equal(looks, 4, 'one look for each notice, one that finds the longer file and one that finds it unchanged');
  assert.deepEqual(events, [['add', growing]]);
  // A new folder is told apart: one that Mirage makes for its own output changes no source.
  const folder = once(watcher, 'all');
  await fs.mkdir(path.join(portal, 'mirage'));
  handle().listener('rename', 'mirage');
  assert.deepEqual((await folder).slice(0, 2), ['addDir', path.join(portal, 'mirage')]);
});

test('a saved pack file whose event was lost is reported', guarded, async (t) => {
  const { root, write } = await workspace(t, { 'pack/pack.mjs': 'export default 1;', 'pack/notes.md': 'one' });
  const watchers = silentWatchers(t);
  const changed = Promise.withResolvers();
  const since = Date.now();
  const release = watchPackFiles([path.join(root, 'pack/pack.mjs')], changed.resolve, { since });
  t.after(release);
  await write('pack/notes.md', 'two');
  // The change needs a later file time than the start of the loading.
  do await write('pack/helper.mjs', 'export default 2;');
  while ((await fs.stat(path.join(root, 'pack/helper.mjs'))).ctimeMs <= since + 1);
  watchers[0].emit('lost');
  assert.equal(await changed.promise, path.join(root, 'pack/helper.mjs'));
});
