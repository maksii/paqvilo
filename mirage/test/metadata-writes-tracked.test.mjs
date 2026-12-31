// @test-kind contract: a metadata or administration write that fails after its last step leaves the complete state as it was, and a write that succeeds copies only what it reaches; the backup of a transaction is Paqvilo's own design
// The metadata writes of the Web API, the metadata messages and the creation of an application in the administration run
// in transactions that back up only the tables and mappings they reach (DataStore#transact `tracked`). Each write here
// is made to fail when its callback has finished, at the moment the transaction would commit, and the complete state is
// held against the state before; the same write then succeeds without a copy of the whole state.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { seededOrganization } from './support/seeded-organization.mjs';
import { label, stringColumn, tableBody } from './support/web-api.mjs';

// The store checks at the end of every tracked transaction that nothing changed without being handed out, and that
// its backup is the state a whole copy would have kept.
before(() => {
  stateTrackingChecks.verify = true;
});
after(() => {
  stateTrackingChecks.verify = false;
});

const APP = '11111111-2222-4333-8444-555555555555';
const SECRET_VARIABLE = 'PAQVILO_TEST_TRACKED_WRITES_SECRET';
const metadata = (type, body) => ({ '@odata.type': `#Microsoft.Dynamics.CRM.${type}`, ...body });
// The state with the order of its sections, tables, mappings and rows.
const exact = (state) => JSON.stringify(state);

async function organization(t) {
  const { simulator, send } = await seededOrganization(t, APP, SECRET_VARIABLE);
  const store = simulator.store;
  // Fails the transaction that is the `nth` to reach its commit from now on, after everything it wrote.
  const commits = { failAt: 0, seen: 0, states: [] };
  const commitHook = store.beforeTransactionCommit;
  store.beforeTransactionCommit = (...args) => {
    commitHook?.(...args);
    if (!commits.failAt) return;
    commits.seen++;
    commits.states.push(exact(store.state));
    if (commits.seen === commits.failAt) throw new Error('Injected failure at the end of the write');
  };
  /**
   * Runs `write` so that its `nth` transaction fails at its end: the state is then the one the transaction began on,
   * which the write had changed by then. Runs `retry` (the same write) afterwards and answers that response.
   */
  const failingThenDone = async (name, write, { nth = 1, retry = write } = {}) => {
    await simulator.settle?.();
    const began = exact(store.state);
    Object.assign(commits, { failAt: nth, seen: 0, states: [] });
    const failed = await write();
    const reached = [...commits.states];
    commits.failAt = 0;
    await simulator.settle?.();
    assert.equal(failed.status, 500, `${name}: ${await failed.text()}`);
    assert.equal(reached.length, nth, `${name}: the transaction that fails is reached`);
    // The earlier transactions of the write committed; the failing one began on what the last of them left.
    const kept = nth === 1 ? began : reached.at(-2);
    assert.notEqual(reached.at(-1), kept, `${name}: the write had changed the state when it failed`);
    assert.equal(exact(store.state), kept, `${name}: the failed write left the state as it was`);
    const copies = store.work.stateCopies;
    const done = await retry();
    const text = await done.text();
    assert.ok(done.status < 300, `${name}: ${done.status} ${text}`);
    await simulator.settle?.();
    assert.notEqual(exact(store.state), kept, `${name}: the write changes the state`);
    return { status: done.status, copies: store.work.stateCopies - copies, body: text ? JSON.parse(text) : null };
  };
  /** The number of transactions that `write`, which must succeed, commits. */
  const commitsOf = async (name, write) => {
    await simulator.settle?.();
    Object.assign(commits, { failAt: Infinity, seen: 0, states: [] });
    const done = await write();
    const seen = commits.seen;
    commits.failAt = 0;
    assert.ok(done.status < 300, `${name}: ${done.status} ${await done.text()}`);
    return seen;
  };
  return { simulator, store, send, failingThenDone, commitsOf };
}

const BOX = "EntityDefinitions(LogicalName='xx_box')";
const oneToMany = metadata('OneToManyRelationshipMetadata', {
  SchemaName: 'xx_shelf_box',
  ReferencedEntity: 'xx_shelf',
  ReferencingEntity: 'xx_box',
  Lookup: metadata('LookupAttributeMetadata', {
    SchemaName: 'xx_shelfid',
    DisplayName: label('Shelf'),
    RequiredLevel: { Value: 'None' },
  }),
});
const choice = metadata('OptionSetMetadata', {
  Name: 'xx_tones',
  DisplayName: label('Tones'),
  IsGlobal: true,
  OptionSetType: 'Picklist',
  Options: [{ Value: 100000000, Label: label('Low') }],
});

test('a metadata write that fails at its end leaves the complete state as it was, and copies no whole state when it succeeds', async (t) => {
  const { store, send, failingThenDone } = await organization(t);
  // A language pack to provision: the state says which packs are installed.
  await store.transact(() => {
    store.state.dataverse.languages = { installed: [1036], provisioned: [], deprovisioned: [] };
  });
  const writes = [
    ['create a table', () => send('POST', 'EntityDefinitions', tableBody('xx_box'))],
    ['create a second table', () => send('POST', 'EntityDefinitions', tableBody('xx_shelf'))],
    ['create a column', () => send('POST', `${BOX}/Attributes`, stringColumn('xx_colour'))],
    ['create a second column', () => send('POST', `${BOX}/Attributes`, stringColumn('xx_size'))],
    [
      'create a key',
      () =>
        send('POST', `${BOX}/Keys`, {
          SchemaName: 'xx_ColourKey',
          DisplayName: label('Colour key'),
          KeyAttributes: ['xx_colour'],
        }),
    ],
    [
      'deactivate a key',
      () => send('POST', 'DeactivateEntityKey', { EntityLogicalName: 'xx_box', EntityKeyLogicalName: 'xx_colourkey' }),
    ],
    ['create a relationship', () => send('POST', 'RelationshipDefinitions', oneToMany)],
    ['create a global choice', () => send('POST', 'GlobalOptionSetDefinitions', choice)],
    ['provision a language', () => send('POST', 'ProvisionLanguage', { Language: 1036 })],
    ['publish', () => send('POST', 'PublishAllXml', {})],
    ['delete a relationship', () => send('DELETE', "RelationshipDefinitions(SchemaName='xx_shelf_box')")],
    ['delete a column', () => send('DELETE', `${BOX}/Attributes(LogicalName='xx_size')`)],
    ['delete a table', () => send('DELETE', "EntityDefinitions(LogicalName='xx_shelf')")],
  ];
  // An app that a request created is unpublished: the publish has something to change.
  const app = await send('POST', 'appmodules', { name: 'Invented app', uniquename: 'xx_inventedapp' });
  assert.equal(app.status, 204, await app.text());
  const copies = {};
  for (const [name, write] of writes) copies[name] = (await failingThenDone(name, write)).copies;
  // No write copied the state whole for its rollback.
  assert.deepEqual(copies, Object.fromEntries(writes.map(([name]) => [name, 0])));
  // What the writes left is what a reader sees: the table that stayed, without the column and the table that went.
  assert.equal(Object.hasOwn(store.state.mappings, 'xx_box'), true);
  assert.equal(Object.hasOwn(store.state.mappings, 'xx_shelf'), false);
  assert.deepEqual(
    ['xx_colour', 'xx_size'].map((name) => Object.hasOwn(store.state.mappings.xx_box.fields ?? {}, name)),
    [true, false],
  );
  assert.equal((await send('GET', "EntityDefinitions(LogicalName='xx_shelf')")).status, 404);
});

test('a column write backs up the mappings it reaches, not every mapping of the organization', async (t) => {
  const { store, send } = await organization(t);
  const created = await send('POST', 'EntityDefinitions', tableBody('xx_box'));
  assert.equal(created.status, 204, await created.text());
  const mappings = Object.keys(store.state.mappings).length,
    { stateCopies = 0, backupMembers = 0 } = store.work;
  const column = await send('POST', `${BOX}/Attributes`, stringColumn('xx_colour'));
  assert.equal(column.status, 204, await column.text());
  assert.equal(store.work.stateCopies ?? 0, stateCopies);
  const members = store.work.backupMembers - backupMembers;
  assert.ok(members > 0 && members < mappings / 4, `${members} members backed up of ${mappings} mappings`);
});

test('an application or a managed identity created in the administration is one transaction: a failure at its end leaves neither its user nor its registration', async (t) => {
  const { simulator, store, failingThenDone, commitsOf } = await organization(t);
  const admin = simulator.adminOrigin ?? simulator.url;
  const { csrf } = await (await fetch(`${admin}/_sim/api/status`)).json();
  const create = (route, body) => () =>
    fetch(`${admin}/_sim/api/dataverse/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf, origin: admin },
      body: JSON.stringify(body),
    });
  const application = (appId) => create('applications', { appId, displayName: 'Invented second' });
  const identity = (clientId) => create('managed-identities', { clientId, displayName: 'Invented identity' });
  const counts = () => [
    store.tableRows('systemuser').length,
    store.state.dataverse.applications.length,
    (store.state.dataverse.managedIdentities ?? []).length,
  ];
  const before = counts();
  // The failed create leaves the complete state as it was (failingThenDone): no application user, no registration. The
  // same application is then created.
  const first = await failingThenDone('the application', application('22222222-3333-4444-8555-666666666661'));
  assert.deepEqual([first.status, first.copies], [201, 0]);
  assert.deepEqual(counts(), [before[0] + 1, before[1] + 1, before[2]]);
  // The user and the registration commit together: there is no commit after which only one of them exists.
  assert.equal(await commitsOf('a second application', application('22222222-3333-4444-8555-666666666662')), 1);
  assert.deepEqual(counts(), [before[0] + 2, before[1] + 2, before[2]]);
  // A managed identity is an application user and an identity in the same way.
  const second = await failingThenDone('the managed identity', identity('22222222-3333-4444-8555-666666666663'));
  assert.equal(second.status, 201);
  assert.deepEqual(counts(), [before[0] + 3, before[1] + 2, before[2] + 1]);
  assert.equal(await commitsOf('a second managed identity', identity('22222222-3333-4444-8555-666666666664')), 1);
  assert.deepEqual(counts(), [before[0] + 4, before[1] + 2, before[2] + 2]);
});
