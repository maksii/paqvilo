// @test-kind contract: Paqvilo's store ends an unmodified read (isUnmodifiedRead) when a write joins its read operation: the write is committed, saved and rolled back with the read, and the metadata memos that trust an unmodified read read the state again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createMappedTables, createSolutionMetadataOverlay } from '../lib/dataverse-solution-metadata.mjs';

const FORM = 'ce2c038d-6679-4a77-8e49-9f9de6e539bf';
const text = { dataverseType: 'nvarchar' };
function inventedState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: text },
  };
  state.tables.x_item = [];
  // A form of the state that the effective Solution metadata reads (the source baseline names it).
  state.tables.systemform = [{ formid: FORM, name: 'Original', formxml: '<form />', versionnumber: 1 }];
  state.dataverse = { ...state.dataverse, sourceSolutionComponents: { baseline: { [`systemform/${FORM}`]: {} } } };
  return state;
}
const BASE = {
  forms: [{ id: FORM, entity: 'x_item', name: 'Original', xml: '<form />' }],
  views: [],
  entities: {},
  modelDrivenApps: [],
};
function temporaryFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paq-read-writes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(dir, 'state.json');
}
const row = (name) => ({ x_itemid: `20000000-0000-4000-8000-0000000000${name}`, x_name: name });

// Each way a write joins the read operation it runs in: what an extension, a service or a test does with the store it
// was given. (A transaction that does not join waits for the read to end.)
const JOINED_WRITES = {
  'a nested transaction adds a row': (store) =>
    store.transact(
      () => {
        store.state.tables.x_item.push(row('01'));
      },
      { nested: true },
    ),
  'a nested tracked transaction adds a row': (store) =>
    store.transact(
      () => {
        store.state.tables.x_item.push(row('02'));
      },
      { nested: true, tracked: true },
    ),
  'a nested journaled transaction adds a row': (store) =>
    store.transact(
      () => {
        store.state.tables.x_item.push(row('03'));
      },
      { nested: true, incremental: true },
    ),
  'a service transaction adds a row': (store) =>
    store.serviceTransact(
      () => {
        store.state.tables.x_item.push(row('04'));
      },
      { nested: true },
    ),
  'a transaction that is told to join adds a row': (store) =>
    store.joinTransaction(() =>
      store.transact(() => {
        store.state.tables.x_item.push(row('05'));
      }),
    ),
  'a nested transaction adds a column to a mapping': (store) =>
    store.transact(
      () => {
        store.state.mappings.x_item.fields.x_added = text;
      },
      { nested: true },
    ),
};
const written = (state) => [state.tables.x_item.length, Object.keys(state.mappings.x_item.fields)];

for (const [how, write] of Object.entries(JOINED_WRITES)) {
  test(`a write inside a read operation ends the unmodified read and is committed and saved: ${how}`, async (t) => {
    const file = temporaryFile(t);
    const store = await new DataStore({ state: inventedState(), file }).init();
    const before = written(store.state),
      revision = store.revision;
    assert.equal(store.isUnmodifiedRead(), false, 'outside a read operation');
    await store.readOperation(async () => {
      assert.equal(store.isUnmodifiedRead(), true, 'a read that wrote nothing yet');
      await write(store);
      assert.equal(store.isUnmodifiedRead(), false, 'after the write');
    });
    assert.notDeepEqual(written(store.state), before);
    assert.notEqual(store.revision, revision, 'the commit advanced the revision');
    const reopened = await new DataStore({ file }).init();
    assert.deepEqual(written(reopened.state), written(store.state), 'the state file holds the write');
  });

  test(`a read operation that fails after a write rolls the write back: ${how}`, async () => {
    const store = await new DataStore({ state: inventedState() }).init();
    const before = written(store.state),
      revision = store.revision;
    await assert.rejects(
      store.readOperation(async () => {
        await write(store);
        throw new Error('the read failed');
      }),
      /the read failed/,
    );
    assert.deepEqual(written(store.state), before);
    assert.equal(store.revision, revision);
  });
}

test('a transaction that does not join a read operation runs after it, and the read stays unmodified', async (t) => {
  const file = temporaryFile(t);
  const store = await new DataStore({ state: inventedState(), file }).init();
  let later;
  const order = [];
  await store.readOperation(async () => {
    // Not awaited here: it waits for the read operation it was started in.
    later = store.transact(() => {
      order.push('write');
      store.state.tables.x_item.push(row('06'));
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.isUnmodifiedRead(), true);
    assert.equal(store.state.tables.x_item.length, 0);
    order.push('read ends');
  });
  await later;
  assert.deepEqual(order, ['read ends', 'write']);
  assert.equal(store.state.tables.x_item.length, 1);
  const reopened = await new DataStore({ file }).init();
  assert.equal(reopened.state.tables.x_item.length, 1, 'the state file holds the write');
});

test('a read that joins a read operation leaves it unmodified, and nothing is committed', async (t) => {
  const file = temporaryFile(t);
  const store = await new DataStore({ state: inventedState(), file }).init();
  const revision = store.revision,
    saved = fs.readFileSync(file, 'utf8');
  await store.readOperation(async () => {
    // The reads the engine nests: a read operation of a nested caller, and a service read.
    await store.transact(() => store.state.tables.x_item.length, {
      nested: true,
      skipSaveIfUnchanged: true,
      cloneResult: false,
      lazyReadSnapshot: true,
    });
    await store.serviceRead(() => store.state.tables.x_item.length, { nested: true });
    store.tableRows('x_item', { readOnly: true });
    assert.equal(store.isUnmodifiedRead(), true);
  });
  assert.equal(store.revision, revision);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

// The options the hosts give the metadata memos, stated here as their sources state them (the same names, so the
// texts can be compared): the tests below run the memos with them, and the last test of this file fails when a host
// states other options. No entry point of a runtime gives these options or the memos out.
const HOST_OPTIONS = {
  // The memo of the mapped tables: it trusts the data revision outside a transaction and inside an unmodified read, and
  // compares the mappings anywhere else.
  mappedTables: {
    sources: ['../server.mjs'],
    before: 'createMappedTables({',
    options: (store, solutionMetadataOverlay) => ({
      revision: () => (store.inTransaction() && !store.isUnmodifiedRead() ? null : store.dataRevision()),
      readEpoch: () => solutionMetadataOverlay.readEpochToken(),
      tracker: () => store.stateTracker,
    }),
  },
  // The read epochs around a catalogue read and around a request: the overlay keeps its first projection while the
  // epoch says it is valid. A request epoch ends with every commit as well, and the two hosts count the commits with
  // different keys (`differs`): the test of the site tables below shows that both keys guard the same answers.
  catalogueRead: {
    sources: ['../server.mjs', '../lib/standalone-runtime.mjs'],
    before: 'withReadEpoch(fn, {',
    options: (store) => ({ valid: () => store.isUnmodifiedRead() }),
  },
  portalRequest: {
    sources: ['../server.mjs'],
    before: 'withReadEpoch(() => runWithRequest(requestContext, handleTraced), {',
    differs:
      'the data revision counts the commits and the site tables, so a portal request resolves once more when its portal is replaced, with the same answer',
    options: (store) => ({
      valid: () => !store.inTransaction() || store.isUnmodifiedRead(),
      revision: () => store.dataRevision(),
    }),
  },
  webApiRequest: {
    sources: ['../lib/dataverse-api.mjs'],
    before: 'd.api.readMetadata(fn, {',
    differs:
      'the revision counts the commits alone, which is all that changes what the overlay reads: the source metadata and the state, and no site table',
    options: (store, d = { store }) => ({
      valid: () => !d.store.inTransaction() || d.store.isUnmodifiedRead(),
      revision: () => d.store.revision,
    }),
  },
};
const mappedTablesOf = (store) =>
  createMappedTables(
    HOST_OPTIONS.mappedTables.options(store, createSolutionMetadataOverlay({ tracker: () => store.stateTracker })),
  );

test('the mapped tables of a runtime follow a column that a write adds inside a read operation', async () => {
  const store = await new DataStore({ state: inventedState() }).init();
  const mapped = mappedTablesOf(store),
    metadata = { entities: {} };
  const columns = () => Object.keys(mapped(metadata, store.state).entities.x_item.fields);
  assert.deepEqual(columns(), ['x_name']);
  await store.readOperation(async () => {
    assert.deepEqual(columns(), ['x_name']);
    await JOINED_WRITES['a nested transaction adds a column to a mapping'](store);
    assert.deepEqual(columns(), ['x_name', 'x_added'], 'in the same read, after the write');
  });
  assert.deepEqual(columns(), ['x_name', 'x_added'], 'after the read operation');
});

// The read epochs the hosts open around a catalogue read or a request (server.mjs and standalone-runtime.mjs
// readMetadata; the request epochs of server.mjs and dataverse-api.mjs).
const EPOCHS = {
  'a catalogue read (readMetadata)': HOST_OPTIONS.catalogueRead.options,
  'a request': HOST_OPTIONS.portalRequest.options,
  'a Web API request': HOST_OPTIONS.webApiRequest.options,
};
for (const [kind, options] of Object.entries(EPOCHS))
  test(`the Solution metadata of ${kind} follows a form that a write renames inside its read operation`, async () => {
    const store = await new DataStore({ state: inventedState() }).init();
    const overlay = createSolutionMetadataOverlay({ tracker: () => store.stateTracker });
    const name = () => overlay(BASE, store.state).forms[0].name;
    assert.equal(name(), 'Original');
    await store.readOperation(() =>
      overlay.withReadEpoch(async () => {
        assert.equal(name(), 'Original');
        await store.transact(
          () => {
            store.state.tables.systemform[0].name = 'Renamed';
          },
          { nested: true },
        );
        assert.equal(name(), 'Renamed', 'in the same epoch, after the write');
      }, options(store)),
    );
    assert.equal(name(), 'Renamed', 'after the read operation');
  });

test('the request epochs of the two hosts differ in the site tables alone, which the Solution metadata does not read', async () => {
  const store = await new DataStore({ state: inventedState() }).init();
  // The site tables as a host derives them from its portal: a replaced portal gives other ones.
  let site = { tables: {} };
  store.setSiteTables(() => site);
  const overlay = createSolutionMetadataOverlay({ tracker: () => store.stateTracker });
  const read = () => ({ value: overlay(BASE, store.state), projection: overlay.readEpochToken() });
  for (const [kind, resolvesAgain] of [
    ['a request', true],
    ['a Web API request', false],
  ])
    await overlay.withReadEpoch(async () => {
      const first = read();
      assert.equal(read().projection, first.projection, 'an epoch in which nothing changed keeps its projection');
      const commits = store.revision,
        data = store.dataRevision();
      site = { tables: {} };
      assert.equal(store.revision, commits, 'other site tables are no commit');
      assert.notEqual(store.dataRevision(), data, 'and are another data revision');
      const second = read();
      assert.equal(second.projection !== first.projection, resolvesAgain, `${kind} resolves again`);
      // Whichever key the epoch has, the answer is the one of an overlay that reads the same sources and state anew.
      assert.deepEqual(second.value, first.value);
      assert.deepEqual(second.value, createSolutionMetadataOverlay()(BASE, store.state));
      // A commit ends the projection under both keys.
      await store.transact(() => {
        store.state.tables.systemform[0].name = `Renamed in ${kind}`;
      });
      const third = read();
      assert.notEqual(third.projection, second.projection);
      assert.equal(third.value.forms[0].name, `Renamed in ${kind}`);
    }, EPOCHS[kind](store));
});

// @test-kind tooling: the options this file runs the metadata memos with are the ones the sources of the hosts state; a host that states others fails here, so the tests above never run with options no host has
test('the hosts state the memo options that the tests of this file run with', () => {
  const compact = (text) => text.replace(/\s+/g, '');
  const store = {};
  for (const [name, { sources, before, options, differs }] of Object.entries(HOST_OPTIONS)) {
    // The options as a source file writes them, one after another behind the call that takes them.
    const stated = Object.entries(options(store, {}))
      .map(([option, value]) => `${option}:${value}`)
      .join(',');
    for (const source of sources) {
      const text = compact(fs.readFileSync(new URL(source, import.meta.url), 'utf8'));
      assert.ok(
        text.includes(compact(before + stated)),
        `${source} does not state the options of ${name} as this file does: ${before} ${stated}${differs ? ` (${differs})` : ''}`,
      );
    }
  }
});
