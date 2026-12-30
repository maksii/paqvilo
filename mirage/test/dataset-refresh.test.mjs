// @test-kind contract: a kept state reports datasets that the pack or the profile changed, and a requested refresh replaces exactly one (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runMirageCommand } from '../cli-command.mjs';
import { DataStore } from '../lib/data.mjs';
import { applyStartupDatasets, refreshDataset } from '../lib/data-generation.mjs';
import { contactId, contoso, mappings, packStateFixture, rule } from './fixtures/pack-state.mjs';

const contact = (n, fullname, extra) => ({ contactid: contactId(n), fullname, ...extra });
const items = (version, rows, extra) => ({ provenance: { version }, mappings, tables: { contact: rows }, ...extra });
const profile = [{ id: 'items', pack: 'contoso' }];
const names = (app) =>
  app.store
    .tableRows('contact')
    .map((row) => row.fullname)
    .sort();
const drift = (app) => app.state().status.startupPreset.drift ?? [];
const pack1 = contoso({ datasets: { items: () => items('1', [contact(3, 'Item v1'), contact(5, 'Dropped')]) } });
const pack2 = contoso({ datasets: { items: () => items('2', [contact(3, 'Item v2'), contact(4, 'New in v2')]) } });

test('a changed version is reported with both versions and leaves the state alone, until the start refreshes it', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(pack1, { datasets: profile });
  assert.deepEqual(drift(first), []);
  await first.store.create('contact', contact(9, 'Mine'), { admin: true });
  await first.close();

  const kept = await start(pack2, { datasets: profile });
  assert.deepEqual(names(kept), ['Dropped', 'Item v1', 'Mine']);
  const [finding] = drift(kept);
  assert.equal(finding.code, 'DATASET_DRIFT');
  assert.match(finding.message, /Dataset 'items' .*stored version 1, current version 2.*--refresh-dataset items/);
  const reported = (await kept.call('/diagnostics')).value.diagnostics;
  assert.equal(reported.filter((entry) => entry.code === 'DATASET_DRIFT').length, 1);
  const live = (await kept.call('/preflight')).value.diagnostics;
  assert.equal(live.filter((entry) => entry.code === 'DATASET_DRIFT').length, 1);
  await kept.close();

  const refreshed = await start(pack2, { datasets: profile, refreshDatasets: ['items'] });
  assert.deepEqual(names(refreshed), ['Item v2', 'Mine', 'New in v2']);
  assert.deepEqual(drift(refreshed), []);
  assert.deepEqual(refreshed.state().status.startupPreset.refreshedDatasets, ['items']);
  await refreshed.close();
  const settled = await start(pack2, { datasets: profile });
  assert.deepEqual(drift(settled), []);
});

test('the administration refreshes one dataset, and an unknown one is refused by name', async (t) => {
  const { start } = await packStateFixture(t);
  await (await start(pack1, { datasets: profile })).close();
  const app = await start(pack2, { datasets: profile });
  const before = (await app.call('/datasets')).value;
  assert.equal(before.datasets[0].drift, true);
  assert.equal(before.datasets[0].version, '1');
  const unknown = await app.call('/datasets/nope/refresh', 'POST', {});
  assert.equal(unknown.status, 404);
  assert.match(JSON.stringify(unknown.value), /'nope' is not applied.*Applied datasets: items/);
  const denied = await fetch(app.url + '/_sim/api/datasets/items/refresh', { method: 'POST' });
  assert.equal(denied.status, 403);
  assert.deepEqual(names(app), ['Dropped', 'Item v1']);
  const answer = await app.call('/datasets/items/refresh', 'POST', {});
  assert.equal(answer.status, 200, JSON.stringify(answer.value));
  assert.deepEqual(answer.value.refreshed, {
    id: 'items',
    pack: 'contoso',
    version: '2',
    previousVersion: '1',
    added: { contact: 2 },
    removed: { contact: 2 },
  });
  assert.deepEqual(answer.value.drift, []);
  assert.deepEqual(drift(app), []);
  assert.deepEqual(names(app), ['Item v2', 'New in v2']);
});

test('reapplying the preset with its datasets also ends the report', async (t) => {
  const { start } = await packStateFixture(t);
  await (await start(pack1, { datasets: profile })).close();
  const app = await start(pack2, { datasets: profile });
  assert.equal(drift(app).length, 1);
  assert.equal((await app.call('/presets/base/apply', 'POST', {})).status, 200);
  assert.deepEqual(drift(app), []);
});

test('changed options are reported; no version with the same options reports nothing and runs no generator', async (t) => {
  const { start } = await packStateFixture(t);
  let calls = 0;
  const plain = contoso({
    datasets: {
      items: () => {
        calls++;
        return { mappings, tables: { contact: [contact(3, 'Item')] } };
      },
    },
  });
  const options = (extra) => ({ datasets: [{ id: 'items', pack: 'contoso', seed: 7, counts: { rows: 2 }, ...extra }] });
  await (await start(plain, options())).close();
  const same = await start(plain, options());
  assert.deepEqual(drift(same), []);
  assert.equal(calls, 1);
  await same.close();
  for (const extra of [{ seed: 8 }, { counts: { rows: 3 } }, { patchRows: true }]) {
    const app = await start(plain, options(extra));
    const [finding] = drift(app);
    assert.deepEqual(finding?.changes, ['options'], JSON.stringify(extra));
    assert.match(finding.message, new RegExp(Object.keys(extra)[0]));
    await app.close();
  }
  assert.equal(calls, 1);
});

test('a version declared beside the function is compared without running it, and a failing generator only warns', async (t) => {
  const { start } = await packStateFixture(t);
  let calls = 0;
  const declared = (version) =>
    contoso({
      datasets: {
        items: Object.assign(
          () => {
            calls++;
            return { mappings, tables: { contact: [contact(3, 'Item')] } };
          },
          { version },
        ),
      },
    });
  await (await start(declared('a'), { datasets: profile })).close();
  const changed = await start(declared('b'), { datasets: profile });
  assert.match(drift(changed)[0].message, /stored version a, current version b/);
  assert.equal(calls, 1);
  await changed.close();
  const failing = contoso({
    datasets: {
      items: () => {
        throw new Error('No source folder.');
      },
    },
  });
  const app = await start(failing, { datasets: profile });
  assert.equal(drift(app)[0].code, 'DATASET_VERSION_UNAVAILABLE');
  assert.match(drift(app)[0].message, /'items'.*No source folder/);
});

test('a refresh takes back rules, permissions, personas and receipts of its slice only', async (t) => {
  const { start } = await packStateFixture(t);
  const dataset = (version, name) =>
    items(version, [contact(3, 'Item ' + name)], {
      plugins: [rule('slice-' + name, name)],
      permissions: [{ id: 'grant-' + name, entity: 'contact', scope: 'global', operations: ['read'] }],
      personaCatalog: {
        version: 1,
        groups: [{ id: 'team-' + name, label: 'Team ' + name }],
        personas: [{ key: 'persona-' + name, contactId: contactId(3), group: 'team-' + name }],
      },
    });
  const other = () => items('1', [contact(6, 'Other')], { plugins: [rule('other', 'other')] });
  const datasets = [
    { id: 'items', pack: 'contoso', additivePermissions: true },
    { id: 'later', pack: 'contoso' },
  ];
  const first = await start(contoso({ datasets: { items: () => dataset('1', 'one'), later: other } }), { datasets });
  await first.call('/plugins', 'POST', rule('mine', 'my value'));
  await first.close();
  const app = await start(contoso({ datasets: { items: () => dataset('2', 'two'), later: other } }), {
    datasets,
    refreshDatasets: ['items'],
  });
  const { state } = app.store;
  assert.deepEqual(
    state.plugins.map(({ id }) => id),
    ['slice-two', 'other', 'mine'],
  );
  assert.deepEqual(state.provenance.datasetSlices, ['items', 'later']);
  assert.equal(state.provenance.datasetSliceDetails.items.provenance.version, '2');
  assert.deepEqual(state.provenance.datasetSliceDetails.items.pluginIds, ['slice-two']);
  assert.deepEqual(
    state.datasetPermissions.items.permissions.map(({ id }) => id),
    ['grant-two'],
  );
  const grants = state.permissions.map(({ id }) => id);
  assert.ok(grants.includes('grant-two') && !grants.includes('grant-one'), grants.join());
  assert.deepEqual(
    state.personaCatalog.personas.map(({ key }) => key),
    ['persona-two'],
  );
  assert.deepEqual(
    state.personaCatalog.groups.map(({ id }) => id),
    ['team-two'],
  );
});

// @test-kind security: a permission that a dataset no longer brings grants nothing after another grant source either
test('a refresh replaces the permissions of its slice while the exported ones count', async (t) => {
  const { start } = await packStateFixture(t);
  const dataset = (version, name) =>
    items(version, [contact(3, 'Item ' + name)], {
      permissions: [{ id: 'grant-' + name, entity: 'contact', scope: 'global', operations: ['read'] }],
    });
  const datasets = [{ id: 'items', pack: 'contoso' }];
  const own = { id: 'mine', entity: 'contact', scope: 'global', operations: ['read'] };
  const first = await start(contoso({ datasets: { items: () => dataset('1', 'one') } }), { datasets });
  await first.call('/permissions', 'POST', own);
  assert.equal((await first.call('/config', 'PATCH', { permissionSource: 'exported' })).status, 200);
  await first.close();
  const app = await start(contoso({ datasets: { items: () => dataset('2', 'two') } }), {
    datasets,
    refreshDatasets: ['items'],
  });
  const grants = () => app.store.state.permissions.map(({ id }) => id).filter((id) => /^(?:grant-|mine)/.test(id));
  assert.deepEqual(grants(), []);
  assert.deepEqual(app.store.state.provenance.datasetSliceDetails.items.added.permissions, ['grant-two']);
  assert.equal((await app.call('/config', 'PATCH', { permissionSource: 'configured' })).status, 200);
  assert.deepEqual(grants().sort(), ['grant-two', 'mine']);
});

test('a refresh starts a state whose slice rule no longer fits the pack, and the refusal names it', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const stamped = items('1', [], { plugins: [rule('slice-stamp', { op: 'contosoStamp' })] });
  const operators = { expressionOperators: { contosoStamp: () => 'stamp' } };
  await (await start(contoso({ ...operators, datasets: { items: stamped } }), { datasets: profile })).close();
  const next = contoso({ datasets: { items: items('2', [contact(4, 'New')]) } });
  await assert.rejects(start(next, { datasets: profile }), (error) => {
    assert.equal(error.code, 'STATE_RULE_UNLOADABLE');
    assert.deepEqual(error.details, { stateFile, rule: 'slice-stamp', dataset: 'items', pack: 'contoso' });
    assert.match(error.message, /--refresh-dataset items/);
    return true;
  });
  const app = await start(next, { datasets: profile, refreshDatasets: ['items'] });
  assert.deepEqual(app.store.state.plugins, []);
  assert.deepEqual(names(app), ['New']);
});

test('a failed refresh changes neither the runtime nor the state file', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  await (await start(pack1, { datasets: profile })).close();
  const before = await fs.readFile(stateFile, 'utf8');
  const broken = contoso({
    datasets: {
      items: () =>
        items('2', [contact(3, 'Item', { parentcustomerid: { id: contactId(8), logical_name: 'account' } })]),
    },
  });
  await assert.rejects(start(broken, { datasets: profile, refreshDatasets: ['items'] }), {
    code: 'DATASET_LOOKUP_UNRESOLVED',
  });
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
  const app = await start(broken, { datasets: profile });
  const answer = await app.call('/datasets/items/refresh', 'POST', {});
  assert.equal(answer.status, 422);
  assert.deepEqual(names(app), ['Dropped', 'Item v1']);
  assert.equal(drift(app).length, 1);
});

// The merge itself, without a host.
const emptyState = () => ({
  mappings: structuredClone(mappings),
  tables: { contact: [], account: [] },
  permissions: [],
  plugins: [],
});
const item = { id: 'items', profile: 'items', counts: {}, pack: 'contoso' };
const sources = (fragment) => ({ packs: [contoso({ datasets: { items: fragment } })], library: {} });

for (const storage of ['array', 'paged']) {
  test(`runtime patches preserve an omitted explicit version and replace a cleared one (${storage})`, async (t) => {
    const store = new DataStore();
    t.after(() => store.close());
    const state = emptyState();
    const contacts = [1, 2, 3, 4].map((n) => contact(n, 'Before', { versionnumber: 21 - n }));
    state.tables.contact =
      storage === 'array' ? contacts : store.ensureRecordSession().from(contacts, { primaryKey: 'contactid' });
    const runtime = (rows) => ({
      ...sources({ patchRows: true, tables: { contact: rows } }),
      records: store.recordContext(),
    });
    // The checkpoint has rows but no stored counter. Clearing its highest version cannot reuse it.
    await applyStartupDatasets(state, [item], runtime([contact(1, 'Changed', { versionnumber: null })]));
    assert.equal(state.tables.contact[0].versionnumber, 21);
    await refreshDataset(
      state,
      item,
      runtime([
        contact(2, 'Patched once'),
        contact(3, 'Imported', { versionnumber: 30 }),
        contact(3, 'Keep explicit'),
        contact(4, 'Imported', { versionnumber: 50 }),
        contact(4, 'Clear explicit', { versionnumber: null }),
        contact(5, 'Added'),
      ]),
    );
    const [, ordinary, retained, cleared, added] = state.tables.contact;
    assert.equal(retained.versionnumber, 30);
    assert.deepEqual(
      new Set([ordinary.versionnumber, cleared.versionnumber, added.versionnumber]),
      new Set([51, 52, 53]),
    );
    assert.equal(state.rowVersion, 53);
  });

  test(`refreshing a runtime slice advances only changed stored versions above imported versions (${storage})`, async (t) => {
    const store = await new DataStore().init();
    t.after(() => store.close());
    const state = emptyState();
    const contacts = [
      contact(1, 'Before', { versionnumber: 6 }),
      contact(2, 'Same', { versionnumber: 7 }),
      contact(3, 'Legacy'),
      contact(4, 'Original', { versionnumber: 8 }),
      contact(5, 'Old', { versionnumber: 9 }),
    ];
    state.tables.contact =
      storage === 'array' ? contacts : store.ensureRecordSession().from(contacts, { primaryKey: 'contactid' });
    const runtime = (rows) => ({
      ...sources({ patchRows: true, tables: { contact: rows } }),
      records: store.recordContext(),
    });
    await applyStartupDatasets(state, [item], runtime([contact(1, 'Before')]));
    assert.equal(state.tables.contact[0].versionnumber, 6);
    const ifMatch = store.etag(state.tables.contact[0]);
    const legacyTag = store.etag(state.tables.contact[2]);
    await refreshDataset(
      state,
      item,
      runtime([
        contact(1, 'After'),
        contact(2, 'Same'),
        contact(3, 'Changed'),
        contact(4, 'Temporary'),
        contact(4, 'Original'),
        contact(5, 'Imported', { versionnumber: 30 }),
        contact(6, 'New'),
        contact(7, 'Imported', { versionnumber: 40 }),
      ]),
    );
    const [changed, same, legacy, reverted, explicit, added, imported] = state.tables.contact;
    assert.equal(changed.fullname, 'After');
    assert.ok(changed.versionnumber > 40);
    assert.throws(() => store.assertPrecondition({ logicalName: 'contact' }, changed, { ifMatch }), {
      status: 412,
      code: 'PreconditionFailed',
    });
    assert.equal(same.versionnumber, 7);
    assert.deepEqual(legacy, contact(3, 'Changed'));
    assert.notEqual(store.etag(legacy), legacyTag);
    assert.equal(reverted.versionnumber, 8);
    assert.equal(explicit.versionnumber, 30);
    assert.ok(added.versionnumber > 40);
    assert.notEqual(changed.versionnumber, added.versionnumber);
    assert.equal(imported.versionnumber, 40);
    assert.equal(state.rowVersion, 42);
  });
}

test('a dropped row that other data still refers to stays, with what it refers to, and is named', async () => {
  const account = (n) => ({ accountid: contactId(n), name: 'Account ' + n });
  const state = emptyState();
  const old = {
    tables: {
      account: [account(1), account(2)],
      contact: [contact(3, 'Dropped', { parentcustomerid: { id: contactId(1), logical_name: 'account' } })],
    },
  };
  await applyStartupDatasets(state, [item], sources(old));
  state.tables.account.push({ accountid: contactId(7), name: 'Mine', primarycontactid: contactId(3) });
  const report = await refreshDataset(state, item, sources({ tables: { contact: [contact(4, 'New')] } }));
  assert.deepEqual(report.keptRows, [
    { table: 'contact', id: contactId(3) },
    { table: 'account', id: contactId(1) },
  ]);
  assert.deepEqual(state.tables.account.map(({ name }) => name).sort(), ['Account 1', 'Mine']);
  // The kept rows still belong to the slice, so a refresh after the reference is gone removes them.
  state.tables.account = state.tables.account.filter(({ name }) => name !== 'Mine');
  await refreshDataset(state, item, sources({ tables: { contact: [contact(4, 'New')] } }));
  assert.deepEqual(state.tables.account, []);
  assert.deepEqual(state.tables.contact, [contact(4, 'New')]);
});

test('rows that were in the state before the slice are not taken back', async () => {
  const state = emptyState();
  state.tables.contact.push(contact(3, 'Mine'));
  const old = { tables: { contact: [contact(3, 'Shadowed'), contact(5, 'Added')] } };
  await applyStartupDatasets(state, [item], sources(old));
  await refreshDataset(state, item, sources({ tables: { contact: [] } }));
  assert.deepEqual(state.tables.contact, [contact(3, 'Mine')]);
});

test('a receipt of an earlier toolkit refreshes the rows the new version names and says so', async () => {
  const state = emptyState();
  state.tables.contact.push(contact(3, 'Item v1'), contact(5, 'Dropped'));
  state.provenance = {
    datasetSlices: ['items'],
    datasetSliceDetails: { items: { packId: 'contoso', provenance: {} } },
  };
  const report = await refreshDataset(state, item, sources({ tables: { contact: [contact(3, 'Item v2')] } }));
  assert.equal(report.incomplete, true);
  assert.deepEqual(state.tables.contact.map(({ fullname }) => fullname).sort(), ['Dropped', 'Item v2']);
  assert.ok(state.provenance.datasetSliceDetails.items.added);
});

test('preflight compares the saved state without starting or writing it', async (t) => {
  const { root, start, stateFile } = await packStateFixture(t);
  const source = (version, operator) => `const id = '33333333-3333-4333-8333-000000000003';
const mappings = ${JSON.stringify(mappings)};
export default { id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  expressionOperators: ${operator ? '{ contosoStamp: () => 1 }' : '{}'},
  presets: () => ({ base: { name: 'Base', description: 'Rules', mappings, tables: { contact: [] } } }),
  datasets: { items: () => ({ provenance: { version: '${version}' }, mappings, tables: { contact: [{ contactid: id, fullname: 'x' }] },
    plugins: [{ id: 'slice-stamp', entity: 'contact', operations: ['create'], set: { jobtitle: { op: 'contosoStamp' } } }] }) } };`;
  const module1 = path.join(root, 'pack-1.mjs');
  await fs.writeFile(module1, source('1', true));
  await fs.writeFile(path.join(root, 'pack-2.mjs'), source('2', true));
  await fs.writeFile(path.join(root, 'pack-3.mjs'), source('3', false));
  const { default: first } = await import(pathToFileURL(module1));
  await (await start(first, { datasets: profile })).close();
  const before = await fs.readFile(stateFile, 'utf8');
  const preflight = async (version, ...args) => {
    const config = path.join(root, `v${version}.yml`);
    await fs.writeFile(
      config,
      `sites:\n  contoso:\n    source: portal\n    defaultEnv: local\n    environments: { local: 'http://127.0.0.1:8787' }\n    mirage:\n      dataPacks: [./pack-${version}.mjs]\n      profiles: { team: { preset: base, datasets: [{ id: items, pack: contoso }] } }\n`,
    );
    let text = '';
    const code = await runMirageCommand(
      ['preflight', '--config', config, '--site', 'contoso', '--profile', 'team', '--state', stateFile, ...args],
      { cwd: root, stdout: { write: (part) => (text += part) }, stderr: { write: (part) => (text += part) } },
    );
    return { code, text };
  };
  const same = await preflight(1);
  assert.equal(same.code, 0, same.text);
  assert.doesNotMatch(same.text, /items/);
  const changed = await preflight(2);
  assert.equal(changed.code, 0, changed.text);
  assert.match(changed.text, /Dataset 'items' .*stored version 1, current version 2/);
  const report = JSON.parse((await preflight(2, '--json')).text);
  assert.equal(report.diagnostics.filter((entry) => entry.code === 'DATASET_DRIFT').length, 1);
  const refused = await preflight(3);
  assert.equal(refused.code, 1, refused.text);
  assert.match(refused.text, /BLOCKING unsupported state:pack-rules - .*'slice-stamp'.*--refresh-dataset items/);
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
});
