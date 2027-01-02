// @test-kind contract: the rows that a declarative rule writes through its `secondary` list, and the owner that it names for its own row, (mirage/docs/data-packs.md) get the system columns of a direct create or update by the same user; tables, rules and users are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const ADMIN = { admin: true };
const APP = '10000000-0000-4000-8000-0000000000a1';
const LOG = '20000000-0000-4000-8000-0000000000a1';
const START = Date.parse('2026-03-01T10:00:00Z');
const STAMP = '2026-03-01T10:00:00Z';
const LATER = '2026-03-01T11:00:00Z';
const SYSTEM_COLUMNS = [
  'createdby',
  'createdonbehalfby',
  'modifiedby',
  'modifiedonbehalfby',
  'ownerid',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
  'statecode',
  'statuscode',
];
const systemColumns = (row) => Object.fromEntries(SYSTEM_COLUMNS.map((name) => [name, row[name]]));

const table = (name, more) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    x_kind: { dataverseType: 'nvarchar' },
    createdon: { dataverseType: 'datetime' },
    modifiedon: { dataverseType: 'datetime' },
  },
  ...more,
});
const rule = (operation, secondary, more) => ({
  id: `file-${operation}`,
  entity: 'x_file',
  operations: [operation],
  secondary,
  ...more,
});
function stateWith(plugins, { part = {}, rows = {} } = {}) {
  const state = emptyState();
  state.mappings = {
    x_file: table('x_file'),
    x_part: table('x_part', part),
    x_link: { ...table('x_link'), intersect: true },
  };
  state.tables = { x_file: [], x_part: [], x_link: [], ...rows };
  state.plugins = plugins;
  return state;
}
const only = (store, name) => {
  const rows = store.tableRows(name);
  assert.equal(rows.length, 1);
  return rows[0];
};
async function localStore(plugins, options) {
  const clock = fixedClock(START);
  return { clock, store: await new DataStore({ clock, state: stateWith(plugins, options) }).init() };
}
async function organization(t, plugins, options) {
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: 'PAQVILO_RULE_COLUMNS_TEST_SECRET',
    state: stateWith(plugins, options),
  });
  const web = jsonRequests({ api, token });
  const send = async (...request) => {
    const answer = await web(...request);
    assert.ok(answer.status < 300, answer.text);
    return answer;
  };
  return { store, send };
}

test('a store without an organization stamps the dates and the state of a secondary create and update', async () => {
  const part = { recordDefaults: { statecode: 0, statuscode: 1 }, stateStatusDefaults: { 0: 1, 1: 2 } };
  const { store, clock } = await localStore(
    [
      rule('create', [{ entity: 'x_part', operation: 'create', set: { x_name: '$record.x_name' } }]),
      rule('update', [
        { entity: 'x_part', operation: 'update', match: { x_name: '$record.x_name' }, set: { statecode: 1 } },
      ]),
    ],
    { part },
  );
  const file = await store.create('x_file', { x_name: 'one' }, ADMIN);
  const created = only(store, 'x_part');
  assert.deepEqual(
    [created.createdon, created.modifiedon, created.statecode, created.statuscode],
    [STAMP, STAMP, 0, 1],
  );
  clock.advance(3_600_000);
  await store.update('x_file', file.x_fileid, { x_kind: 'changed' }, ADMIN);
  const updated = only(store, 'x_part');
  assert.deepEqual(
    [updated.createdon, updated.modifiedon, updated.statecode, updated.statuscode],
    [STAMP, LATER, 1, 2],
  );
});

test('what a secondary action sets itself wins over the system columns', async () => {
  const given = { createdon: '2020-01-02T03:04:05Z', modifiedon: '2021-01-02T03:04:05Z', statuscode: 7 };
  const { store } = await localStore([
    rule('create', [
      { entity: 'x_part', operation: 'create', set: { x_name: 'both', ...given } },
      { entity: 'x_part', operation: 'create', set: { x_name: 'created', createdon: given.createdon } },
      {
        entity: 'x_part',
        operation: 'update',
        match: { x_name: 'both' },
        set: { modifiedon: '2022-01-02T03:04:05Z' },
      },
    ]),
  ]);
  await store.create('x_file', { x_name: 'one' }, ADMIN);
  const named = (name) => store.tableRows('x_part').find((row) => row.x_name === name);
  assert.partialDeepStrictEqual(named('both'), { ...given, modifiedon: '2022-01-02T03:04:05Z' });
  // As a create that names its createdon: modifiedon follows it.
  assert.equal(named('created').modifiedon, given.createdon);
});

test('rows that are data stay as given, and the link row of a many-to-many relationship gets no system column', async () => {
  const seeded = { x_partid: LOG, x_name: 'seeded' };
  const { store } = await localStore(
    [rule('create', [{ entity: 'x_link', operation: 'create', set: { x_fileid: '$record.x_fileid' } }])],
    { rows: { x_part: [seeded] } },
  );
  await store.create('x_file', { x_name: 'one' }, ADMIN);
  assert.deepEqual(only(store, 'x_part'), seeded);
  assert.deepEqual(Object.keys(only(store, 'x_link')).toSorted(), ['x_fileid', 'x_linkid']);
});

test('the application user of a portal is the creator of a secondary row as of a direct one', async () => {
  const { store } = await localStore([rule('create', [{ entity: 'x_part', operation: 'create', set: {} }])]);
  store.observed = { portalApplicationUser: '# Invented portal' };
  const file = await store.create('x_file', { x_name: 'one' }, ADMIN);
  assert.equal(file.createdby.name, '# Invented portal');
  assert.deepEqual(only(store, 'x_part').createdby, file.createdby);
});

test('in an organization a secondary create has the user, owner, state and row version of a direct create', async (t) => {
  const { store, send } = await organization(t, [
    rule('create', [
      { foreach: { literal: ['a', 'b'] }, entity: 'x_part', operation: 'create', set: { x_name: '$item' } },
    ]),
  ]);
  await send('POST', 'x_parts', { x_name: 'direct' });
  await send('POST', 'x_files', { x_name: 'one' });
  const [direct, ...made] = store.tableRows('x_part');
  assert.equal(made.length, 2);
  assert.ok(direct.createdby.id && direct.ownerid.id && direct.owningbusinessunit.id);
  for (const row of made) {
    assert.deepEqual(systemColumns(row), systemColumns(direct));
    assert.match(row.createdon, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(row.modifiedon, row.createdon);
  }
  const versions = [direct, only(store, 'x_file'), ...made].map((row) => row.versionnumber);
  assert.ok(versions.every(Number.isSafeInteger), JSON.stringify(versions));
  assert.equal(new Set(versions).size, versions.length);
});

test('in an organization a secondary update stamps the modifier and a new row version, and keeps creator and owner', async (t) => {
  // An owner that the organization does not know, as imported data can hold.
  const owner = { id: LOG, logical_name: 'systemuser', name: 'Invented owner' };
  const seeded = { x_partid: LOG, x_name: 'seeded', createdon: STAMP, modifiedon: STAMP, ownerid: owner };
  const secondary = [
    { entity: 'x_part', operation: 'update', match: { x_name: 'seeded' }, set: { x_kind: 'touched' } },
  ];
  const { store, send } = await organization(t, [rule('update', secondary), rule('delete', secondary)], {
    rows: { x_part: [seeded] },
  });
  await send('POST', 'x_files', { x_name: 'one' });
  const file = { ...only(store, 'x_file') };
  assert.deepEqual(only(store, 'x_part').modifiedby, undefined);
  await send('PATCH', `x_files(${file.x_fileid})`, { x_kind: 'x' });
  const updated = { ...only(store, 'x_part') };
  assert.deepEqual(updated.modifiedby, file.modifiedby);
  assert.ok(updated.modifiedon > STAMP);
  assert.ok(updated.versionnumber > file.versionnumber);
  assert.deepEqual([updated.createdon, updated.createdby, updated.ownerid], [STAMP, undefined, owner]);
  // The rule of a delete writes as the user who deletes.
  await send('DELETE', `x_files(${file.x_fileid})`);
  const after = only(store, 'x_part');
  assert.deepEqual(after.modifiedby, file.modifiedby);
  assert.ok(after.versionnumber > updated.versionnumber);
});

test('an owner that the secondary action names brings its own owner columns', async (t) => {
  const unknown = { id: LOG, logical_name: 'systemuser', name: 'Invented owner' };
  const { store, send } = await organization(t, [
    rule(
      'create',
      [
        { entity: 'x_part', operation: 'create', set: { x_name: 'team', ownerid: '$record.x_team' } },
        { entity: 'x_part', operation: 'create', set: { x_name: 'unknown', ownerid: { literal: unknown } } },
      ],
      { set: { x_team: { literal: null } } },
    ),
  ]);
  const team = store.tableRows('team')[0];
  store.state.plugins[0].set.x_team = {
    literal: { id: team.teamid, logical_name: 'team', name: team.name },
  };
  await send('POST', 'x_files', { x_name: 'one' });
  const [owned, kept] = store.tableRows('x_part');
  assert.deepEqual([owned.ownerid.id, owned.owningteam.id, owned.owninguser], [team.teamid, team.teamid, null]);
  assert.ok(owned.owningbusinessunit.id);
  assert.deepEqual(kept.ownerid, unknown);
  assert.deepEqual([kept.owninguser, kept.owningteam], [undefined, undefined]);
  assert.ok(kept.createdby.id);
});

test('a rule on a row that the platform changes with another one writes as the user of that request', async (t) => {
  const lookup = {
    part: {
      fields: {
        x_name: { dataverseType: 'nvarchar' },
        x_parentid: { dataverseType: 'lookup', targets: ['x_file'] },
      },
      relationships: { x_parent: { from: 'x_parentid', to: 'x_fileid', entity: 'x_file', many: false } },
    },
  };
  const { store, send } = await organization(
    t,
    [rule('update', [{ entity: 'x_part', operation: 'create', set: { x_name: 'noted' } }], { entity: 'x_part' })],
    lookup,
  );
  await send('POST', 'x_files', { x_name: 'parent' });
  const file = { ...only(store, 'x_file') };
  await send('POST', 'x_parts', { x_name: 'child', 'x_parent@odata.bind': `/x_files(${file.x_fileid})` });
  // The delete removes the link of the child (RemoveLink), which is an update of it.
  await send('DELETE', `x_files(${file.x_fileid})`);
  const [child, noted] = store.tableRows('x_part');
  assert.equal(child.x_parentid, null);
  assert.equal(noted.x_name, 'noted');
  assert.deepEqual(systemColumns(noted), systemColumns(child));
});

const OWNER_COLUMNS = ['ownerid', 'owninguser', 'owningteam', 'owningbusinessunit'];
const ownerIds = (row) => OWNER_COLUMNS.map((name) => row[name]?.id ?? null);
const teamOwner = (store) => {
  const [team] = store.tableRows('team');
  return { team, literal: { id: team.teamid, logical_name: 'team' } };
};

for (const [part, rule_] of [
  ['set', (owner) => ({ set: { ownerid: owner } })],
  ['set through values', (owner) => ({ values: { owner }, set: { ownerid: '$values.owner' } })],
])
  test(`an owner that a rule names for its own row brings its own owner columns (${part})`, async (t) => {
    const { store, send } = await organization(t, []);
    const { team, literal } = teamOwner(store);
    const expected = [team.teamid, null, team.teamid, team.businessunitid.id ?? team.businessunitid];
    store.state.plugins = [rule('create', [], rule_({ literal }))];
    await send('POST', 'x_files', { x_name: 'one' });
    const created = { ...only(store, 'x_file') };
    assert.deepEqual(ownerIds(created), expected);
    // The user of the write is the creator, and the next update brings the owner back to that user.
    const user = { id: created.createdby.id, logical_name: 'systemuser' };
    store.state.plugins = [rule('update', [], rule_({ literal: user }))];
    await send('PATCH', `x_files(${created.x_fileid})`, { x_kind: 'x' });
    const updated = only(store, 'x_file');
    assert.deepEqual(ownerIds(updated).slice(0, 3), [user.id, user.id, null]);
    assert.ok(updated.owningbusinessunit.id);
  });

test('an owner that the defaults of a rule name for a row without one brings its own owner columns', async (t) => {
  const { store, send } = await organization(t, [], { rows: { x_file: [{ x_fileid: LOG, x_name: 'seeded' }] } });
  const { team, literal } = teamOwner(store);
  store.state.plugins = [rule('update', [], { defaults: { ownerid: { literal } } })];
  await send('PATCH', `x_files(${LOG})`, { x_kind: 'x' });
  assert.deepEqual(ownerIds(only(store, 'x_file')).slice(0, 3), [team.teamid, null, team.teamid]);
});

test('an owner that the organization does not know stays as the rule wrote it, without the columns of another owner', async (t) => {
  const unknown = { id: LOG, logical_name: 'systemuser', name: 'Invented owner' };
  const names = { set: { ownerid: { literal: unknown } } };
  const { store, send } = await organization(t, [rule('create', [], names)]);
  await send('POST', 'x_parts', { x_name: 'owned' });
  assert.ok(only(store, 'x_part').owninguser.id);
  await send('POST', 'x_files', { x_name: 'one' });
  const file = { ...only(store, 'x_file') };
  assert.deepEqual(file.ownerid, unknown);
  assert.deepEqual(ownerIds(file), [LOG, null, null, null]);
  // The same for a row of its secondary list.
  store.state.plugins = [
    rule('create', [{ entity: 'x_part', operation: 'update', match: { x_name: 'owned' }, ...names }]),
  ];
  await send('POST', 'x_files', { x_name: 'two' });
  assert.deepEqual(only(store, 'x_part').ownerid, unknown);
  assert.deepEqual(ownerIds(only(store, 'x_part')), [LOG, null, null, null]);
});

test('owner columns that a rule writes itself, or that name the same unknown owner already, are kept', async (t) => {
  const unknown = { id: LOG, logical_name: 'systemuser', name: 'Invented owner' };
  const unit = { id: APP, logical_name: 'businessunit', name: 'Invented unit' };
  const seeded = { x_fileid: LOG, x_name: 'seeded', ownerid: unknown, owninguser: unknown, owningbusinessunit: unit };
  const { store } = await organization(
    t,
    [rule('update', [], { set: { ownerid: '$record.ownerid', x_name: 'kept' } })],
    { rows: { x_file: [seeded] } },
  );
  await store.update('x_file', LOG, { x_kind: 'x' }, ADMIN);
  const { ownerid, owninguser, owningbusinessunit, x_name } = only(store, 'x_file');
  assert.deepEqual([ownerid, owninguser, owningbusinessunit, x_name], [unknown, unknown, unit, 'kept']);
  const { team, literal } = teamOwner(store);
  store.state.plugins = [rule('update', [], { set: { ownerid: { literal }, owningbusinessunit: { literal: unit } } })];
  await store.update('x_file', LOG, { x_kind: 'y' }, ADMIN);
  assert.deepEqual(ownerIds(only(store, 'x_file')), [team.teamid, null, team.teamid, unit.id]);
});
