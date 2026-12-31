// @test-kind contract: what creating an application user leaves in memory and in the state file does not depend on how its transaction backs the state up; both are Paqvilo's own design
// A start creates the site's application user in a transaction that copies only the tables it reaches
// (createApplicationUser with `tracked`). These tests hold that transaction against the one that copies the whole state.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createApplicationUser, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// The store checks at the end of every tracked transaction that nothing changed without being handed out.
before(() => {
  stateTrackingChecks.verify = true;
});
after(() => {
  stateTrackingChecks.verify = false;
});

const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const SETTINGS = {
  organizationId: ORG,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  applications: [
    { appId: '11111111-2222-4333-8444-555555555555', displayName: 'Test App', roles: ['System Administrator'] },
  ],
  users: [{ objectId: 'aaaaaaaa-0000-4000-8000-000000000001', upn: 'admin@example.test', displayName: 'Admin' }],
};
const SITE_APP = {
  appId: '22222222-3333-4444-8555-666666666666',
  displayName: 'Site',
  roles: ['System Administrator'],
};

let seededState;
async function seeded() {
  if (!seededState) {
    const state = emptyState();
    state.mappings.widget = { logicalName: 'widget', entitySet: 'widgets', idColumn: 'widgetid', nameColumn: 'name' };
    state.tables.widget = [{ widgetid: 'one', name: 'One' }];
    const store = new DataStore({ state, clock: fixedClock(), ids: sequentialIds() });
    await ensureSecurityModel(store, SETTINGS);
    seededState = store.snapshot();
  }
  return structuredClone(seededState);
}

// The state with the order of its keys, tables and rows.
const exact = (state) => JSON.stringify(state);

const PERSISTENCE = {
  memory: null,
  'a plain JSON file': {},
  'a journal': { journalThresholdBytes: 0 },
};
async function storeOf(t, kind, name) {
  const options = { state: await seeded(), clock: fixedClock(), ids: sequentialIds() };
  if (!PERSISTENCE[kind]) return { store: new DataStore(options), read: async () => null };
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-app-user-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, `${name}.json`);
  const store = await new DataStore({ ...options, file, persistence: PERSISTENCE[kind] }).init();
  return { store, read: () => fs.readFile(file) };
}
const MODES = [
  ['whole', undefined],
  ['tracked', { tracked: true }],
];

for (const kind of Object.keys(PERSISTENCE))
  test(`a new application user is the same state and the same file bytes with either backup (${kind})`, async (t) => {
    const results = [];
    for (const [name, mode] of MODES) {
      const { store, read } = await storeOf(t, kind, name);
      const before = exact(store.state),
        saved = await read(),
        copies = store.work.stateCopies;
      const id = await createApplicationUser(store, SETTINGS, SITE_APP, mode);
      const user = store.tableRows('systemuser').find((row) => row.systemuserid === id);
      assert.equal(user?.applicationid, SITE_APP.appId);
      assert.notEqual(exact(store.state), before);
      results.push({ id, state: exact(store.state), file: await read(), copies: store.work.stateCopies - copies });
      if (saved) assert.equal(results.at(-1).file.equals(saved), false);
      // What a restart reads is the state in memory.
      if (saved) {
        const file = path.join(store.file);
        const restarted = await new DataStore({ file, persistence: PERSISTENCE[kind] }).init();
        assert.deepEqual(restarted.state.tables.systemuser, store.state.tables.systemuser);
        assert.deepEqual(restarted.state.tables.systemuserroles, store.state.tables.systemuserroles);
      }
    }
    const [whole, tracked] = results;
    assert.equal(tracked.id, whole.id);
    assert.equal(tracked.state, whole.state);
    if (whole.file) assert.equal(tracked.file.equals(whole.file), true);
    // The transaction without options copies the state whole, the tracked one does not.
    assert.deepEqual([whole.copies, tracked.copies], [1, 0]);
  });

for (const kind of Object.keys(PERSISTENCE))
  test(`an application user that fails midway leaves the state and the file as they were with either backup (${kind})`, async (t) => {
    const results = [];
    for (const [name, mode] of MODES) {
      const { store, read } = await storeOf(t, kind, name);
      const before = exact(store.state),
        saved = await read(),
        users = store.tableRows('systemuser').length;
      let failure;
      // The user row is added before the role that does not exist is looked up.
      await assert.rejects(
        createApplicationUser(store, SETTINGS, { ...SITE_APP, roles: ['System Administrator', 'No Such Role'] }, mode),
        (error) => Boolean((failure = error)),
      );
      assert.equal(exact(store.state), before);
      assert.equal(store.tableRows('systemuser').length, users);
      if (saved) assert.equal((await read()).equals(saved), true);

      // A save that fails rolls the finished callback back the same way.
      let saveFailure = null;
      if (saved) {
        const { appendChanges, prepareCheckpoint } = store.storage;
        for (const method of ['appendChanges', 'prepareCheckpoint'])
          store.storage[method] = async () => {
            throw new Error('Injected save failure');
          };
        await assert.rejects(createApplicationUser(store, SETTINGS, SITE_APP, mode), (error) =>
          Boolean((saveFailure = error)),
        );
        Object.assign(store.storage, { appendChanges, prepareCheckpoint });
        assert.equal(saveFailure.persistenceFailure, true);
        assert.equal(exact(store.state), before);
        assert.equal((await read()).equals(saved), true);
      }

      // The user is created after the rollbacks as on an untouched store.
      const id = await createApplicationUser(store, SETTINGS, SITE_APP, mode);
      results.push({
        error: [failure.constructor.name, failure.message, failure.status, failure.code],
        saveError: saveFailure && [saveFailure.constructor.name, saveFailure.message],
        id,
        state: exact(store.state),
        file: await read(),
        rollbacks: store.rollbacks,
      });
    }
    const [whole, tracked] = results;
    assert.deepEqual(tracked.error, whole.error);
    assert.deepEqual(tracked.saveError, whole.saveError);
    assert.deepEqual([tracked.id, tracked.state, tracked.rollbacks], [whole.id, whole.state, whole.rollbacks]);
    if (whole.file) assert.equal(tracked.file.equals(whole.file), true);
  });
