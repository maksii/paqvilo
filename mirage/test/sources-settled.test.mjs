// @test-kind contract: simulator.sourcesSettled() is Mirage's own awaitable for its source watcher; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as later } from 'node:timers/promises';
import { sourceSettlement } from '../lib/simulator-handle.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { passFileTimes } from './support/file-times.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ENTITY = (label) =>
  `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><LocalizedNames><LocalizedName description="${label}" languagecode="1033"/></LocalizedNames><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>`;
// A table definition that ends in the middle of an element: no reload can read it.
const BROKEN_ENTITY = '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"';
const PAGE = (title) => `adx_webpageid: home\nadx_name: ${title}\nadx_partialurl: /\nadx_isroot: true`;
const FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedSettled</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/Entities/x_item/Entity.xml': ENTITY('Before'),
  'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
  'portal/Home.webpage.yml': PAGE('Home'),
};
const HOSTS = {
  'Power Pages': {
    options: (root) => ({ sourceDir: path.join(root, 'portal'), solutionRoots: [path.join(root, 'solution')] }),
    source: 'portal/Home.webpage.yml',
    edited: PAGE,
    // What the host shows of the edit, and of the sources it started with.
    shown: (sim) => sim.portal.records.find((record) => record.adx_webpageid === 'home')?.adx_name,
    first: 'Home',
    // The failed reload as the status of the host has it, null when the last reload published.
    failed: async (sim) => (await (await fetch(`${sim.adminOrigin}/__sim/api/status`)).json()).failedReload,
  },
  standalone: {
    options: (root) => ({ runtime: { kind: 'model-driven' }, solutionRoots: [path.join(root, 'solution')] }),
    source: 'solution/Entities/x_item/Entity.xml',
    edited: ENTITY,
    shown: async (sim) => (await (await fetch(sim.url + '/_apps/api')).json()).tables.x_item.singular,
    first: 'Before',
    failed: async (sim) => sim.state({ summary: true }).status.failedReload,
  },
};

async function start(t, host, options = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sources-settled-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  passFileTimes(root);
  const sim = await createSimulator({ ...host.options(root), projectRoot: root, port: 0, watch: true, ...options });
  ownedFixture(t).add(() => sim.close());
  const entity = path.join(root, 'solution/Entities/x_item/Entity.xml');
  const besideEntity = host.source !== 'solution/Entities/x_item/Entity.xml';
  // Writes the table definition as no reload can read it, then the edit `label` of a source beside it: no pass between
  // the two writes can publish.
  const breakSources = async (label) => {
    await fs.writeFile(entity, BROKEN_ENTITY);
    if (besideEntity) await fs.writeFile(path.join(root, host.source), host.edited(label));
  };
  // Writes the table definition whole again, in one write: the reload after it shows the edit `label`.
  const repairSources = (label) => fs.writeFile(entity, ENTITY(besideEntity ? 'Before' : label));
  return { sim, source: path.join(root, host.source), breakSources, repairSources };
}

test('a wait with after ends when nothing waits or is tried again: published it resolves, failed it rejects', async () => {
  let idle = true;
  const settlement = sourceSettlement({ idle: () => idle, ended: () => null });
  const outcome = (promise) =>
    promise.then(
      (answer) => ({ answer }),
      (error) => ({ error }),
    );
  const failure = new Error('Invented reload failure.');
  // The pass failed and the watcher tries again: the wait goes on, whatever the count says.
  const edit = outcome(settlement.settled({ after: 0 }));
  let ended = false;
  void edit.then(() => (ended = true));
  idle = false;
  settlement.passEnded(['a.yml'], failure);
  settlement.check();
  await later(0);
  assert.equal(ended, false, 'a failed pass that is tried again does not end the wait');
  // The attempt after it publishes.
  settlement.passEnded(['a.yml']);
  idle = true;
  settlement.check();
  assert.deepEqual(await edit, { answer: { reloads: 2, changed: ['a.yml'] } });
  // The last attempt failed and nothing is tried again: the wait rejects with that failure.
  const broken = outcome(settlement.settled({ after: 2 }));
  settlement.passEnded(['b.yml'], failure);
  settlement.check();
  assert.deepEqual(await broken, { error: failure });
  // A wait that begins after the failure still asks about the same edit; the count alone is answered without it.
  assert.deepEqual(await outcome(settlement.settled({ after: 2 })), { error: failure });
  assert.deepEqual(await settlement.settled(), { reloads: 3, changed: ['b.yml'] });
  // A pass that publishes ends the failure.
  settlement.passEnded(['b.yml']);
  settlement.check();
  assert.deepEqual(await settlement.settled({ after: 3 }), { reloads: 4, changed: ['b.yml'] });
});

for (const [name, host] of Object.entries(HOSTS)) {
  // Hang guard only: the test starts a runtime and waits for its reloads with the watcher's own write-stability and
  // debounce times; nothing here asserts how long they take.
  test(
    `${name}: sourcesSettled resolves at once when nothing waits, and after the reload of an edit with after`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const { sim, source } = await start(t, host);
      const idle = await sim.sourcesSettled();
      assert.deepEqual(idle, { reloads: 0, changed: [] });
      assert.deepEqual(await sim.sourcesSettled({}), idle, 'no pass ran in between');
      await fs.writeFile(source, host.edited('Edited by the test'));
      const settled = await sim.sourcesSettled({ after: idle.reloads });
      assert.equal(settled.reloads, 1);
      assert.deepEqual(
        settled.changed.map((file) => path.basename(file)),
        [path.basename(source)],
      );
      assert.equal(await host.shown(sim), 'Edited by the test', 'the edit is in force when the promise resolves');
      // The answer is a copy, and a pass that reload() asked for counts with no reported file.
      settled.changed.length = 0;
      await sim.reload();
      assert.deepEqual(await sim.sourcesSettled({ after: settled.reloads }), { reloads: 2, changed: [] });
    },
  );

  test(`${name}: sourcesSettled with after rejects with the error of a reload that failed, and the count stays readable`, async (t) => {
    const { sim, breakSources, repairSources } = await start(t, host, { watch: false });
    const before = await sim.sourcesSettled();
    await breakSources('Edited');
    await assert.rejects(sim.reload(), { code: 'SOURCE_RELOAD_REJECTED' });
    await assert.rejects(sim.sourcesSettled({ after: before.reloads }), (error) => {
      assert.equal(error.code, 'SOURCE_RELOAD_REJECTED');
      assert.match(error.message, /Entity\.xml/);
      return true;
    });
    assert.equal(await host.shown(sim), host.first, 'the sources before the failed reload stay in force');
    // Without `after` the call asks about no edit: it answers the count to wait from.
    const failed = await sim.sourcesSettled();
    assert.deepEqual(failed, { reloads: before.reloads + 1, changed: [] });
    await repairSources('Edited');
    await sim.reload();
    assert.deepEqual(await sim.sourcesSettled({ after: failed.reloads }), { reloads: failed.reloads + 1, changed: [] });
    assert.equal(await host.shown(sim), 'Edited');
  });

  // Hang guard only, as above. The watcher tries a failed reload again for several seconds before it gives up: the
  // test waits for the answer of the runtime and asserts no duration.
  test(
    `${name}: sourcesSettled with after waits while the watcher tries a failed reload again, and rejects once it has given up`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const { sim, breakSources, repairSources } = await start(t, host);
      const before = await sim.sourcesSettled();
      await breakSources('Edited');
      await assert.rejects(sim.sourcesSettled({ after: before.reloads }), { code: 'SOURCE_RELOAD_REJECTED' });
      const failed = await sim.sourcesSettled();
      assert.ok(
        failed.reloads > before.reloads + 1,
        `the first failed pass did not end the wait: ${failed.reloads - before.reloads} passes ended before it did`,
      );
      assert.equal((await host.failed(sim)).retrying, false, 'the wait ended when no further attempt was to come');
      assert.equal(await host.shown(sim), host.first, 'the edit is not in force');

      await repairSources('Edited');
      await sim.sourcesSettled({ after: failed.reloads });
      assert.equal(await host.shown(sim), 'Edited');
      assert.equal(await host.failed(sim), null);
    },
  );

  test(`${name}: sourcesSettled refuses what it does not know and ends with the runtime`, async (t) => {
    const { sim } = await start(t, host, { watch: false });
    await assert.rejects(sim.sourcesSettled({ since: 1 }), /does not know the option 'since'/);
    for (const after of [-2, 1.5, '1', null])
      await assert.rejects(sim.sourcesSettled({ after }), /after must be the reloads of an earlier answer/);
    // No pass ends on this runtime: the wait ends with it.
    const ended = assert.rejects(sim.sourcesSettled({ after: 0 }), { code: 'HostEnded' });
    await sim.close();
    await ended;
    await assert.rejects(sim.sourcesSettled(), { code: 'HostEnded' });
  });
}
