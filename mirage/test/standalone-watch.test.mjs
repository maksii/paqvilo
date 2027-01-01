// @test-kind contract: Mirage's own standalone source watcher ignores its outputs and reloads authored XML; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { passFileTimes } from './support/file-times.mjs';
import { onlySentinelReloads } from './support/source-sentinel.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ID = '11111111-1111-4111-8111-111111111111';
// No event reports an ignored change. That the outputs start no reload is proven by the edits of the authored XML that
// follow them (support/source-sentinel.mjs): every one of them is read by one reload pass, alone. No wait is timed; a
// reload that never comes is ended by the runner's --test-timeout, not by a deadline of this test.
for (const level of [null, 'simulation'])
  // Hang guard only: it starts a simulator and drives it through its reloads; on a loaded slow host that is slow, not hung.
  test(
    `standalone watcher ignores runtime/build/DATA outputs and reloads authored XML (${level ?? 'legacy'})`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-source-watch-'));
      ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
      const files = {
        'Other/Solution.xml':
          '<ImportExportXml><SolutionManifest><UniqueName>InventedWatch</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
        'Entities/x_item/Entity.xml':
          '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><LocalizedNames><LocalizedName description="Before" languagecode="1033"/></LocalizedNames><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
        'pack/data.json': JSON.stringify({ records: [{ x_itemid: ID, x_name: 'Before' }] }),
        'pack/pack.mjs':
          "export default {id:'invented-watch',name:'Invented watch',description:'Invented watcher fixture',matches:()=>true,presets:()=>({}),dataFiles:[{file:'data.json',tables:{x_item:{path:['records'],idColumn:'x_itemid'}}}]};",
      };
      for (const [relative, content] of Object.entries(files)) {
        const file = path.join(root, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
      passFileTimes(root);
      const sim = await createSimulator({
        projectRoot: root,
        solutionRoots: [root],
        runtime: { kind: 'model-driven' },
        // Windows watcher events can retain the on-disk casing while CLI paths differ.
        stateFile: path.join(
          root,
          level ? (process.platform === 'win32' ? 'OTHER' : 'Other') : '.paqvilo',
          'state.json',
        ),
        packs: [path.join(root, 'pack', 'pack.mjs')],
        initial: { tables: { x_item: [{ x_itemid: ID, x_name: 'Before' }] } },
        ...(level ? { simulation: { level } } : {}),
        watch: true,
      });
      ownedFixture(t).add(() => sim.close());
      // The root itself is a selected Solution. Runtime checkpoint/cache and pack DATA
      // therefore sit below the watch root and must not be mistaken for authored XML.
      let at = await sim.sourcesSettled();
      await sim.store.update('x_item', ID, { x_name: 'Saved record' }, { admin: true });
      const revision = sim.store.revision;
      for (const relative of ['bin/generated.xml', 'obj/compiled.json', 'Entities/x_item/bin/build.xml']) {
        const file = path.join(root, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, '<generated/>');
      }
      assert.equal(sim.store.revision, revision, 'Runtime outputs must not cause source reload/save loops.');
      assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Saved record');
      // The outputs are below the watched Solution root, as the authored XML is: one watch reports both.
      const entityFile = path.join(root, 'Entities/x_item/Entity.xml');
      const edited = (label) =>
        files['Entities/x_item/Entity.xml'].replace('description="Before"', `description="${label}"`);
      const singular = async () => (await (await fetch(sim.url + '/_apps/api')).json()).tables.x_item.singular;
      at = await onlySentinelReloads(
        sim,
        at,
        entityFile,
        edited('After source edit'),
        'Runtime outputs must not cause source reload/save loops.',
      );
      assert.equal(await singular(), 'After source edit');
      // The reload wrote its checkpoint: the store's revision is another, and the saved row is kept.
      assert.notEqual(sim.store.revision, revision);
      at = await onlySentinelReloads(
        sim,
        at,
        entityFile,
        edited('After another source edit'),
        'The reload checkpoint must not trigger another reload.',
      );
      await onlySentinelReloads(sim, at, entityFile, edited('After one more edit'), 'Nor does a late notice of it.');
      assert.equal(await singular(), 'After one more edit');
      assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Saved record');
    },
  );
