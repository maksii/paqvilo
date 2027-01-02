// @test-kind contract: a start takes back the temporary datasets that its startup profile does not name, keeps what a person changed and says so (mirage/docs/data-packs.md, "Temporary datasets")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { applyStartupDatasets, takeBackDatasets } from '../lib/data-generation.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { profileDatasets } from '../lib/startup-profiles.mjs';
import { openDates, guid } from './support/record-dates-store.mjs';
import { contactId, contoso, mappings, packStateFixture, rule } from './fixtures/pack-state.mjs';

const contact = (n, fullname, extra) => ({ contactid: contactId(n), fullname, ...extra });
const accountId = (n) => contactId(n).replace(/^3{8}/, '55555555');
const account = (n, name, extra) => ({ accountid: accountId(n), name, ...extra });
const lookup = (logical_name, id) => ({ id, logical_name });
const PACK = contoso({
  rules: [rule('base', 'Base')],
  datasets: {
    common: { mappings, tables: { contact: [contact(1, 'Common')] } },
    calls: {
      mappings,
      tables: {
        account: [account(1, 'Service')],
        contact: [contact(2, 'Call A', { parentcustomerid: lookup('account', accountId(1)) }), contact(3, 'Call B')],
      },
      plugins: [rule('calls', 'Calls')],
      permissions: [
        { id: 'calls-read', name: 'Calls', entity: 'contact', scope: 'global', operations: ['read'], roles: [] },
      ],
      personaCatalog: {
        version: 1,
        groups: [{ id: 'calls', label: 'Calls' }],
        personas: [{ key: 'caller', group: 'calls', contactId: contactId(2), label: 'Caller' }],
      },
    },
  },
});
const A = { datasets: [{ id: 'common', pack: 'contoso' }] };
const B = { datasets: [...A.datasets, { id: 'calls', pack: 'contoso', temporary: true }] };
const LASTING = { datasets: [...A.datasets, { id: 'calls', pack: 'contoso' }] };

const shown = ({ store }) => ({
  contacts: store
    .tableRows('contact')
    .map((row) => row.fullname)
    .toSorted(),
  accounts: store
    .tableRows('account')
    .map((row) => row.name)
    .toSorted(),
  rules: store.state.plugins.map(({ id }) => id).toSorted(),
  permissions: store.state.permissions.map(({ id }) => id).filter((id) => id === 'calls-read'),
  personas: (store.state.personaCatalog?.personas ?? []).map(({ key }) => key),
  slices: store.state.provenance.datasetSlices,
});
const WITHOUT = {
  contacts: ['Common'],
  accounts: [],
  rules: ['base'],
  permissions: [],
  personas: [],
  slices: ['common'],
};
const WITH = {
  contacts: ['Call A', 'Call B', 'Common'],
  accounts: ['Service'],
  rules: ['base', 'calls'],
  permissions: ['calls-read'],
  personas: ['caller'],
  slices: ['common', 'calls'],
};
const startup = (app) => app.state().status.startupPreset;
const reported = async (app, code) =>
  (await app.call('/diagnostics')).value.diagnostics.filter((entry) => entry.code === code);

test('switching profiles to and fro leaves each the data it names', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  for (const [profile, expected, takenBack] of [
    [A, WITHOUT],
    [B, WITH],
    [B, WITH],
    [A, WITHOUT, ['calls']],
    [B, WITH],
    [{}, WITHOUT, ['calls']],
  ]) {
    const app = await start(PACK, profile);
    assert.deepEqual(shown(app), expected);
    assert.deepEqual(startup(app).takenBackDatasets, takenBack);
    assert.equal(startup(app).drift, undefined);
    assert.equal((await reported(app, 'DATASET_TAKEN_BACK')).length, takenBack ? 1 : 0);
    await app.close();
    assert.deepEqual((await readStateFile(stateFile)).provenance.datasetSlices, expected.slices);
  }
});

test('edits of other rows survive, and a changed row or rule of the dataset stays and is named once', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(PACK, B);
  await first.store.update('contact', contactId(1), { fullname: 'Common, mine' }, { admin: true });
  await first.store.update('contact', contactId(3), { fullname: 'Call B, mine' }, { admin: true });
  await first.store.create('contact', contact(9, 'Mine'), { admin: true });
  assert.equal((await first.call('/plugins/calls', 'PATCH', { enabled: false })).status, 200);
  await first.close();

  const next = await start(PACK, A);
  assert.deepEqual(shown(next).contacts, ['Call B, mine', 'Common, mine', 'Mine']);
  assert.deepEqual(shown(next).rules, ['base', 'calls']);
  const [finding] = startup(next).drift;
  assert.equal(finding.code, 'DATASET_ROWS_KEPT');
  assert.deepEqual(finding.changedRows, [{ table: 'contact', id: contactId(3) }]);
  assert.deepEqual([finding.changedRules, finding.referencedRows], [['calls'], []]);
  assert.match(
    finding.message,
    /'calls' was taken back, but these stay.*changed since: contact\(.*changed rules: calls/,
  );
  await next.close();

  const later = await start(PACK, A);
  assert.equal(startup(later).drift, undefined);
  assert.ok(shown(later).contacts.includes('Call B, mine'));
  await later.close();

  // The dataset returns beside the kept row, which is now no row of its own.
  const again = await start(PACK, B);
  assert.deepEqual(shown(again).contacts, ['Call A', 'Call B, mine', 'Common, mine', 'Mine']);
  await again.close();
  const last = await start(PACK, A);
  assert.deepEqual(shown(last).contacts, ['Call B, mine', 'Common, mine', 'Mine']);
});

const only = (...rows) => ({ mappings, tables: { contact: rows } });
for (const [name, calls, patch] of [
  ['gave only the ID of', only({ contactid: contactId(2) }), only()],
  ['has no column left in', only(contact(2, 'Call')), only(contact(2, 'Patched'))],
])
  test(`an edited row stays when the temporary dataset ${name} it, and goes without an edit`, async (t) => {
    const pack = contoso({ datasets: { calls, patch } });
    const lasting = [{ id: 'patch', pack: 'contoso', patchRows: true }];
    const temporary = { datasets: [{ id: 'calls', pack: 'contoso', temporary: true }, ...lasting] };
    const people = ({ store }) => store.tableRows('contact').map(({ fullname, jobtitle }) => [fullname, jobtitle]);
    const patched = patch.tables.contact.map(({ fullname }) => fullname);
    for (const edited of [false, true]) {
      const { start } = await packStateFixture(t);
      const first = await start(pack, temporary);
      assert.equal(people(first).length, 1);
      if (edited) await first.store.update('contact', contactId(2), { jobtitle: 'Mine' }, { admin: true });
      await first.close();
      const next = await start(pack, { datasets: lasting });
      if (edited) {
        assert.deepEqual(people(next), [[patched[0], 'Mine']]);
        const [finding] = startup(next).drift;
        assert.equal(finding.code, 'DATASET_ROWS_KEPT');
        assert.deepEqual(finding.changedRows, [{ table: 'contact', id: contactId(2) }]);
      } else {
        assert.deepEqual(
          people(next),
          patched.map((fullname) => [fullname, undefined]),
        );
        assert.equal(startup(next).drift, undefined);
      }
      await next.close();
    }
  });

test('a row that other data refers to stays, with what it refers to', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(PACK, B);
  const mine = account(9, 'Mine', { primarycontactid: lookup('contact', contactId(2)) });
  await first.store.create('account', mine, { admin: true });
  await first.close();
  const next = await start(PACK, A);
  assert.deepEqual(shown(next).contacts, ['Call A', 'Common']);
  assert.deepEqual(shown(next).accounts, ['Mine', 'Service']);
  const [finding] = startup(next).drift;
  assert.deepEqual(finding.changedRows, []);
  assert.deepEqual(finding.referencedRows.map(({ table }) => table).toSorted(), ['account', 'contact']);
});

test('a dataset that is not temporary stays, and the start names it', async (t) => {
  const { start } = await packStateFixture(t);
  await (await start(PACK, LASTING)).close();
  const next = await start(PACK, A);
  assert.deepEqual(shown(next), WITH);
  assert.deepEqual(startup(next).otherDatasets, ['calls']);
  assert.equal(startup(next).takenBackDatasets, undefined);
  await next.close();
  // The option counts from the next time the dataset is applied, and the start says how.
  const changed = await start(PACK, B);
  assert.match(startup(changed).drift[0].message, /options.*--refresh-dataset calls/);
  await changed.close();
  await (await start(PACK, { ...B, refreshDatasets: ['calls'] })).close();
  assert.deepEqual(shown(await start(PACK, A)), WITHOUT);
});

test('a refused start takes nothing back', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  await (await start(PACK, B)).close();
  const before = await fs.readFile(stateFile, 'utf8');
  await assert.rejects(
    start(PACK, {
      startupProfile: { name: 'team', datasets: ['common'], operations: { 'cloud-flow:none': { mode: 'off' } } },
    }),
  );
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
});

test('a preset applied while the profile runs, and a reset, keep the dataset temporary', async (t) => {
  const { start } = await packStateFixture(t);
  for (const route of ['preset', 'reset']) {
    const app = await start(PACK, B);
    if (route === 'preset') await app.applyPreset('base');
    else assert.equal((await app.call('/reset', 'POST', {})).status, 200);
    assert.deepEqual(shown(app), WITH, route);
    await app.close();
    const next = await start(PACK, A);
    assert.deepEqual(shown(next), WITHOUT, route);
    await next.close();
  }
});

// @test-kind security: no table permission of a temporary dataset outlives the profile, also when a preset replaced its rows
test('a start that applies its preset leaves no grant or persona of the temporary dataset', async (t) => {
  const { start } = await packStateFixture(t);
  await (await start(PACK, B)).close();
  assert.deepEqual(shown(await start(PACK, { ...A, presetMode: 'always' })), WITHOUT);
});

test('the days that asOf counts are no change of a row, an edit beside them is one', async () => {
  let now = Date.parse('2026-12-10T12:00:00Z');
  const request = (n) => ({ x_requestid: guid(n), x_name: `Row ${n}`, x_duedate: '2026-12-02' });
  const pack = {
    id: 'contoso',
    time: { asOf: '2026-11-30' },
    datasets: { dated: () => ({ tables: { x_request: [request(1), request(2)] } }) },
  };
  const open = await openDates({ packs: [pack], clock: { now: () => now }, tables: {} });
  const { store } = open;
  const edit = async (run) => {
    const state = store.snapshot(undefined, { forkTables: true });
    const result = await run(state);
    await store.transact(() => void (store.state = state));
    return result;
  };
  const items = [{ id: 'dated', pack: 'contoso', profile: 'dated', temporary: true }];
  const apply = () =>
    edit((state) => applyStartupDatasets(state, items, { packs: [pack], records: store.recordContext() }));
  const takeBack = () =>
    edit((state) => takeBackDatasets(state, ['dated'], { sameDates: store.recordDates.onlyMoved() }));
  const nextDay = () => open.start((now += 86_400_000));

  await apply();
  await nextDay();
  const moved = open.rows('x_request').map((row) => row.x_duedate);
  assert.deepEqual(moved, ['2026-12-13', '2026-12-13']);
  await store.update('x_request', guid(2), { x_name: 'Mine' }, { admin: true });
  const [report] = await takeBack();
  assert.deepEqual(report.changedRows, [{ table: 'x_request', id: guid(2) }]);
  assert.deepEqual(
    open.rows('x_request').map((row) => row.x_name),
    ['Mine'],
  );

  // A row that comes back counts its days from the values of the pack again.
  await nextDay();
  await apply();
  await nextDay();
  assert.equal(open.rows('x_request').find((row) => row.x_requestid === guid(1)).x_duedate, '2026-12-15');
});

test('a temporary dataset of a file leaves the rows of others as they are, and its own rows go', async (t) => {
  const { root, start } = await packStateFixture(t);
  const file = path.join(root, 'calls.json');
  const write = (suffix) =>
    fs.writeFile(
      file,
      JSON.stringify({
        mappings,
        tables: {
          contact: [contact(1, `File 1${suffix}`), contact(2, `File 2${suffix}`), contact(3, `File 3${suffix}`)],
        },
      }),
    );
  const item = { id: 'people', file, temporary: true };
  const F = { datasets: [...A.datasets, item] };
  const contacts = (app) => shown(app).contacts;
  await write('');
  const first = await start(PACK, F);
  assert.deepEqual(contacts(first), ['Common', 'File 2', 'File 3']);
  await first.close();

  // A refresh replaces the rows of the file, and the new ones are still temporary.
  await write(', new');
  const refreshed = await start(PACK, { ...F, refreshDatasets: ['people'] });
  assert.deepEqual(contacts(refreshed), ['Common', 'File 2, new', 'File 3, new']);
  await refreshed.store.update('contact', contactId(3), { fullname: 'Mine' }, { admin: true });
  await refreshed.close();

  const next = await start(PACK, A);
  assert.deepEqual(contacts(next), ['Common', 'Mine']);
  assert.deepEqual(startup(next).drift[0].changedRows, [{ table: 'contact', id: contactId(3) }]);
  await next.close();
  assert.throws(() => profileDatasets([{ ...item, patchRows: true }]), /is temporary, so it only adds rows/);
});

test('a temporary dataset only adds rows', async () => {
  const item = { id: 'calls', pack: 'contoso', temporary: true };
  for (const extra of [{ patchRows: true }, { groupMetadata: 'slice' }])
    assert.throws(() => profileDatasets([{ ...item, ...extra }]), /is temporary, so it only adds rows/);
  assert.throws(() => profileDatasets([{ ...item, temporary: 'yes' }]), /temporary must be boolean/);
  const store = new DataStore();
  const packs = [
    { id: 'contoso', datasets: { calls: { mappings, patchRows: true, tables: { contact: [contact(1, 'A')] } } } },
  ];
  await assert.rejects(applyStartupDatasets(store.snapshot(), profileDatasets([item]), { packs }), {
    code: 'DATASET_INVALID',
  });
  await store.close();
});
