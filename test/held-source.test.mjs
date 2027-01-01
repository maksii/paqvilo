// @test-kind contract: a saved source that cannot be read when a reload reads it stays to be read: the previous sources stay in force, the status says so, and the file is applied once it can be read, without another file event; no hosted behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createSimulator } from '../mirage/server.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { passFileTimes } from '../mirage/test/support/file-times.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { holdFile } from './helpers/held-file.mjs';
import { ENTITY, silentWatchers, workspace } from './helpers/silent-sources.mjs';

// The source watcher of Windows is another one; what a reload does with its files is the same.
const guarded = { timeout: SCENARIO_HANG_GUARD_MS, skip: process.platform === 'win32' };
const ENTITY_FILE = 'solutions/one/Entities/x_item/Entity.xml';
const SETTING_FILE = 'portal/sitesetting.yml';
const setting = (value) =>
  `- adx_name: Invented/Banner\n  adx_value: ${value}\n  adx_sitesettingid: 77770001-1111-4111-8111-111111111111\n`;

async function started(t, options, files = {}) {
  const { root, write } = await workspace(t);
  for (const [name, text] of Object.entries({ [SETTING_FILE]: setting('first'), ...files })) await write(name, text);
  const watchers = silentWatchers(t);
  const sim = await createSimulator({
    ...options(root),
    projectRoot: root,
    solutionRoots: [path.join(root, 'solutions')],
    port: 0,
    watch: true,
  });
  ownedFixture(t).add(() => sim.close());
  const json = async (route) => (await fetch(`${sim.adminOrigin}/_sim/api${route}`)).json();
  const watcher = watchers.findLast((item) => item.roots.includes(path.join(root, 'solutions')));
  return {
    root,
    sim,
    watchers,
    save: async (name, text) => {
      await write(name, text);
      watcher.emit('all', 'change', path.join(root, name));
    },
    status: () => json('/status'),
    findings: async (code) => (await json('/diagnostics')).diagnostics.filter((entry) => entry.code === code),
  };
}
// The status is what tells that a reload failed or was published. The pause only paces the reads.
async function until(read) {
  for (;;) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const entitySet = (sim) => sim.store.state.mappings.x_item?.entitySet;
const banner = (sim) =>
  sim.store.state.tables.adx_sitesetting?.find((row) => row.adx_name === 'Invented/Banner')?.adx_value;
const portalHost = (root) => ({ sourceDir: path.join(root, 'portal') });
const standaloneHost = () => ({ runtime: { kind: 'dataverse-api' } });

for (const [name, { host, file, text, read, before, after }] of Object.entries({
  'Power Pages, a portal source': {
    host: portalHost,
    file: SETTING_FILE,
    text: setting('second'),
    read: banner,
    before: 'first',
    after: 'second',
  },
  'Power Pages, a Solution source': {
    host: portalHost,
    file: ENTITY_FILE,
    text: ENTITY('x_jobs'),
    read: entitySet,
    before: 'x_items',
    after: 'x_jobs',
  },
  'standalone, a Solution source': {
    host: standaloneHost,
    file: ENTITY_FILE,
    text: ENTITY('x_jobs'),
    read: entitySet,
    before: 'x_items',
    after: 'x_jobs',
  },
}))
  test(`a held file is applied after its release (${name})`, guarded, async (t) => {
    const { root, sim, save, status, findings } = await started(t, host);
    assert.equal(read(sim), before);
    assert.equal((await status()).failedReload, null);
    const release = holdFile(t, path.join(root, file));
    await save(file, text);
    const { failedReload } = await until(async () => {
      const current = await status();
      return current.failedReload?.retrying && current;
    });
    assert.match(failedReload.message, /cannot be read now \(EBUSY\).*previous sources stay in force/);
    assert.deepEqual(failedReload.files, [path.join(root, file)]);
    assert.equal(read(sim), before);
    assert.equal((await findings('RELOAD_FAILED')).length, 1);
    release();
    await until(() => read(sim) === after);
    await until(async () => (await status()).failedReload === null);
    assert.deepEqual(await findings('RELOAD_FAILED'), []);
  });

test('a record file that is empty for a moment does not remove its record', guarded, async (t) => {
  const { sim, save, status, root } = await started(t, portalHost);
  // Its writer has truncated it; what it writes later is not reported.
  await save(SETTING_FILE, '');
  const { failedReload } = await until(async () => {
    const current = await status();
    return current.failedReload && current;
  });
  assert.match(failedReload.message, /empty: it may still be being written/);
  assert.equal(banner(sim), 'first');
  await fs.writeFile(path.join(root, SETTING_FILE), setting('second'));
  await until(() => banner(sim) === 'second');
});

const PACK = `export default { id: 'invented-pack', name: 'Invented', description: 'Invented pack', matches: () => true, presets: () => ({}) };\n`;
for (const [name, host] of Object.entries({ 'Power Pages': portalHost, standalone: standaloneHost }))
  test(`a pack file saved after the start is reported (${name})`, guarded, async (t) => {
    const { root, watchers, findings } = await started(
      t,
      (dir) => ({ ...host(dir), dataPacks: [path.join(dir, 'pack/pack.mjs')] }),
      { 'pack/pack.mjs': PACK },
    );
    const file = path.join(root, 'pack/pack.mjs');
    assert.deepEqual(await findings('PACK_FILE_CHANGED'), []);
    await fs.writeFile(file, `${PACK}// changed\n`);
    const watcher = watchers.find((item) => item.roots.includes(path.dirname(file)));
    watcher.emit('all', 'change', file);
    watcher.emit('all', 'change', file);
    assert.deepEqual(
      (await findings('PACK_FILE_CHANGED')).map((entry) => entry.file),
      [file],
    );
  });

test('Lense keeps the previous version of a held file and shows the file after its release', guarded, async (t) => {
  const { root, write } = await workspace(t);
  const watchers = silentWatchers(t);
  const file = path.join(root, 'portal/web-files/app.js');
  await write('portal/web-files/app.js', 'one');
  passFileTimes(root);
  const refreshed = [],
    lines = [];
  const session = Object.assign(new EventEmitter(), {
    cfg: { sourceDir: path.join(root, 'portal'), site: {} },
    rewriter: { unsupported: [] },
    refresh: (files) => void refreshed.push(...files),
    rel: (name) => path.relative(root, name),
  });
  const watcher = watchSources(
    session,
    { pages: () => [] },
    { reload: false, gitWatch: false, log: (line) => lines.push(line) },
  );
  ownedFixture(t).add(() => watcher.close());
  await watcher.ready;
  const release = holdFile(t, file);
  const unread = once(session, 'unread');
  watchers[0].emit('all', 'change', file);
  const [error, files] = await unread;
  assert.deepEqual([error.code, files, refreshed], ['SOURCE_FILE_HELD', [file], []]);
  assert.equal(watcher.progress(), Infinity, 'a caller that waits for the save still waits');
  const shown = once(session, 'refreshed');
  release();
  const [event] = await shown;
  assert.deepEqual([event.files, refreshed], [[file], [file]]);
  assert.equal(lines.filter((line) => line.includes('cannot be read now')).length, 1);
});
