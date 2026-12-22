// @test-kind contract: Paqvilo's own startup profiles (docs/data-packs.md): a preset applied to a running runtime and a reset leave what a new start makes
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { writeGeneratedSolution } from './support/generated-solution.mjs';
import { settled } from './support/generated-project.mjs';

const mappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    primaryName: 'x_name',
    fields: {
      x_itemid: { dataverseType: 'uniqueidentifier' },
      x_name: { dataverseType: 'nvarchar', maxLength: 1000 },
    },
  },
};
const rows = (prefix, count, text = '') =>
  Array.from({ length: count }, (_, index) => ({
    x_itemid: `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    x_name: `${prefix}-${index}${text}`,
  }));
const rule = (id, value) => ({ id, entity: 'x_item', operations: ['create'], set: { x_name: value } });
const slice = (prefix, count, text) => ({ tables: { x_item: rows(prefix, count, text) } });

const packOf = ({ version = 1, base = rows('a', 5), datasets } = {}) => ({
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented',
  matches: () => true,
  presets: () => ({
    base: { name: 'Base', description: 'Base', mappings, tables: { x_item: base }, plugins: [rule('named', 'Named')] },
    other: { name: 'Other', description: 'Other', mappings, tables: { x_item: rows('d', 2) } },
    // Its table does not take the rows of the dataset.
    foreign: {
      name: 'Foreign',
      description: 'Foreign',
      mappings: {
        x_item: { ...mappings.x_item, idColumn: 'x_code', fields: { x_code: { dataverseType: 'nvarchar' } } },
      },
      tables: { x_item: [{ x_code: 'one' }] },
    },
  }),
  datasets: datasets ?? {
    team: { ...slice('b', 3), provenance: { version } },
    second: slice('c', 4),
  },
});

async function folder(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'profile-rebuild-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const site = async (name, id) => {
    const portal = path.join(root, name);
    await fs.mkdir(portal);
    await fs.writeFile(path.join(portal, 'website.yml'), `adx_name: ${name}\nadx_websiteid: ${id}\n`);
    return portal;
  };
  return {
    root,
    site,
    stateFile: path.join(root, 'state.json'),
    portal: await site('Contoso', '11111111-1111-4111-8111-111111111111'),
  };
}

async function start(t, options) {
  const runtime = await createSimulator({
    packs: [packOf()],
    preset: 'base',
    presetMode: 'bootstrap',
    startupProfile: { name: 'team', datasets: ['team'] },
    port: 0,
    watch: false,
    ...options,
  });
  ownedFixture(t).add(() => runtime.close());
  return runtime;
}

const post = (runtime, route) =>
  fetch(`${runtime.url}/_sim/api${route}`, {
    method: 'POST',
    headers: { 'x-sim-csrf': runtime.csrf, 'content-type': 'application/json' },
    body: '{}',
  });
const status = async (runtime) => (await fetch(`${runtime.url}/_sim/api/status`)).json();
const itemsOf = (state) => state.tables.x_item ?? [];
/** How many rows of the preset and of each dataset a state holds, for example `a5 b3`. */
const held = (state) => {
  const counts = {};
  for (const { x_itemid: id = '?' } of itemsOf(state)) counts[id[0]] = (counts[id[0]] ?? 0) + 1;
  return Object.entries(counts)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([prefix, count]) => prefix + count)
    .join(' ');
};
const change = ({ store }) =>
  store.transact(
    () => {
      store.state.tables.x_item = store.state.tables.x_item.slice(1);
      store.state.tables.x_item[0].x_name = 'Changed';
    },
    { tracked: true },
  );

test('applying the preset, a reset and restarts keep the preset and the datasets of the running profile', async (t) => {
  const { portal, stateFile } = await folder(t);
  const options = { sourceDir: portal, stateFile };
  let runtime = await start(t, options);
  const fresh = structuredClone(runtime.store.state);
  const step = async (label) => {
    assert.equal(held(runtime.store.state), 'a5 b3', label);
    assert.equal(held(await readStateFile(stateFile)), 'a5 b3', label + ', saved');
    assert.deepEqual(runtime.store.state.provenance, fresh.provenance, label);
    assert.deepEqual(runtime.store.state.plugins, fresh.plugins, label);
  };
  const restart = async (label) => {
    await runtime.close();
    runtime = await start(t, options);
    assert.deepEqual((await status(runtime)).startupPreset.appliedDatasets, [], label);
    await step(label);
  };
  await step('new state');
  await change(runtime);
  assert.equal((await post(runtime, '/presets/base/apply')).status, 200);
  await step('apply');
  await restart('restart after the apply');
  await change(runtime);
  assert.equal((await post(runtime, '/reset')).status, 200);
  await step('reset');
  assert.deepEqual((await status(runtime)).lastAppliedPreset, { id: 'base', via: 'reset' });
  await restart('restart after the reset');
});

test('a reset makes the state that a new start makes', async (t) => {
  const { portal } = await folder(t);
  const runtime = await start(t, { sourceDir: portal });
  const content = ({ tables, mappings: tableMappings, plugins, permissions, settings, provenance }) => ({
    ...{ item: tables.x_item, contact: tables.contact, mapping: tableMappings.x_item },
    ...{ plugins, permissions, settings, provenance },
  });
  // The moment a row was seeded is all that differs.
  const undated = (state) =>
    JSON.parse(JSON.stringify(state), (key, value) => (/^(?:createdon|modifiedon)$/.test(key) ? undefined : value));
  const fresh = undated(content(runtime.store.state));
  assert.equal((await post(runtime, '/presets/other/apply')).status, 200);
  assert.equal(held(runtime.store.state), 'b3 d2');
  assert.equal((await post(runtime, '/reset')).status, 200);
  assert.deepEqual(undated(content(runtime.store.state)), fresh);
});

test('a reset without a startup preset adds the datasets to the imported sources', async (t) => {
  const { portal } = await folder(t);
  const datasets = { team: { mappings, ...slice('b', 3) } };
  const runtime = await start(t, { sourceDir: portal, preset: undefined, packs: [packOf({ datasets })] });
  assert.equal(held(runtime.store.state), 'b3');
  await change(runtime);
  assert.equal((await post(runtime, '/reset')).status, 200);
  assert.equal(held(runtime.store.state), 'b3');
  assert.equal((await status(runtime)).lastAppliedPreset, null);
});

test('a dataset that does not fit the applied preset refuses it and leaves the state', async (t) => {
  const { portal, stateFile } = await folder(t);
  const runtime = await start(t, { sourceDir: portal, stateFile });
  const saved = await fs.readFile(stateFile);
  const refused = await post(runtime, '/presets/foreign/apply');
  assert.equal(refused.status, 422, await refused.clone().text());
  assert.equal(held(runtime.store.state), 'a5 b3');
  assert.deepEqual(await fs.readFile(stateFile), saved);
});

test('a reset takes over the running packs, and their receipts and drift follow', async (t) => {
  const { portal, stateFile } = await folder(t);
  const options = { sourceDir: portal, stateFile };
  await (await start(t, options)).close();
  const runtime = await start(t, { ...options, packs: [packOf({ version: 2 })] });
  const datasets = async () => (await (await fetch(runtime.url + '/_sim/api/datasets')).json()).datasets;
  const [kept] = await datasets();
  assert.deepEqual([kept.version, kept.drift], [1, true]);
  assert.equal((await post(runtime, '/reset')).status, 200);
  const [rebuilt] = await datasets();
  assert.deepEqual([rebuilt.id, rebuilt.version, rebuilt.drift], ['team', 2, false]);
  assert.equal((await status(runtime)).startupPreset.drift, undefined);
  const again = await start(t, { ...options, stateFile: undefined, packs: [packOf({ version: 2 })] });
  assert.deepEqual(runtime.store.state.provenance, again.store.state.provenance);
});

test('in a shared organization every site keeps its datasets, whichever site applies or resets', async (t) => {
  const { portal, site, stateFile } = await folder(t);
  const sibling = await site('Fabrikam', '22222222-2222-4222-8222-222222222222');
  const options = {
    sourceDir: portal,
    stateFile,
    additionalPortals: [{ sourceDir: sibling, port: 0, startupProfile: { name: 'team', datasets: ['second'] } }],
  };
  const owner = await start(t, options);
  const [member] = owner.additionalPortals;
  for (const site of [owner, member])
    for (const route of ['/presets/base/apply', '/reset']) {
      await change(owner);
      const answer = await post(site, route);
      assert.equal(answer.status, 200, await answer.clone().text());
      assert.equal(held(owner.store.state), 'a5 b3 c4', route);
      assert.deepEqual(owner.store.state.provenance.datasetSlices, ['team', 'second']);
    }
  await owner.close();
  const restarted = await start(t, options);
  assert.equal(held(restarted.store.state), 'a5 b3 c4');
  for (const site of [restarted, ...restarted.additionalPortals])
    assert.deepEqual((await status(site)).startupPreset.appliedDatasets, []);
});

test('a reset keeps users and role links written while the datasets are read, and drops other writes without starting again', async (t) => {
  const { portal, stateFile } = await folder(t);
  let during = null;
  const team = async () => {
    await during?.();
    return slice('b', 3);
  };
  const runtime = await start(t, {
    sourceDir: portal,
    stateFile,
    packs: [packOf({ datasets: { team } })],
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  const { store } = runtime;
  // Registered applications and their users survive a reset, and so does every user beside them.
  const registered = await fetch(`${runtime.url}/_sim/api/dataverse/applications`, {
    method: 'POST',
    headers: { 'x-sim-csrf': runtime.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'Invented client' }),
  });
  assert.equal(registered.status, 201, await registered.text());
  // As the Organization Web API and jobs write: outside the queue of the administration changes.
  const insert = (table, row) => store.transact(() => store.insertRow(table, store.tableRows(table), row));
  const ordinary = () =>
    store.transact(() => {
      store.state.tables.x_item[0].x_name = `Changed ${reads}`;
      // What an audited update, an upload and a Solution export of ordinary rows leave there.
      for (const part of ['auditDetails', 'files', 'exportJobs'])
        store.state.dataverse[part] = { ...store.state.dataverse[part], [`invented-${reads}`]: { size: reads } };
    });
  let reads = 0;
  const reset = async (write) => {
    reads = 0;
    during = async () => {
      reads++;
      await write(reads);
    };
    const answer = await post(runtime, '/reset');
    during = null;
    return answer;
  };

  let answer = await reset(ordinary);
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.equal(reads, 1);
  assert.equal(held(store.state), 'a5 b3');
  assert.ok(itemsOf(store.state).every((row) => !row.x_name.startsWith('Changed')));

  const systemuserid = 'e0000000-0000-4000-8000-000000000001',
    { roleid } = store.state.tables.role[0];
  const link = { systemuserroleid: 'e0000000-0000-4000-8000-000000000002', systemuserid, roleid };
  // The ordinary writes go on beside the user and, during the second read, the role link.
  answer = await reset(async (read) => {
    await ordinary();
    if (read === 1) await insert('systemuser', { systemuserid, fullname: 'Added meanwhile' });
    if (read === 2) await insert('systemuserroles', link);
  });
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.equal(reads, 3);
  assert.equal(held(store.state), 'a5 b3');
  const kept = (state) => ({
    users: ['SYSTEM', 'Invented client', 'Added meanwhile'].map(
      (name) => state.tables.systemuser.filter((row) => row.fullname === name).length,
    ),
    links: state.tables.systemuserroles.filter((row) => row.systemuserroleid === link.systemuserroleid).length,
  });
  assert.deepEqual(kept(store.state), { users: [1, 1, 1], links: 1 });

  // Users that never stop changing end the reset with a conflict instead of a loss.
  answer = await reset((read) =>
    store.transact(() => {
      store.state.tables.systemuser.find((row) => row.systemuserid === systemuserid).fullname = `Renamed ${read}`;
    }),
  );
  assert.equal(answer.status, 409);
  assert.equal(reads, 3);
  assert.equal(store.state.tables.systemuser.find((row) => row.systemuserid === systemuserid).fullname, 'Renamed 3');
});

test('the state file stays about the size of its content after a reset and restarts with datasets', async (t) => {
  const { root, portal, stateFile } = await folder(t);
  const solutionRoot = path.join(root, 'solution');
  await writeGeneratedSolution(solutionRoot, { workflows: 20, forms: 20, views: 20, tables: 20, columns: 20 });
  const text = ' invented'.repeat(40);
  const packs = [
    packOf({
      base: rows('a', 1000, text),
      datasets: { team: slice('b', 2000, text), second: slice('c', 2000, text) },
    }),
  ];
  const options = {
    sourceDir: portal,
    stateFile,
    projectRoot: root,
    solutionRoots: [solutionRoot],
    packs,
    persistence: { journalThresholdBytes: 0 },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  };
  const sized = async (label, runtime, expected) => {
    await settled(runtime);
    assert.equal(held(await readStateFile(stateFile)), expected, label);
    const content = Buffer.byteLength(JSON.stringify(await readStateFile(stateFile)));
    const { size } = await fs.stat(stateFile);
    assert.ok(size < content * 1.25, `${label}: ${size} bytes for ${content} bytes of content`);
  };
  const runtime = await start(t, options);
  assert.equal((await post(runtime, '/reset')).status, 200);
  await sized('reset', runtime, 'a1000 b2000');
  await sized('restart', await start(t, options), 'a1000 b2000');
  const startupProfile = { name: 'team', datasets: ['team', 'second'] };
  await sized('added dataset', await start(t, { ...options, startupProfile }), 'a1000 b2000 c2000');
  await sized('restart again', await start(t, { ...options, startupProfile }), 'a1000 b2000 c2000');
});
