// @test-kind contract: Paqvilo's own source reload, documented in mirage/docs/bootstrap-and-sources.md: what a reload reads, writes and lets wait
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { once } from 'node:events';
import { createMirageContext } from '../api.mjs';
import { workOf } from '../lib/work-counter.mjs';
import { watchSources } from '../lib/source-watcher.mjs';
import { settleFileTimes } from './support/file-times.mjs';
import { actionDuringPublication } from './support/source-refresh-gate.mjs';
import { editAndSettle, reloadStatus, writeSite } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';
import { silentWatchers } from '../../test/helpers/silent-sources.mjs';

const TEMPLATE = 'portal/web-templates/main/Main.webtemplate.source.html';
const SNIPPET = 'portal/content-snippets/greeting/Greeting.en-US.contentsnippet.value.html';
const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const task = (number) => ({
  x_taskid: `${String(number).padStart(8, '0')}-3333-4333-8333-333333333333`,
  x_name: `Task ${number}`,
});
const tasks = (rows) => Array.from({ length: rows }, (_, index) => task(index));
const view = (number) =>
  `<savedqueries><savedquery><savedqueryid>{${String(number).padStart(8, '0')}-4444-4444-8444-444444444444}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="x_task"><attribute name="x_name"/></entity></fetch></fetchxml><LocalizedNames><LocalizedName description="View ${number}" languagecode="1033"/></LocalizedNames></savedquery></savedqueries>`;
const views = (count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `solution/Entities/x_task/SavedQueries/view-${index}.xml`,
      view(index),
    ]),
  );

/**
 * The files under `folder` that this process opens, lists or stats while `run` runs. A look at the folder itself is left
 * out: the Windows watcher asks at any time whether it was replaced.
 */
async function filesTouched(t, folder, run) {
  const touched = [];
  const mocks = ['readFile', 'open', 'stat', 'lstat', 'readdir', 'opendir', 'realpath'].map((name) => {
    const original = fs[name];
    return t.mock.method(fs, name, (file, ...rest) => {
      const isLook = name === 'stat' && String(file) === folder;
      if (String(file).startsWith(folder) && !isLook) touched.push(`${name} ${path.relative(folder, String(file))}`);
      return original.call(fs, file, ...rest);
    });
  });
  try {
    await run();
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  return touched;
}
async function savedState(folder) {
  const names = (await fs.readdir(folder, { recursive: true })).sort();
  return Promise.all(
    names.map(async (name) => {
      const { size, mtimeNs } = await fs.stat(path.join(folder, name), { bigint: true });
      return `${name} ${size} ${mtimeNs}`;
    }),
  );
}

/** The watcher that silentWatchers() can silence: Windows has one of its own. */
const portableWatcher = (roots, options, rest) => watchSources(roots, options, { ...rest, platform: 'linux' });

/** Starts with a watcher whose first comparison of the watched files is done: it belongs to the start, not to an edit. */
async function startCompared(site, options) {
  let watcher;
  const sourceWatcher = (...watched) => (watcher = watchSources(...watched));
  const app = await site.start('state', { watch: true, sourceWatcher, ...options });
  await app.settle();
  await watcher.check();
  return app;
}

async function templateEditCost(t, { rows, solutionFiles }) {
  const site = await writeSite(t, views(solutionFiles));
  const app = await startCompared(site, { tasks: tasks(rows) });
  const saved = await savedState(path.join(site.dir, 'state'));
  const work = { ...workOf(app.store) };
  let last;
  const solution = await filesTouched(t, path.join(site.dir, 'solution'), async () => {
    last = await editAndSettle(app, async () => site.write(TEMPLATE, `${await site.read(TEMPLATE)}<!-- edit -->`));
  });
  assert.equal(last.scope, 'portal-content');
  assert.match(await (await fetch(app.url + '/')).text(), /<!-- edit -->/);
  return {
    solution,
    saved: [saved, await savedState(path.join(site.dir, 'state'))],
    work: Object.fromEntries(Object.entries(workOf(app.store)).map(([name, value]) => [name, value - work[name]])),
  };
}

test('a template edit reads no Solution file and writes no state, whatever the size of both', guarded, async (t) => {
  const small = await templateEditCost(t, { rows: 5, solutionFiles: 1 });
  const large = await templateEditCost(t, { rows: 3000, solutionFiles: 80 });
  for (const cost of [small, large]) {
    assert.deepEqual(cost.solution, []);
    assert.deepEqual(cost.saved[1], cost.saved[0]);
  }
  // The page that shows the edit reads the task table, so only the work before it is compared: copies and backups.
  for (const name of ['stateCopies', 'backupMembers', 'backupRows'])
    assert.equal(large.work[name], small.work[name], name);
});

test('a changed Solution file still gives a full reload that applies it', guarded, async (t) => {
  const site = await writeSite(t);
  const app = await site.start('state', { watch: true });
  const entity = 'solution/Entities/x_task/Entity.xml';
  const last = await editAndSettle(app, async () =>
    site.write(entity, (await site.read(entity)).replace('>x_tasks<', '>x_jobs<')),
  );
  assert.equal(last.scope, 'full');
  assert.equal(app.store.state.mappings.x_task.entitySet, 'x_jobs');
});

test('the start fills the Solution cache, so the first reload parses no Solution file', guarded, async (t) => {
  const site = await writeSite(t, views(10));
  await site.write(
    'catalogue.yml',
    'sourceRoot: .\nsites:\n  sample:\n    source: portal\n    environments:\n      local: http://127.0.0.1:8787\n    mirage:\n      solutionRoots: [solution]\n',
  );
  settleFileTimes(t);
  const context = await createMirageContext({ config: path.join(site.dir, 'catalogue.yml'), site: 'sample' });
  const app = await context.createSimulator({
    watch: false,
    port: 0,
    stateFile: path.join(site.dir, 'state/state.json'),
  });
  t.after(() => app.close());
  await app.reload();
  const { timings } = (await (await fetch(app.url + '/_sim/api/state?summary=1')).json()).status.bootstrap;
  assert.equal(timings.solutionCache.misses, 0);
  assert.ok(timings.solutionCache.hits >= 12);
});

test('every page during reloads shows one version of the sources and none waits for the reload', guarded, async (t) => {
  const site = await writeSite(t);
  const app = await site.start('state', { tasks: tasks(200) });
  const shown = [];
  let running = true;
  const visitor = async () => {
    while (running) {
      const response = await fetch(app.url + '/');
      const text = await response.text();
      shown.push([response.status, /<h2>v(\d+)<\/h2>/.exec(text)?.[1], /<i>s(\d+)<\/i>/.exec(text)?.[1]]);
    }
  };
  const base = await site.read(TEMPLATE);
  const publish = async (version) => {
    await site.write(TEMPLATE, base.replace('<main>', `<h2>v${version}</h2><main>`));
    await site.write(SNIPPET, `s${version}`);
    await app.reload();
  };
  await publish(0);
  const visitors = [visitor(), visitor(), visitor()];
  for (let version = 1; version <= 5; version++) await publish(version);
  running = false;
  await Promise.all(visitors);
  assert.ok(shown.length > 5);
  for (const [status, heading, snippet] of shown) {
    assert.equal(status, 200);
    assert.ok(heading !== undefined && heading === snippet, `template v${heading} with snippet s${snippet}`);
  }
});

// Holds a reload while it lists the portal export, until `release`, which the caller calls. Pages list no folder.
function holdReload(t, site) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (folder, ...rest) => {
    // The fingerprint lists the same folder.
    if (String(folder) === path.join(site.dir, 'portal') && /importer\.mjs/.test(new Error('caller').stack)) {
      entered.resolve();
      await release.promise;
    }
    return readdir.call(fs, folder, ...rest);
  });
  return { entered: entered.promise, release: release.resolve };
}

test('a page is answered from the previous sources while a content reload runs', guarded, async (t) => {
  const site = await writeSite(t);
  const app = await site.start('state', { watch: true, tasks: tasks(3) });
  const gate = holdReload(t, site);
  const settled = editAndSettle(app, () => site.write(SNIPPET, 'Changed'));
  await gate.entered;
  const during = await (await fetch(app.url + '/')).text();
  assert.match(during, /<i>Hello<\/i>.*<output>3:Task 0<\/output>/s);
  gate.release();
  await settled;
  assert.match(await (await fetch(app.url + '/')).text(), /<i>Changed<\/i>/);
});

test(
  'the reload event of a web file is sent before the reload has read the sources, and only once',
  guarded,
  async (t) => {
    const site = await writeSite(t);
    const app = await site.start('state', { watch: true });
    const revision = async () => (await (await fetch(app.url + '/_sim/api/status')).json()).revision;
    const before = await revision();
    const gate = holdReload(t, site);
    const events = await fetch(app.url + '/__sim/events');
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel().catch(() => {}));
    await reader.read();
    const settled = editAndSettle(app, () => site.write('portal/web-files/app.js', 'window.app = 3;\n'));
    await gate.entered;
    const { value } = await reader.read();
    assert.match(value, new RegExp(`event: reload\\ndata: ${before + 1}\\n`));
    assert.match(await (await fetch(app.url + '/app.js')).text(), /^window\.app = 3;/);
    gate.release();
    await settled;
    assert.equal(await revision(), before + 1);
  },
);

test('a web file edit that only the comparison after the start finds has its early event too', guarded, async (t) => {
  const site = await writeSite(t);
  silentWatchers(t);
  let watcher;
  const sourceWatcher = (...watched) => (watcher = portableWatcher(...watched));
  const app = await site.start('state', { watch: true, sourceWatcher });
  const gate = holdReload(t, site);
  const next = await reloadEvents(t, app);
  const before = (await (await fetch(app.url + '/_sim/api/status')).json()).revision;
  const found = once(watcher, 'all');
  const settled = editAndSettle(app, () => site.write('portal/web-files/app.js', 'window.app = 3;\n'));
  // The comparison does not know that the file was there before.
  assert.deepEqual(await found.then(([event, file]) => [event, path.basename(file)]), ['add', 'app.js']);
  await gate.entered;
  assert.equal(await next(), before + 1);
  gate.release();
  assert.equal((await settled).scope, 'portal-content');
});

test('a late notice of a folder that did not change since the start causes no reload', guarded, async (t) => {
  const site = await writeSite(t);
  const watchers = silentWatchers(t);
  let watcher;
  const sourceWatcher = (...watched) => (watcher = portableWatcher(...watched));
  const app = await site.start('state', { watch: true, sourceWatcher });
  await watcher.check();
  const inner = watchers.findLast((item) => item.roots.includes(path.join(site.dir, 'portal')));
  const status = async () => (await fetch(app.url + '/_sim/api/status')).json();
  const { revision } = await status();
  const lost = once(watcher, 'lost');
  inner.emit('raw', 'change', path.join(site.dir, 'portal/web-files'), {});
  await lost;
  assert.equal((await status()).pendingReload, false);
  await watcher.check();
  const { pendingReload, revision: after } = await status();
  assert.deepEqual([pendingReload, after], [false, revision]);
  // The comparison has answered the notice: the next edit is read as any other.
  const last = await editAndSettle(app, async () => {
    await site.write(SNIPPET, 'Changed');
    inner.emit('all', 'change', path.join(site.dir, SNIPPET));
  });
  assert.equal(last.scope, 'portal-content');
});

// The events of the page's event stream; `next()` answers the revision of the next reload event.
async function reloadEvents(t, app) {
  const events = await fetch(app.url + '/__sim/events');
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  await reader.read();
  return async () => {
    for (let text = ''; ;) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'the event stream stays open');
      text += value;
      const found = /event: reload\ndata: (\d+)\n/.exec(text);
      if (found) return Number(found[1]);
    }
  };
}

for (const contentDeliveryNetwork of ['enabled', 'azure-front-door-static'])
  test(
    `a page that reads a web file on its reload event gets the new file with the ${contentDeliveryNetwork} network`,
    guarded,
    async (t) => {
      const site = await writeSite(t);
      const app = await site.start('state', {
        watch: true,
        observed: { contentDeliveryNetwork, siteVisibility: 'public', evidence: 'invented network' },
      });
      const file = async () => {
        const response = await fetch(app.url + '/app.js', { headers: { 'cache-control': 'max-age=60' } });
        return [(await response.text()).split('\n')[0], response.headers.get('x-cache')];
      };
      await file();
      assert.deepEqual(await file(), ['window.app = 1;', 'TCP_HIT']);
      const next = await reloadEvents(t, app);
      const shown = next().then(file);
      await editAndSettle(app, () => site.write('portal/web-files/app.js', 'window.app = 3;\n'));
      assert.equal((await shown)[0], 'window.app = 3;');
    },
  );

test('a web file edit does not replace the fingerprint of sources published meanwhile', guarded, async (t) => {
  const site = await writeSite(t, {
    'local/first.json': '{}',
    'local/second.json': JSON.stringify({ adx_sitesetting: [{ adx_name: 'Contoso/Banner', adx_value: 'second' }] }),
  });
  const pages = (name) => ({ pages: path.join(site.dir, `local/${name}.json`) });
  const app = await site.start('state', {
    watch: true,
    deploymentProfiles: { default: 'first', profiles: { first: pages('first'), second: pages('second') } },
  });
  const status = async () => (await fetch(app.url + '/_sim/api/status')).json();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const readdir = fs.readdir;
  let held = false;
  // The first folder digest after the edit is the one of the early event.
  t.mock.method(fs, 'readdir', async (folder, ...rest) => {
    if (
      !held &&
      String(folder) === path.join(site.dir, 'portal') &&
      /sourceDirectoryDigest/.test(new Error('caller').stack)
    ) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return readdir.call(fs, folder, ...rest);
  });
  try {
    await editAndSettle(app, async () => {
      await site.write('portal/web-files/app.js', 'window.app = 3;\n');
      await entered.promise;
      const response = await fetch(`${app.adminOrigin}/_sim/api/environment/profiles`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify({ profile: 'second' }),
      });
      assert.equal(response.status, 200, await response.text());
    });
    const { revision } = await status();
    release.resolve();
    // A complete reload reads more than the early event's digest, which has ended by then.
    await app.reload();
    assert.equal((await status()).revision, revision + 1, 'only the reload raised the revision');
  } finally {
    release.resolve();
  }
});

test('a Web API write that overlaps a reload is applied once and kept', guarded, async (t) => {
  const webApi = `- adx_name: Webapi/x_task/enabled\n  adx_value: true\n  adx_sitesettingid: 77770003-1111-4111-8111-111111111111\n- adx_name: Webapi/x_task/fields\n  adx_value: '*'\n  adx_sitesettingid: 77770004-1111-4111-8111-111111111111\n`;
  const permission = 'portal/table-permissions/Read.tablepermission.yml';
  const site = await writeSite(t, { 'portal/sitesetting.yml': webApi });
  await site.write(
    permission,
    (await site.read(permission)).replace('adx_read: true', 'adx_read: true\nadx_create: true'),
  );
  const app = await site.start('state', { tasks: tasks(1) });
  const page = await fetch(app.url + '/');
  await page.text();
  const cookie = page.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const tokenPage = await (await fetch(app.url + '/_layout/tokenhtml', { headers: { cookie } })).text();
  const token = /value="([^"]+)"/.exec(tokenPage)[1];
  const response = await actionDuringPublication(t, {
    app,
    start: () =>
      fetch(app.url + '/_api/x_tasks', {
        method: 'POST',
        headers: { cookie, __requestverificationtoken: token, 'content-type': 'application/json' },
        body: JSON.stringify({ x_name: 'Written meanwhile' }),
      }),
  });
  assert.equal(response.status, 204, await response.text());
  assert.deepEqual(app.store.state.tables.x_task.map((row) => row.x_name).sort(), ['Task 0', 'Written meanwhile']);
  assert.equal((await reloadStatus(app)).scope, 'full');
});

test(
  'a read beside a long transaction sees the committed state, and one that writes waits for it',
  guarded,
  async (t) => {
    const site = await writeSite(t);
    const { store } = await site.start('state', { tasks: tasks(1) });
    const gate = Promise.withResolvers();
    t.signal.addEventListener('abort', gate.resolve, { once: true });
    const name = () => store.state.tables.x_task[0].x_name;
    const long = store.transact(
      async () => {
        store.state.tables.x_task[0].x_name = 'From the transaction';
        await gate.promise;
      },
      { isolated: true, concurrentReads: true },
    );
    const during = await store.readOperation(async () => name());
    const writing = store.readOperation(async () => {
      await store.transact(
        () => {
          store.state.tables.x_task[0].x_note = `after ${name()}`;
        },
        { nested: true },
      );
      return name();
    });
    gate.resolve();
    await long;
    assert.equal(during, 'Task 0');
    assert.equal(await writing, 'From the transaction');
    assert.equal(store.state.tables.x_task[0].x_note, 'after From the transaction');
  },
);

/** filesTouched, with the synchronous calls that open, list or stat a file as well. */
async function allFilesTouched(t, folder, run) {
  const touched = [];
  const mocks = ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync'].map((name) => {
    const original = fsSync[name];
    return t.mock.method(fsSync, name, (file, ...rest) => {
      if (String(file).startsWith(folder)) touched.push(`${name} ${path.relative(folder, String(file))}`);
      return original.call(fsSync, file, ...rest);
    });
  });
  syncBuiltinESMExports();
  try {
    touched.push(...(await filesTouched(t, folder, run)));
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return touched;
}
const snippets = (count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `portal/content-snippets/s${index}/S${index}.en-US.contentsnippet.yml`,
      `adx_name: S${index}\nadx_contentsnippetid: ${String(index).padStart(8, '0')}-6666-4666-8666-666666666666\nadx_value: ${index}\n`,
    ]),
  );

/** What each kind of reload looks at in the export, apart from the edited template. */
async function filesLookedAt(t, count) {
  const site = await writeSite(t, snippets(count));
  const app = await startCompared(site);
  const portal = path.join(site.dir, 'portal'),
    edited = path.relative(portal, path.join(site.dir, TEMPLATE));
  const edit = (mark) => async () => site.write(TEMPLATE, `${await site.read(TEMPLATE)}<!-- ${mark} -->`);
  const others = async (run) =>
    [...new Set(await allFilesTouched(t, portal, run))].filter((entry) => !entry.endsWith(edited)).sort();
  const looked = {};
  // Nothing is known about the time before the watcher was ready: the first pass looks at every file.
  looked.first = await others(() => editAndSettle(app, edit('one')));
  looked.edit = await others(() => editAndSettle(app, edit('two')));
  assert.match(await (await fetch(app.url + '/')).text(), /<!-- two -->/);
  const late = 'adx_name: Late\nadx_contentsnippetid: 99990000-6666-4666-8666-666666666666\nadx_value: late\n';
  looked.added = await others(() =>
    editAndSettle(app, () => site.write(`${path.dirname(SNIPPET)}/Late.en-US.contentsnippet.yml`, late)),
  );
  assert.ok(app.store.state.tables.adx_contentsnippet.some((row) => row.adx_value === 'late'));
  await editAndSettle(app, edit('three'));
  looked.again = await others(() => editAndSettle(app, edit('four')));
  looked.requested = await others(() => app.reload());
  return looked;
}

test('an edit looks at the changed file only, and an added file or a requested reload at all', guarded, async (t) => {
  settleFileTimes(t);
  const small = await filesLookedAt(t, 1),
    large = await filesLookedAt(t, 40);
  // What is left is the same for every export: its settings files, and where each web file really is.
  for (const pass of ['edit', 'again']) assert.deepEqual(large[pass], small[pass], pass);
  assert.ok(!large.edit.some((entry) => /content-snippets|web-pages|web-templates/.test(entry)), large.edit.join());
  for (const pass of ['first', 'added', 'requested'])
    assert.ok(large[pass].filter((entry) => entry.includes(path.join('content-snippets', 's'))).length >= 40, pass);
});

test('a file the watcher does not report is compared by every reload', guarded, async (t) => {
  // Build folders are not watched, but an export can hold one.
  const hidden = 'portal/content-snippets/bin/Built.en-US.contentsnippet.yml';
  const built = (value) =>
    `adx_name: Built\nadx_contentsnippetid: 99990001-6666-4666-8666-666666666666\nadx_value: ${value}\n`;
  const site = await writeSite(t, { [hidden]: built('one') });
  settleFileTimes(t);
  const app = await site.start('state', { watch: true });
  const value = () => app.store.state.tables.adx_contentsnippet.find((row) => row.adx_name === 'Built').adx_value;
  await editAndSettle(app, () => site.write(SNIPPET, 'First'));
  await editAndSettle(app, () => site.write(SNIPPET, 'Second'));
  assert.equal(value(), 'one');
  await editAndSettle(app, async () => {
    await site.write(hidden, built('another'));
    await site.write(SNIPPET, 'Third');
  });
  assert.equal(value(), 'another');
});
