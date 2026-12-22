// @test-kind contract: both Mirage hosts reload for a saved source whose file event was lost, also while a reload replaces the watcher; no hosted behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import chokidar from 'chokidar';
import { createSimulator } from '../mirage/server.mjs';
import { watchSources } from '../mirage/lib/source-watcher.mjs';
import { watchPackFiles } from '../mirage/lib/pack-change-notice.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

// Windows has its own watcher underneath; what finds the change is the same.
const guarded = { timeout: SCENARIO_HANG_GUARD_MS, skip: process.platform === 'win32' };
const ENTITY = (label) =>
  `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><LocalizedNames><LocalizedName description="Item" languagecode="1033"/></LocalizedNames><EntitySetName>${label}</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>`;
const SOLUTION = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`;
const FILES = {
  'solutions/one/Other/Solution.xml': SOLUTION('InventedOne'),
  'solutions/one/Entities/x_item/Entity.xml': ENTITY('x_items'),
  'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
};

async function workspace(t, files = FILES) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'lost-event-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(files)) await write(name, text);
  return { root, write };
}

/** Replaces chokidar's watchers by ones that report nothing; `onWatch(watcher, roots)` decides when each is ready. */
function silentWatchers(t, onWatch = (watcher) => watcher.emit('ready')) {
  const watchers = [];
  t.mock.method(chokidar, 'watch', (roots) => {
    const watcher = Object.assign(new EventEmitter(), { roots: [roots].flat(), close: async () => {} });
    watcher.add = () => watcher;
    watchers.push(watcher);
    queueMicrotask(() => onWatch(watcher, watchers));
    return watcher;
  });
  return watchers;
}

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

test('the Windows watcher compares the sources after an event without a name and after an error', async (t) => {
  const { root, write } = await workspace(t, { 'portal/a.yml': 'one', 'portal/b.yml': 'one' });
  const portal = path.join(root, 'portal');
  silentWatchers(t);
  const handles = [];
  const watchFolder = (folder, _options, listener) => {
    const handle = Object.assign(new EventEmitter(), { folder, listener, close: () => {} });
    handles.push(handle);
    return handle;
  };
  const watcher = watchSources([portal], { ignoreInitial: true }, { platform: 'win32', watchFolder });
  t.after(() => watcher.close());
  await once(watcher, 'ready');
  await watcher.check();
  const next = async (notice) => {
    const announced = once(watcher, 'all');
    notice(handles.find((handle) => handle.folder === portal));
    return (await announced).slice(0, 2);
  };
  await write('portal/a.yml', 'changed');
  assert.deepEqual(await next((handle) => handle.listener('change', null)), ['change', path.join(portal, 'a.yml')]);
  await write('portal/b.yml', 'changed');
  const failure = Object.assign(new Error('Invented failure.'), { code: 'EPERM' });
  assert.deepEqual(await next((handle) => handle.emit('error', failure)), ['change', path.join(portal, 'b.yml')]);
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
