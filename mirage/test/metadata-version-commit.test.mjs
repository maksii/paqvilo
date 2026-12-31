// @test-kind contract: Paqvilo's synthetic global metadata version is the digest of the table mappings as they are; after the commit of a transaction it is the one of the mappings that the transaction left, also when its code changed a mapping where it is after the version was read in it, and a transaction that changed no mapping has nothing digested again
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { NAMES, column, current, edits, inPlace, kinds, mapping, storeOf } from './support/metadata-version-stores.mjs';

const withoutColumn = (store, table, name) => {
  delete store.state.mappings[table].fields[name];
};

/** A write of a local service, which commits beside the transaction that waits. */
const serviceWrite = (store, name) =>
  store.serviceTransact(() => {
    (store.state.simulator ??= {}).azureQueues = { [name]: [] };
  });

for (const [kind, options] of Object.entries(kinds)) {
  test(`after a ${kind} transaction the version is the one of the mappings when a change that was read in it is taken back by hand`, async () => {
    for (const [how, edit] of Object.entries(edits)) {
      const what = `a write that ${how}`;
      const { store, first } = storeOf();
      await store.transact(() => {
        edit(store, 'gamma', 'added');
        globalMetadataVersion(store);
        // The column is removed again, which logs and says nothing.
        withoutColumn(store, 'gamma', 'added');
      }, options);
      assert.equal(current(store, `${what}, after the commit`), first, `${what}: the mappings are as they began`);
    }
  });

  test(`after a ${kind} transaction the version is the one of the mappings when a mapping is changed where it is after the version was read`, async () => {
    const before = {
      ...edits,
      // The transaction only takes the mapping, as a read of one of its columns does.
      'only reads the mapping': (store, table) => assert.equal(store.state.mappings[table].entitySet, `${table}s`),
    };
    for (const [how, edit] of Object.entries(before)) {
      const what = `a write that ${how}`;
      const { store, first } = storeOf();
      await store.transact(() => {
        edit(store, 'gamma', 'added');
        globalMetadataVersion(store);
        column(store, 'gamma', 'later');
      }, options);
      assert.notEqual(current(store, `${what}, after the commit`), first, what);
      assert.ok(store.state.mappings.gamma.fields.later, `${what}: the later column is committed`);
    }
  });

  test(`after a ${kind} transaction that waited while a service committed the version is the one of the mappings it left`, async () => {
    for (const [how, edit] of Object.entries(edits))
      for (const [then, later] of Object.entries({
        'taken back by hand': (store) => withoutColumn(store, 'gamma', 'added'),
        'followed by another change': (store) => column(store, 'gamma', 'later'),
      })) {
        const what = `a write that ${how}, ${then}`;
        const { store, first } = storeOf();
        const waiting = Promise.withResolvers(),
          committed = Promise.withResolvers();
        const run = store.transact(async () => {
          edit(store, 'gamma', 'added');
          globalMetadataVersion(store);
          waiting.resolve();
          await committed.promise;
          later(store);
        }, options);
        await waiting.promise;
        await serviceWrite(store, 'beside');
        committed.resolve();
        await run;
        assert.deepEqual(store.state.simulator.azureQueues, { beside: [] }, `${what}: the service's write is kept`);
        const version = current(store, `${what}, after the commit`);
        if (then === 'taken back by hand') assert.equal(version, first, what);
        else assert.notEqual(version, first, what);
      }
  });

  test(`a ${kind} transaction that read the version and changed no mapping has nothing digested again`, async () => {
    const { store, first } = storeOf();
    const digests = store.work.mappingDigests;
    await store.transact(() => {
      // The mappings are read through the state, which a private transaction answers with its own copies.
      for (const name of NAMES) assert.equal(store.state.mappings[name].entitySet, `${name}s`);
      assert.equal(globalMetadataVersion(store), first, 'in the transaction');
      store.insertRow('beta', store.state.tables.beta, { betaid: 'added' });
      assert.equal(globalMetadataVersion(store), first, 'after the row');
    }, options);
    assert.equal(current(store, 'after the commit'), first);
    assert.equal(store.state.tables.beta.length, 1, 'the row is committed');
    assert.equal(store.work.mappingDigests, digests, 'the version is kept without another digest');
  });
}

test('a transaction that writes the state where it is and neither logs nor says a mapping change has nothing digested', async () => {
  for (const kind of inPlace) {
    const { store, first } = storeOf();
    const digests = store.work.mappingDigests;
    await store.transact(() => {
      column(store, 'gamma', 'added');
      globalMetadataVersion(store);
      withoutColumn(store, 'gamma', 'added');
    }, kinds[kind]);
    assert.equal(current(store, `${kind}: after the commit`), first, kind);
    assert.equal(store.work.mappingDigests, digests, `${kind}: the mappings are as they began and nothing said so`);
  }
});

test('after a stage of the start of an unpublished store the version is the one of the mappings that the stage left', async () => {
  const store = new DataStore({
    unpublished: true,
    state: { mappings: { alpha: mapping('alpha') }, tables: { alpha: [] }, dataverse: { metadataLog: [] } },
  });
  const first = current(store, 'before any stage');
  // A stage writes the state where it is: a seeder adds a column and neither logs nor says so.
  await store.initialize(() => column(store, 'alpha', 'seeded'));
  const seeded = current(store, 'after a stage that changed a mapping');
  assert.notEqual(seeded, first);
  await store.initialize(() => {
    column(store, 'alpha', 'second');
    globalMetadataVersion(store);
    column(store, 'alpha', 'third');
  });
  assert.notEqual(current(store, 'after a stage that read the version between two changes'), seeded);
  store.completeInitialization();
  current(store, 'once the store is published');
});
