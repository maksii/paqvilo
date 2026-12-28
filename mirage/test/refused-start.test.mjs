// @test-kind contract: a start that is refused leaves an existing state file as it was, whatever it was asked to refresh (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readStateFile } from '../lib/state-storage.mjs';
import { activeFlow, operationFixture } from './fixtures/operation-defaults.mjs';
import { contactId, contoso, mappings, packStateFixture, rule } from './fixtures/pack-state.mjs';

// No handler exists for the exported flow: the setting is checked once the organization is composed.
const unavailable = { [activeFlow]: { mode: 'handler' } };
const pack = (version) =>
  contoso({
    rules: [rule('title', version)],
    datasets: {
      items: () => ({
        provenance: { version },
        mappings,
        tables: { contact: [{ contactid: contactId(3), fullname: `Item ${version}` }] },
      }),
    },
  });
const hosts = {
  'Power Pages': () => ({}),
  standalone: (root) => ({
    sourceDir: undefined,
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
  }),
};

for (const [host, hostOptions] of Object.entries(hosts))
  for (const [format, persistence] of Object.entries({
    'plain JSON': undefined,
    journal: { journalThresholdBytes: 0 },
  }))
    test(`${host}, ${format}: edited rules and datasets survive a refused start`, async (t) => {
      const { root, stateFile, start } = await packStateFixture(t);
      const { root: sources } = await operationFixture(t);
      const datasets = host === 'Power Pages' ? [{ id: 'items', pack: 'contoso' }] : [];
      const profile = (operations) => ({
        ...hostOptions(root),
        persistence,
        solutionRoots: [path.join(sources, 'solution')],
        startupProfile: { name: 'team', datasets },
        ...(operations ? { operations } : {}),
      });
      const first = await start(pack('1'), profile());
      await first.store.transact(() => {
        first.store.state.plugins[0].set.jobtitle = 'edited';
      });
      await first.close();
      const before = await fs.readFile(stateFile);
      const refresh = { refreshRules: true, ...(datasets.length ? { refreshDatasets: ['items'] } : {}) };
      for (const options of [{}, refresh, { presetMode: 'always' }]) {
        await assert.rejects(start(pack('2'), { ...profile(unavailable), ...options }), /No trusted project handler/);
        assert.ok(before.equals(await fs.readFile(stateFile)), `${JSON.stringify(options)} changed the file`);
      }

      const accepted = await start(pack('2'), { ...profile(), ...refresh });
      const live = [accepted.store.state.plugins, accepted.store.state.tables.contact];
      assert.equal(live[0][0].set.jobtitle, '2');
      if (datasets.length) assert.ok(live[1].some((row) => row.fullname === 'Item 2'));
      await accepted.close();
      const saved = await readStateFile(stateFile);
      assert.deepEqual(
        JSON.parse(JSON.stringify([saved.plugins, saved.tables.contact])),
        JSON.parse(JSON.stringify(live)),
      );
    });
