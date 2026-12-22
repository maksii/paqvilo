// @test-kind contract: Paqvilo's own source reload, documented in mirage/docs/bootstrap-and-sources.md: a page never waits for a phase of a reload, and is answered from the previous sources until the reload is published
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { editAndSettle, writeSite } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const SNIPPET = 'portal/content-snippets/greeting/Greeting.en-US.contentsnippet.value.html';
const TASKS = [1, 2, 3].map((number) => ({
  x_taskid: `0000000${number}-3333-4333-8333-333333333333`,
  x_name: `Task ${number}`,
}));

/** Holds the first call of `object[name]` that `matches`, before or (`after`) once it has run, until `release`. */
function holdCall(t, object, name, matches, { after = false } = {}) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const original = object[name];
  let held = false;
  const hold = async () => {
    entered.resolve();
    await release.promise;
  };
  t.mock.method(object, name, async function (...args) {
    if (held || !matches(...args)) return original.apply(this, args);
    held = true;
    if (!after) await hold();
    const result = await original.apply(this, args);
    if (after) await hold();
    return result;
  });
  return { entered: entered.promise, release: release.resolve };
}
function calledFrom(name) {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try {
    return new Error('caller').stack.includes(name);
  } finally {
    Error.stackTraceLimit = limit;
  }
}
const ENTITY = 'solution/Entities/x_task/Entity.xml';
const portalFolder = (site) => (folder) => String(folder) === path.join(site.dir, 'portal');
/** The phases of a reload in their order: what to hold. */
const PHASES = {
  content: {
    'lists the export': (t, site) =>
      holdCall(t, fs, 'readdir', (folder) => portalFolder(site)(folder) && calledFrom('importer.mjs')),
    'calculates the fingerprint': (t, site) =>
      holdCall(t, fs, 'readdir', (folder) => portalFolder(site)(folder) && calledFrom('sourceDirectoryDigest')),
    'publishes the rows': (t, site, app) =>
      holdCall(t, app.store, 'transact', (_work, options) => options?.lazyReadSnapshot === true),
  },
  full: {
    'reads the Solution': (t, site) =>
      holdCall(t, fs, 'stat', (file) => String(file).startsWith(path.join(site.dir, 'solution'))),
    'calculates the fingerprint': (t, site) =>
      holdCall(t, fs, 'readdir', (folder) => portalFolder(site)(folder) && calledFrom('sourceDirectoryDigest')),
    'starts its transaction': (t, site, app) =>
      holdCall(t, app.store, 'transact', (_work, options) => options?.isolated === true),
    'has composed the state inside its transaction': (t, site, app) =>
      holdCall(t, app.store, 'replaceState', () => true, { after: true }),
  },
};
const EDITS = {
  content: (site) => site.write(SNIPPET, 'Changed'),
  full: async (site) => {
    await site.write(SNIPPET, 'Changed');
    await site.write(ENTITY, (await site.read(ENTITY)).replace('>x_tasks<', '>x_jobs<'));
  },
};
for (const [scope, phases] of Object.entries(PHASES))
  for (const [phase, hold] of Object.entries(phases))
    test(`a page is answered from the previous sources while a ${scope} reload ${phase}`, guarded, async (t) => {
      const site = await writeSite(t);
      const app = await site.start('state', { watch: true, tasks: TASKS });
      const page = async () => (await fetch(app.url + '/')).text();
      const gate = hold(t, site, app);
      const settled = editAndSettle(app, () => EDITS[scope](site));
      await gate.entered;
      assert.match(await page(), /<i>Hello<\/i>.*<output>3:Task 1<\/output>/s);
      assert.equal(app.store.state.mappings.x_task.entitySet, 'x_tasks');
      gate.release();
      assert.equal((await settled).scope, scope === 'full' ? 'full' : 'portal-content');
      assert.match(await page(), /<i>Changed<\/i>.*<output>3:Task 1<\/output>/s);
      assert.equal(app.store.state.mappings.x_task.entitySet, scope === 'full' ? 'x_jobs' : 'x_tasks');
    });
