// @test-kind contract: failed writes preserve the committed state, durable file and event boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readStateFile } from '../lib/state-storage.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

for (const isolated of [false, true])
  test(`uncloneable transaction results fail before persistence and event delivery (isolated=${isolated})`, async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-result-clone-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    for (const journalThresholdBytes of [0, 1024 * 1024]) {
      const file = path.join(directory, `state-${journalThresholdBytes}.json`);
      const store = await new DataStore({ file, state: emptyState(), persistence: { journalThresholdBytes } }).init();
      await store.save();
      const before = store.snapshot(),
        bytes = await fs.readFile(file),
        revision = store.revision;
      let events = 0;
      store.addCommittedEvents(() => events++);
      const result = () => {};
      const write = () => {
        const row = { name: 'Inserted' };
        store.state.tables.x_item = [row];
        store.recordCommittedEvent('x_item', 'create', row, ['name']);
        return result;
      };
      await assert.rejects(store.transact(write, { isolated }), { name: 'DataCloneError' });
      await store.flushCommittedEvents();
      assert.equal(events, 0);
      assert.equal(store.revision, revision);
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(await fs.readFile(file), bytes);
      assert.equal(await store.transact(write, { isolated, cloneResult: false }), result);
      await store.flushCommittedEvents();
      assert.equal(events, 1);
      assert.equal((await readStateFile(file)).tables.x_item[0].name, 'Inserted');
      store.close();
    }
  });

for (const mode of ['checkpoint', 'journal'])
  test(`a failed lock release preserves the ${mode} commit and the next write reclaims the lock`, async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-lock-release-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.json');
    const state = emptyState();
    state.mappings.x_item = { idColumn: 'x_itemid', entitySet: 'x_items' };
    state.tables.x_item = [{ x_itemid: 'one', name: 'Original' }];
    const warnings = [];
    const store = await new DataStore({
      file,
      state,
      persistence: { journalThresholdBytes: mode === 'journal' ? 0 : 1024 * 1024 },
      onLockRecovery(entry) {
        warnings.push(entry.code);
        throw new Error('Invented diagnostic observer failure');
      },
    }).init();
    t.after(() => store.close());
    const unlink = fs.unlink;
    let busy = true;
    t.mock.method(fs, 'unlink', async (target) => {
      if (busy && target === file + '.lock') {
        busy = false;
        throw Object.assign(new Error('Invented sharing hold'), { code: 'EBUSY' });
      }
      return unlink(target);
    });
    const events = [];
    store.addCommittedEvents(([event]) => events.push(event.row.name));
    const revision = store.revision;
    for (const name of ['First', 'Second']) {
      await store.update('x_items', 'one', { name }, { admin: true });
      await store.flushCommittedEvents();
      assert.equal(store.lastSave.mode, mode);
      assert.equal(store.state.tables.x_item[0].name, name);
      assert.deepEqual(await readStateFile(file), store.snapshot());
    }
    assert.deepEqual(events, ['First', 'Second']);
    assert.equal(store.revision, revision + 2);
    assert.deepEqual(warnings, ['WRITER_LOCK_RELEASE_FAILED', 'WRITER_LOCK_RECLAIMED']);
    assert.deepEqual(await fs.readdir(directory), ['state.json']);
  });

for (const isolated of [false, true])
  test(`legacy persistence failure does not retry an elastic commit or publish events (isolated=${isolated})`, async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-elastic-save-fault-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.json'),
      state = emptyState();
    const id = '11111111-1111-4111-8111-111111111111';
    state.mappings.x_item = { entitySet: 'x_items', idColumn: 'x_itemid', tableType: 'Elastic' };
    state.tables.x_item = [{ x_itemid: id, partitionid: 'invented-partition', name: 'Before' }];
    const store = await new DataStore({ file, state }).init();
    await store.save();
    const before = store.snapshot(),
      bytes = await fs.readFile(file),
      revision = store.revision;
    const prepare = store.storage.prepareCheckpoint.bind(store.storage);
    let publications = 0,
      events = 0;
    store.storage.prepareCheckpoint = async (...args) => {
      if (++publications === 1)
        throw Object.assign(new Error('Invented transient checkpoint failure'), { code: 'EIO' });
      return prepare(...args);
    };
    store.addCommittedEvents(() => events++);
    const update = (name) =>
      store.transact(
        () => {
          const row = store.state.tables.x_item[0];
          row.name = name;
          store.recordCommittedEvent('x_item', 'update', row, ['name']);
          store.checkpointElastic({ ...store.state.mappings.x_item, logicalName: 'x_item' }, row);
        },
        { isolated },
      );
    await assert.rejects(update('Must not commit'), { code: 'EIO', persistenceFailure: true });
    await store.flushCommittedEvents();
    assert.equal(publications, 1, 'a persistence failure must not enter independent elastic retention');
    assert.equal(events, 0);
    assert.equal(store.revision, revision);
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['state.json']);
    await update('Explicit retry');
    await store.flushCommittedEvents();
    assert.equal(publications, 2);
    assert.equal(events, 1);
    assert.equal(store.tableRows('x_item')[0].name, 'Explicit retry');
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).tables.x_item[0].name, 'Explicit retry');
  });
