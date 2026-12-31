// @test-kind contract: Paqvilo's synthetic global metadata version is the digest of the table mappings as they are; a rollback that puts mappings back where they are (the savepoint of an SDK call) or takes a logged metadata write back leaves no version of what it took back, and one that took nothing back has nothing digested again
import test from 'node:test';
import assert from 'node:assert/strict';
import { types as utilTypes } from 'node:util';
import { DataStore } from '../lib/data.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { untracked } from '../lib/state-tracking.mjs';
import { column, current, edits, inPlace, kinds, logged, storeOf } from './support/metadata-version-stores.mjs';

/** One SDK call in its savepoint, which is rolled back after `fn`. */
function rolledBack(store, fn) {
  const savepoint = store.sdkSavepoint({ joined: true });
  try {
    fn();
    savepoint.rollback();
  } finally {
    savepoint.close();
  }
}
/** One SDK call in its savepoint, which commits with the transaction after `fn`. */
function joined(store, fn) {
  const savepoint = store.sdkSavepoint({ joined: true });
  try {
    fn();
    savepoint.commit();
  } finally {
    savepoint.close();
  }
}

for (const [kind, options] of Object.entries(kinds)) {
  test(`a ${kind} transaction reports the version of the mappings after the savepoint of an SDK call took a mapping change back`, async () => {
    for (const [how, edit] of Object.entries(edits))
      for (const promoted of [false, true]) {
        const what = `a write that ${how}${promoted ? ', in a call that may write any state' : ''}`;
        const { store, first } = storeOf();
        await store.transact(() => {
          rolledBack(store, () => {
            // A handler that may write arbitrary state has the journal of the call made a whole rollback point.
            if (promoted) store.ensureReadSnapshot();
            edit(store, 'gamma', 'added');
            // The version of the changed mappings is read before the call fails.
            globalMetadataVersion(store);
          });
          assert.equal(store.state.mappings.gamma.fields.added, undefined, `${what}: taken back`);
          assert.equal(current(store, `${what}, in the transaction`), first, `${what}: the version before the call`);
        }, options);
        assert.equal(current(store, `${what}, after the commit`), first, `${what}: the version before the call`);
      }
  });

  test(`a ${kind} transaction reports the version of the mappings after nested savepoints took a mapping change back`, async () => {
    for (const [how, edit] of Object.entries(edits)) {
      const what = `a write that ${how}`;
      {
        // The inner call commits its change with the outer call, which fails after the version was read.
        const { store, first } = storeOf();
        await store.transact(() => {
          rolledBack(store, () => {
            joined(store, () => edit(store, 'gamma', 'added'));
            globalMetadataVersion(store);
          });
          assert.equal(current(store, `${what} in an inner call, in the transaction`), first, what);
        }, options);
        assert.equal(current(store, `${what} in an inner call, after the commit`), first, what);
      }
      {
        // The outer call keeps its own change; only the inner call's is taken back.
        const { store, first } = storeOf();
        let kept;
        await store.transact(() => {
          joined(store, () => {
            edits['says that it logs no metadata write'](store, 'beta', 'kept');
            kept = current(store, `${what}: the outer call's own change`);
            rolledBack(store, () => {
              edit(store, 'gamma', 'added');
              globalMetadataVersion(store);
            });
            assert.equal(current(store, `${what} in an inner call that failed, in the transaction`), kept, what);
          });
        }, options);
        assert.equal(current(store, `${what} in an inner call that failed, after the commit`), kept, what);
        assert.notEqual(kept, first);
      }
    }
  });

  test(`a ${kind} transaction reports the version of the mappings when a metadata write gets the sequence of one that a savepoint took back`, async () => {
    const { store, first } = storeOf();
    let second;
    await store.transact(() => {
      rolledBack(store, () => {
        // A logged write that changes no mapping (a global choice), and the version read after it.
        logged(store);
        assert.equal(current(store, 'a logged write that changes no mapping'), first);
      });
      edits['logs a metadata write'](store, 'beta', 'added');
      second = current(store, 'the next logged write, in the transaction');
      assert.notEqual(second, first);
    }, options);
    assert.equal(current(store, 'the next logged write, after the commit'), second);
  });

  test(`a ${kind} transaction that fails after a logged metadata write leaves no version for the write that gets its sequence`, async () => {
    for (const next of inPlace) {
      const what = `followed by a ${next} transaction`;
      const { store, first } = storeOf();
      await assert.rejects(
        store.transact(() => {
          logged(store);
          assert.equal(current(store, `${what}: a logged write that changes no mapping`), first);
          throw new Error('refused');
        }, options),
        /refused/,
      );
      let second;
      await store.transact(() => {
        edits['logs a metadata write'](store, 'beta', 'added');
        second = current(store, `${what}: the next logged write, in its transaction`);
        assert.notEqual(second, first, what);
      }, kinds[next]);
      assert.equal(current(store, `${what}: the next logged write, after its commit`), second, what);
    }
  });

  test(`a ${kind} transaction reports the version of the mappings after a savepoint put back a column that its call removed`, async () => {
    for (const promoted of [false, true]) {
      const what = `a column removed${promoted ? ' in a call that may write any state' : ''}`;
      const { store } = storeOf();
      await store.transact(() => edits['logs a metadata write'](store, 'beta', 'second'));
      const first = current(store, `${what}: two columns`),
        text = JSON.stringify(store.state.mappings);
      await store.transact(() => {
        rolledBack(store, () => {
          if (promoted) store.ensureReadSnapshot();
          // The first column: put back at the end, the mapping would read as another text.
          delete store.state.mappings.beta.fields.name;
        });
        assert.equal(JSON.stringify(untracked(store.state.mappings)), text, `${what}: the columns in their order`);
        assert.equal(current(store, `${what}, in the transaction`), first, `${what}: the version before the call`);
      }, options);
      assert.equal(JSON.stringify(store.state.mappings), text, `${what}: the columns in their order`);
      assert.equal(current(store, `${what}, after the commit`), first, `${what}: the version before the call`);
    }
  });

  test(`a ${kind} transaction reports the version of the mappings after a savepoint took back a member that its call removed and added again`, async () => {
    // Equal to what the call found, in another order: the member stands at the end until it is taken back.
    const again = {
      'a column': (store) => {
        const { fields } = store.state.mappings.beta,
          first = fields.name;
        delete fields.name;
        fields.name = { ...first };
      },
      'a mapping': (store) => {
        const first = structuredClone(untracked(store.state.mappings).alpha);
        delete store.state.mappings.alpha;
        store.state.mappings.alpha = first;
      },
    };
    for (const [member, edit] of Object.entries(again))
      for (const promoted of [false, true]) {
        const what = `${member} removed and added again${promoted ? ' in a call that may write any state' : ''}`;
        const { store } = storeOf();
        await store.transact(() => edits['logs a metadata write'](store, 'beta', 'second'));
        const first = current(store, `${what}: before the call`),
          text = JSON.stringify(store.state.mappings);
        await store.transact(() => {
          rolledBack(store, () => {
            if (promoted) store.ensureReadSnapshot();
            edit(store);
            assert.notEqual(JSON.stringify(untracked(store.state.mappings)), text, `${what}: another order`);
          });
          assert.equal(JSON.stringify(untracked(store.state.mappings)), text, `${what}: the order before the call`);
          assert.equal(current(store, `${what}, in the transaction`), first, `${what}: the version before the call`);
        }, options);
        assert.equal(JSON.stringify(store.state.mappings), text, `${what}: the order before the call`);
        assert.equal(current(store, `${what}, after the commit`), first, `${what}: the version before the call`);
      }
  });

  test(`a ${kind} transaction takes back a column that its call removed beside a column that cannot be moved`, async () => {
    const { store } = storeOf();
    // A member that cannot be removed cannot be put behind another one: the column that is put back stays behind it.
    const fields = untracked(store.state.mappings).beta.fields;
    Object.defineProperty(fields, 'fixed', { value: { dataverseType: 'int' }, enumerable: true, writable: true });
    const before = structuredClone(untracked(store.state.mappings));
    await store.transact(() => {
      rolledBack(store, () => {
        store.ensureReadSnapshot();
        delete store.state.mappings.beta.fields.name;
      });
      assert.deepEqual(structuredClone(untracked(store.state.mappings)), before, 'every column is back');
    }, options);
    assert.deepEqual(structuredClone(store.state.mappings), before, 'every column is back after the commit');
    if (inPlace.includes(kind)) assert.deepEqual(Object.keys(fields), ['fixed', 'name']);
  });

  test(`a ${kind} transaction takes back a column that its call removed from a stored row, and the table keeps its key index`, async (t) => {
    const store = await new DataStore().init();
    t.after(() => store.close());
    // The removed column stands before the key: put back in its place, the key would be moved with it.
    const rows = [
      { x_name: 'Item 1', x_itemid: 'i-1', x_last: 'z' },
      { x_name: 'Item 2', x_itemid: 'i-2', x_last: 'z' },
    ];
    await store.transact(() => {
      store.state.mappings.x_item = { logicalName: 'x_item', entitySet: 'x_items', idColumn: 'x_itemid', fields: {} };
      store.state.tables.x_item = store.ensureRecordSession().from(rows, { primaryKey: 'x_itemid' });
    });
    const stored = () => untracked(untracked(store.state).tables).x_item;
    const indexed = () => Boolean(pagedRecordsOf(stored()).keyTree);
    assert.equal(indexed(), true, 'the stored table has a key index');
    await store.transact(() => {
      rolledBack(store, () => {
        store.ensureReadSnapshot();
        const row = store.state.tables.x_item[0];
        assert.equal(utilTypes.isProxy(row), true, 'a row of a stored table');
        delete row.x_name;
        assert.equal(JSON.stringify(row), '{"x_itemid":"i-1","x_last":"z"}');
      });
      assert.deepEqual(JSON.parse(JSON.stringify(stored())), rows, 'the row as it was');
    }, options);
    assert.deepEqual(JSON.parse(JSON.stringify(stored())), rows, 'the row as it was, after the commit');
    assert.equal(indexed(), true, 'the key index is kept');
  });

  test(`a ${kind} transaction has nothing digested again after a savepoint that took no mapping change back`, async () => {
    const { store, first } = storeOf();
    await store.transact(() => {
      // The mapping is read through the state, which a private transaction answers with its own copy.
      assert.equal(store.state.mappings.beta.entitySet, 'betas');
      assert.equal(globalMetadataVersion(store), first);
      const digests = store.work.mappingDigests;
      rolledBack(store, () => {
        const rows = store.state.tables.beta;
        store.insertRow('beta', rows, { betaid: 'taken back' });
        assert.equal(store.state.mappings.gamma.entitySet, 'gammas');
        assert.equal(globalMetadataVersion(store), first, 'in the call');
      });
      assert.deepEqual(store.state.tables.beta, [], 'the row is taken back');
      assert.equal(current(store, 'after the call'), first);
      assert.equal(store.work.mappingDigests, digests, 'the version is kept without another digest');
    }, options);
    const digests = store.work.mappingDigests;
    assert.equal(current(store, 'after the commit'), first);
    assert.equal(store.work.mappingDigests, digests, 'and after the commit');
  });
}

test('a transaction reports the version of the mappings after a savepoint put back a mapping that its call removed before anything read it', async () => {
  for (const [kind, options] of Object.entries(kinds))
    // The last mapping, and one whose place the rollback puts back.
    for (const name of ['gamma', 'beta'])
      for (const promoted of [false, true])
        for (const fails of [false, true]) {
          const what = `${kind}: ${name} removed${promoted ? ' in a call that may write any state' : ''}, then changed in a transaction that ${fails ? 'fails' : 'commits'}`;
          const { store, first } = storeOf();
          const run = store.transact(() => {
            rolledBack(store, () => {
              if (promoted) store.ensureReadSnapshot();
              delete store.state.mappings[name];
            });
            assert.equal(current(store, `${what}: after the call`), first, `${what}: the version before the call`);
            // The mapping is changed where it is, and no metadata write is logged or said.
            column(store, name, 'added');
            if (fails) throw new Error('refused');
          }, options);
          if (fails) {
            await assert.rejects(run, /refused/, what);
            assert.equal(store.state.mappings[name].fields.added, undefined, `${what}: taken back`);
            assert.equal(current(store, `${what}: after the failure`), first, `${what}: the version before it`);
          } else {
            await run;
            assert.notEqual(current(store, `${what}: after the commit`), first, `${what}: another version`);
          }
        }
});

// A private transaction that plug-ins do not see as one keeps what an SDK call committed on its own when it fails.
const failing = {
  ...kinds,
  'private, unseen by plug-ins': { isolated: true, pluginVisible: false },
  'private and journaled, unseen by plug-ins': { isolated: true, incremental: true, pluginVisible: false },
};
for (const [kind, options] of Object.entries(failing))
  test(`a ${kind} transaction that fails after an SDK call committed a logged metadata write on its own leaves no version for a write that gets its sequence`, async () => {
    for (const saved of [false, true])
      for (const next of inPlace) {
        const what = `${saved ? 'what it keeps is saved' : 'what it keeps cannot be saved'}, followed by a ${next} transaction`;
        const { store, first } = storeOf();
        // The save of what the failed transaction keeps fails: the committed state is the one before the transaction.
        if (!saved)
          store.save = async () => {
            throw new Error('disk full');
          };
        await assert.rejects(
          store.transact(() => {
            // The call's rollback point is its own: the transaction keeps the call's write when it fails later.
            const call = store.sdkSavepoint({ joined: false });
            logged(store);
            call.commit();
            call.close();
            assert.equal(current(store, `${what}: a logged write that changes no mapping`), first);
            throw new Error('refused');
          }, options),
          /refused|disk full/,
        );
        delete store.save;
        let second;
        await store.transact(() => {
          edits['logs a metadata write'](store, 'beta', 'added');
          second = current(store, `${what}: the next logged write, in its transaction`);
          assert.notEqual(second, first, what);
        }, kinds[next]);
        assert.equal(current(store, `${what}: the next logged write, after its commit`), second, what);
      }
  });

test('an SDK request that fails after it changed a mapping and the version was read leaves the version of the mappings', async () => {
  for (const [kind, options] of Object.entries(kinds)) {
    const { store, first } = storeOf();
    // A request that is refused for a missing row leaves the transaction of its caller usable.
    const missing = Object.assign(new Error('missing'), { code: 'NotFound' });
    await store.transact(() => {
      assert.throws(
        () =>
          store.sdkMutation(() => {
            edits['says that it logs no metadata write'](store, 'gamma', 'added');
            assert.notEqual(current(store, `${kind}: in the request`), first);
            throw missing;
          }),
        missing,
      );
      assert.equal(current(store, `${kind}: after the request, in the transaction`), first, kind);
    }, options);
    assert.equal(current(store, `${kind}: after the commit`), first, kind);
  }
});
