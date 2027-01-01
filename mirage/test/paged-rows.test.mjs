// @test-kind contract: Paqvilo's own paged record storage (docs/state-storage.md): every path accepts a paged row, and appended rows cost about their size
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { applyStartupDatasets } from '../lib/data-generation.mjs';
import { importSolutionSecurity } from '../lib/dataverse-security.mjs';
import { batchRecordEdits, pagedRecordsOf, readRecordValues } from '../lib/record-tables.mjs';
import { cloneStateData } from '../lib/state-clone.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { disableSteps, originalStepSimulator, pluginFixture, pluginId } from './plugin-fixture.mjs';

const CONTACT = '55555555-5555-4555-8555-555555555555';
const mappings = {
  contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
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
// Unordered keys, as random GUIDs are, but the same in every run.
const guid = (index) => {
  const hex = createHash('sha256').update(String(index)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const items = (count, from = 0) =>
  Array.from({ length: count }, (_, index) => ({ x_itemid: guid(from + index), x_name: `Item ${from + index}` }));

async function folder(t, files = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paged-rows-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const all = {
    'website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    const file = path.join(root, 'portal', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  return { portal: path.join(root, 'portal'), stateFile: path.join(root, 'state.json') };
}
async function start(t, pack, options) {
  const runtime = await createSimulator({
    packs: [{ id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true, ...pack }],
    preset: 'paged',
    presetMode: 'bootstrap',
    port: 0,
    watch: false,
    dataverse: { enabled: false },
    ...options,
  });
  ownedFixture(t).add(() => runtime.close());
  return runtime;
}
const pagedPreset = (tables) => () => ({
  paged: {
    name: 'Paged',
    description: 'Paged rows',
    createOwned: ({ records }) => ({
      mappings: structuredClone(mappings),
      tables: Object.fromEntries(
        Object.entries(tables).map(([table, rows]) => [
          table,
          records.table(rows, { primaryKey: mappings[table].idColumn }),
        ]),
      ),
    }),
  },
});
const recordFiles = async (stateFile) => {
  let bytes = 0;
  for (const name of await fs.readdir(stateFile + '.records'))
    if (name.endsWith('.pages')) bytes += (await fs.stat(path.join(stateFile + '.records', name))).size;
  return bytes;
};

test('a portal whose contact table is paged starts, signs its contact in and shows their name', async (t) => {
  const { portal, stateFile } = await folder(t, {
    'web-pages/home/Home.webpage.yml':
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
    'web-pages/home/Home.webpage.copy.html': '<p id="name">Hello {{ user.fullname }}</p>',
  });
  const address = { value: 'Example Street', kind: { id: 'home' } };
  const contact = { contactid: CONTACT, fullname: 'Ada Example', statecode: 0, address };
  const pack = { presets: pagedPreset({ contact: [contact] }) };
  const signedIn = { sourceDir: portal, stateFile };
  for (const run of ['new', 'restarted']) {
    const runtime = await start(t, pack, signedIn);
    assert.ok(pagedRecordsOf(runtime.store.state.tables.contact), run);
    const page = await fetch(runtime.url + '/', { headers: signInHeaders(runtime, CONTACT) });
    assert.equal(page.status, 200, run);
    assert.match(await page.text(), /Hello Ada Example/, run);
    assert.ok((await recordFiles(stateFile)) > 0, run);
    await runtime.close();
  }
});

test('a copy of a paged row is plain data, also inside another object', async (t) => {
  const store = await new DataStore().init();
  t.after(() => store.close());
  const rows = store
    .ensureRecordSession()
    .from([{ x_itemid: guid(1), owner: { id: 'one' } }], { primaryKey: 'x_itemid' });
  assert.throws(() => structuredClone(rows[0]), { name: 'DataCloneError' });
  for (const [value, copy] of [
    [rows[0], cloneStateData(rows[0])],
    [{ row: rows[0] }, cloneStateData({ row: rows[0] })],
    [{ ...rows[0] }, cloneStateData({ ...rows[0] })],
  ]) {
    assert.deepEqual(copy, JSON.parse(JSON.stringify(value)));
    assert.deepEqual(structuredClone(copy), copy);
  }
});

test('a dataset adds its rows to a paged table for about their size, and twice the rows cost twice as much', async (t) => {
  const written = async (count) => {
    const { portal, stateFile } = await folder(t);
    const added = items(count);
    const runtime = await start(
      t,
      { presets: pagedPreset({ x_item: [] }), datasets: { team: () => ({ tables: { x_item: added } }) } },
      { sourceDir: portal, stateFile, startupProfile: { name: 'team', datasets: ['team'] } },
    );
    const { store } = runtime;
    assert.ok(pagedRecordsOf(store.state.tables.x_item));
    assert.equal(store.state.tables.x_item.length, count);
    assert.equal(store.get('x_item', guid(count - 1), { admin: true })?.x_name, `Item ${count - 1}`);
    const bytes = await recordFiles(stateFile);
    assert.ok(bytes < 2 * JSON.stringify(added).length, `${bytes} bytes of record files for ${count} rows`);
    return bytes;
  };
  const once = await written(10000);
  const twice = await written(20000);
  assert.ok(twice < once * 2.2, `${once} bytes, then ${twice}`);
});

test('a dataset function streams its rows into the paged storage of the runtime', async (t) => {
  const { portal, stateFile } = await folder(t);
  const received = [];
  function* streamed() {
    yield* items(3000);
    // A repeated key and a row the table already has: the first one stays.
    yield { x_itemid: guid(5).toUpperCase(), x_name: 'Repeated' };
    yield { x_itemid: guid(9000), x_name: 'Replaced' };
  }
  const pack = {
    presets: () => ({
      plain: { name: 'Plain', description: 'Plain rows', mappings, tables: { x_item: items(1, 9000), contact: [] } },
    }),
    datasets: {
      team: ({ records, profile }) => {
        received.push(profile);
        return { tables: { x_item: records.table(streamed(), { primaryKey: 'x_itemid' }) } };
      },
    },
  };
  const options = {
    sourceDir: portal,
    stateFile,
    preset: 'plain',
    startupProfile: { name: 'team', datasets: ['team'] },
  };
  const runtime = await start(t, pack, options);
  const check = ({ store }) => {
    const rows = store.state.tables.x_item;
    assert.ok(pagedRecordsOf(rows));
    assert.equal(rows.length, 3001);
    assert.deepEqual([rows[0].x_name, rows[1].x_name, rows.at(-1).x_name], ['Item 9000', 'Item 0', 'Item 2999']);
    assert.equal(store.get('x_item', guid(5), { admin: true }).x_name, 'Item 5');
  };
  check(runtime);
  await runtime.close();
  const restarted = await start(t, pack, options);
  check(restarted);
  assert.deepEqual(received, ['team']);
});

test('startup validates unchanged paged rows once and checks a new revision again', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const rows = store.ensureRecordSession().from(items(8), { primaryKey: 'x_itemid' });
  const state = { mappings, tables: { x_item: rows }, permissions: [] };
  const reads = t.mock.method(pagedRecordsOf(rows), 'raw');
  let unchangedReads;
  const datasets = {
    first: {},
    second: {},
    third() {
      unchangedReads = reads.mock.callCount();
      delete rows[2];
      return {};
    },
  };
  const slices = Object.keys(datasets).map((id) => ({ id, profile: id }));
  await assert.rejects(
    applyStartupDatasets(state, slices, { packs: [{ id: 'contoso', datasets }] }),
    /State.tables.x_item rows must be objects/,
  );
  assert.equal(unchangedReads, rows.length);
});

test('identical runtime patches keep paged payloads and still allow a later patch to advance the version', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const rows = store.ensureRecordSession().from(
    items(2).map((row, i) => ({ ...row, versionnumber: i + 1 })),
    { primaryKey: 'x_itemid' },
  );
  const state = { mappings, tables: { x_item: rows }, permissions: [] };
  const table = pagedRecordsOf(rows);
  const original = table.id(0);
  const same = items(2);
  same[0].omitted = undefined;
  const changed = { x_itemid: guid(1), x_name: 'Changed' };
  const datasets = { patch: { patchRows: true, tables: { x_item: [...same, changed] } } };
  await applyStartupDatasets(state, [{ id: 'patch', profile: 'patch' }], {
    packs: [{ id: 'contoso', datasets }],
    records: {},
  });
  assert.equal(table.id(0), original);
  assert.deepEqual(
    [...readRecordValues(rows)],
    [
      { ...items(1)[0], versionnumber: 1 },
      { ...changed, versionnumber: 3 },
    ],
  );
});

test('an identical patch still detaches a held row and separates aliased slots', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const rows = store.ensureRecordSession().from(items(3), { primaryKey: 'x_itemid' });
  const state = { mappings, tables: { x_item: rows }, permissions: [] };
  const patch = (id, index) => {
    const datasets = { [id]: { patchRows: true, tables: { x_item: items(1, index) } } };
    return applyStartupDatasets(state, [{ id, profile: id }], { packs: [{ id: 'contoso', datasets }], records: {} });
  };
  const held = rows[0];
  await patch('first', 0);
  held.x_name = 'Detached';
  assert.equal(rows[0].x_name, 'Item 0');
  rows[2] = rows[1];
  await patch('second', 1);
  rows[1].x_name = 'Edited';
  assert.equal(rows[2].x_name, 'Item 1');
});

test('two table names for the same rows share version tracking for patches and additions', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const initial = [
    { key: 'a', versionnumber: 1 },
    { key: 'b', versionnumber: 2 },
    { key: 'e', value: { a: 1, b: 2 }, versionnumber: 3 },
  ];
  const mapping = { idColumn: 'key' };
  const tables = {
    alpha: [
      { key: 'a', title: 'A' },
      { key: 'c' },
      { key: 'e', value: { b: 2, a: 1 } },
      { key: 'f', versionnumber: 10 },
    ],
    beta: [{ key: 'b', title: 'B' }, { key: 'd' }, { key: 'f', title: 'F' }],
  };
  const datasets = { patch: { patchRows: true, tables } };
  for (const rows of [structuredClone(initial), store.ensureRecordSession().from(initial, { primaryKey: 'key' })]) {
    const state = { mappings: { alpha: mapping, beta: mapping }, tables: { alpha: rows, beta: rows }, permissions: [] };
    await applyStartupDatasets(state, [{ id: 'patch', profile: 'patch' }], {
      packs: [{ id: 'contoso', datasets }],
      records: {},
    });
    assert.deepEqual(Object.keys(rows[2].value), ['b', 'a']);
    assert.equal(rows[2].versionnumber, 3);
    assert.equal(rows[4].versionnumber, 10);
    assert.deepEqual(
      new Set([...readRecordValues(rows)].map((row) => row.versionnumber)),
      new Set([3, 10, 11, 12, 13, 14]),
    );
    assert.equal(state.rowVersion, 14);
  }
});

test('a dataset patches and adds rows of a paged table as it does in an array', async (t) => {
  const store = await new DataStore().init();
  t.after(() => store.close());
  const slice = {
    patchRows: true,
    tables: {
      x_item: [
        { x_itemid: guid(3), x_name: 'Patched' },
        { x_itemid: guid(100), x_name: 'Added' },
        { x_itemid: guid(3), x_name: 'Patched twice' },
        { x_itemid: guid(100).toUpperCase(), x_name: 'Added, then patched' },
      ],
    },
  };
  const packs = [{ id: 'contoso', name: 'Contoso', description: 'Invented', datasets: { team: slice } }];
  const merged = async (rows) => {
    const state = { version: 1, mappings: structuredClone(mappings), tables: { x_item: rows }, permissions: [] };
    Object.assign(state, { plugins: [], settings: {} });
    await applyStartupDatasets(state, [{ id: 'team', profile: 'team' }], { packs, library: {} });
    return state;
  };
  const expected = await merged(items(50));
  const paged = await merged(store.ensureRecordSession().from(items(50), { primaryKey: 'x_itemid' }));
  const table = pagedRecordsOf(paged.tables.x_item);
  assert.ok(table);
  assert.deepEqual([...readRecordValues(paged.tables.x_item)], expected.tables.x_item);
  assert.deepEqual(paged.provenance, expected.provenance);
  assert.deepEqual(table.primaryPositions('x_itemid', guid(100)), [50]);
  assert.deepEqual(table.primaryPositions('x_itemid', guid(3)), [3]);
});

test('the key index after a batch of edits names every row where it is', async (t) => {
  const store = await new DataStore().init();
  t.after(() => store.close());
  const rows = store.ensureRecordSession().from(items(40), { primaryKey: 'x_itemid' });
  const model = items(40);
  const both = (edit) => [edit(rows), edit(model)];
  const edits = [
    (table) => table.push({ x_itemid: guid(200), x_name: 'Added' }),
    (table) => (table[table.length - 1] = { x_itemid: guid(201), x_name: 'Replaced' }),
    (table) => table.splice(3, 4),
    (table) => (table[0] = { x_itemid: guid(0), x_name: 'Changed' }),
    (table) => (table[0] = { x_itemid: guid(0), x_name: 'Changed again' }),
    (table) => table.push({ x_itemid: guid(202), x_name: 'Gone' }),
    (table) => table.pop(),
  ];
  const located = () => {
    const paged = pagedRecordsOf(rows);
    assert.deepEqual([...readRecordValues(rows)], model);
    assert.equal([...paged.keyTree.entries()].length, model.length);
    for (const [index, row] of model.entries())
      assert.deepEqual(paged.primaryPositions('x_itemid', row.x_itemid), [index]);
  };
  batchRecordEdits(rows, () => edits.forEach(both));
  located();
  // A batch that fails leaves an index of the rows it wrote, and an index that cannot be written is given up.
  assert.throws(() =>
    batchRecordEdits(rows, () => {
      both(edits[0]);
      throw new Error('Invented failure');
    }),
  );
  located();
  const paged = pagedRecordsOf(rows);
  t.mock.method(paged, 'prepareSmallIndex', () => {
    throw new Error('Invented index failure');
  });
  assert.throws(() => batchRecordEdits(rows, () => both(edits[0])), /Invented index failure/);
  assert.equal(paged.keyTree, null);
  assert.deepEqual([...readRecordValues(rows)], model);
});

test('a portal create with a synchronous C# step works when every table is paged', { skip: CLR_SKIP }, async (t) => {
  const fixture = await pluginFixture(t),
    initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await disableSteps(fixture.solution, 4, 11);
  initial.mappings.contact = structuredClone(mappings.contact);
  initial.tables.contact = [{ contactid: CONTACT, fullname: 'Ada Example', statecode: 0 }];
  const widget = pluginId(88);
  initial.tables.fx_widget = [{ fx_widgetid: widget, fx_title: 'Stored', fx_note: null }];
  const app = await originalStepSimulator(t, fixture, initial, {
    source: `using System;using Microsoft.Xrm.Sdk;using Microsoft.Xrm.Sdk.Query;
namespace Invented.WidgetRules { public sealed class Validate : IPlugin { public void Execute(IServiceProvider services) {
 var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
 var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
 var service = factory.CreateOrganizationService(null);
 var stored = service.Retrieve("fx_widget", new Guid("${widget}"), new ColumnSet("fx_title"));
 var target = (Entity)context.InputParameters["Target"];
 target["fx_note"] = "Step saw " + stored["fx_title"];
}}}`,
    evidence: 'Invented read grant',
    grants: [{ entity: 'fx_widget', operations: ['read'] }],
  });
  const { store } = app;
  await store.transact(() => {
    const session = store.ensureRecordSession();
    for (const [table, rows] of Object.entries(store.state.tables)) {
      const primaryKey = store.state.mappings[table]?.idColumn;
      store.state.tables[table] = session.from(rows, { primaryKey });
    }
  });
  assert.ok(Object.values(store.state.tables).every((rows) => pagedRecordsOf(rows)));
  const operation = await fetch(`${app.url}/__sim/api/operations/${encodeURIComponent('plugin-step:' + pluginId(3))}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ mode: 'clr' }),
  });
  assert.equal(operation.status, 200);
  const created = await fetch(app.url + '/_api/fx_widgets', {
    method: 'POST',
    headers: {
      ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
      'content-type': 'application/json',
      __RequestVerificationToken: app.csrf,
    },
    body: JSON.stringify({ fx_title: 'Created' }),
  });
  assert.equal(created.status, 204, await created.text());
  const row = store.tableRows('fx_widget').at(-1);
  assert.deepEqual([row.fx_title, row.fx_note], ['Created', 'Step saw Stored']);
});

test('an update of a paged row answers and stores what its follow-up rule changed in the same row', async (t) => {
  const { stateFile } = await folder(t);
  const store = await new DataStore({ file: stateFile }).init();
  t.after(() => store.close());
  store.state.mappings = structuredClone(mappings);
  store.state.tables.x_item = store.ensureRecordSession().from(items(2), { primaryKey: 'x_itemid' });
  store.state.plugins = [
    {
      id: 'follow-up',
      entity: 'x_item',
      operation: 'update',
      enabled: true,
      secondary: [
        {
          entity: 'x_item',
          operation: 'update',
          match: { x_itemid: { literal: guid(0) } },
          set: { x_name: { literal: 'Changed by the rule' } },
        },
      ],
    },
  ];
  const result = await store.update('x_items', guid(0), { x_name: 'Sent' }, { admin: true });
  assert.equal(result.x_name, 'Changed by the rule');
  assert.equal(store.get('x_item', guid(0), { admin: true }).x_name, 'Changed by the rule');
});

test('an imported column security profile keeps its name in a paged table', async (t) => {
  const store = await new DataStore().init();
  t.after(() => store.close());
  const primaryKey = 'fieldsecurityprofileid';
  store.state.tables.fieldsecurityprofile = store.ensureRecordSession().from([], { primaryKey });
  importSolutionSecurity(store, guid(1), { fieldSecurityProfiles: [{ id: guid(2), name: 'Contoso profile' }] });
  const [profile] = readRecordValues(store.state.tables.fieldsecurityprofile);
  assert.deepEqual(
    { ...profile },
    {
      ...{ fieldsecurityprofileid: guid(2), name: 'Contoso profile', description: null },
      ismanaged: false,
    },
  );
});
