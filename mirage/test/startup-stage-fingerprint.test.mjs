// @test-kind contract: which stage of a start writes a plain JSON state file, and what it leaves when its state cannot be written, is Paqvilo's own design
// A stage of a start is compared with the fingerprint of the state the file holds (DataStore#startupChanged): the
// comparison stops where the texts differ in length, and the stage's save reads the state whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const initial = () => ({ tables: { widget: [{ widgetid: 'one', name: 'Original', qty: 1 }] } });

async function fixture(t, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stage-fingerprint-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const store = await new DataStore({ file, unpublished: true, state: initial(), ...options }).init();
  return { file, store };
}
const widgets = async (file) => (await new DataStore({ file }).init()).state.tables.widget;

const STAGES = {
  'a longer state': (rows) => rows.push({ widgetid: 'two', name: 'Second', qty: 2 }),
  'a much longer state': (rows) =>
    rows.push(...Array.from({ length: 4000 }, (_, n) => ({ widgetid: `w${n}`, name: 'payload '.repeat(8), qty: n }))),
  'a shorter state': (rows) => {
    rows[0].name = 'Short';
  },
  'a state of the same length': (rows) => {
    rows[0].name = 'ORIGINAL';
  },
  'a state without rows': (rows) => {
    rows.length = 0;
  },
};
for (const [name, change] of Object.entries(STAGES))
  test(`a stage that leaves ${name} writes the file once, and the next unchanged stage does not`, async (t) => {
    const { file, store } = await fixture(t);
    const before = await fs.readFile(file);
    await store.initialize(() => change(store.state.tables.widget));
    const saved = await fs.readFile(file);
    assert.equal(saved.equals(before), false);
    assert.deepEqual(await widgets(file), store.state.tables.widget);
    for (const method of ['prepareCheckpoint', 'appendChanges'])
      store.storage[method] = () => {
        throw new Error('An unchanged stage must not write');
      };
    await store.initialize(() => {
      const [row] = store.state.tables.widget;
      if (row) store.state.tables.widget[0] = Object.fromEntries(Object.entries(row).reverse());
    });
    assert.equal((await fs.readFile(file)).equals(saved), true);
    store.completeInitialization();
  });

test('a stage that changes only the order of keys writes nothing', async (t) => {
  const { file, store } = await fixture(t);
  const before = await fs.readFile(file);
  for (const method of ['prepareCheckpoint', 'appendChanges'])
    store.storage[method] = () => {
      throw new Error('An unchanged stage must not write');
    };
  await store.initialize(() => {
    store.state.tables.widget[0] = { qty: 1, name: 'Original', widgetid: 'one' };
  });
  assert.equal((await fs.readFile(file)).equals(before), true);
});

for (const [name, change] of [
  ['beyond the length of the saved state', (rows) => rows.push({ widgetid: 'two', big: 1n })],
  ['within the length of the saved state', (rows) => rows.splice(0, 1, { big: 1n })],
])
  test(`a stage whose state cannot be written (${name}) fails the start and leaves the file`, async (t) => {
    const { file, store } = await fixture(t);
    const before = await fs.readFile(file);
    let failure;
    await assert.rejects(
      store.initialize(() => change(store.state.tables.widget)),
      (error) => (failure = error) instanceof TypeError && /BigInt/.test(error.message),
    );
    // The error is the encoder's own, whether the comparison or the save met the value.
    assert.deepEqual([failure.message, Object.keys(failure)], ['Do not know how to serialize a BigInt', []]);
    assert.equal(store.initializationFailed, true);
    assert.equal(store.isInitializing(), false);
    assert.throws(() => store.initialize(() => {}), /unpublished/);
    assert.equal((await fs.readFile(file)).equals(before), true);
    assert.deepEqual(await widgets(file), initial().tables.widget);
    assert.deepEqual(
      (await fs.readdir(path.dirname(file))).filter((entry) => entry !== 'state.json'),
      [],
    );
  });

test('a stage before the first checkpoint that cannot be written fails as that stage', async (t) => {
  const { file, store } = await fixture(t, { deferFirstCheckpoint: true });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await store.initialize(() => {
    store.state.tables.widget.push({ widgetid: 'two', name: 'Second', qty: 2 });
  });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  let called = false;
  await assert.rejects(
    store.initialize(() => {
      called = true;
      store.state.tables.widget.push({ widgetid: 'three', big: 1n });
    }),
    (error) => error instanceof TypeError && /BigInt/.test(error.message),
  );
  assert.equal(called, true);
  assert.equal(store.initializationFailed, true);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('the first checkpoint of a deferred start holds every stage', async (t) => {
  const { file, store } = await fixture(t, { deferFirstCheckpoint: true });
  await store.initialize(() => {
    store.state.tables.widget.push({ widgetid: 'two', name: 'Second', qty: 2 });
  });
  await store.initialize(
    () => {
      store.state.tables.widget[0].name = 'Renamed';
    },
    { publishFirstCheckpoint: true },
  );
  store.completeInitialization();
  assert.deepEqual(await widgets(file), [
    { widgetid: 'one', name: 'Renamed', qty: 1 },
    { widgetid: 'two', name: 'Second', qty: 2 },
  ]);
});

// The state a start begins with: given to the store, or read from the file an earlier run left.
const STARTS = {
  'a new state': (file) => new DataStore({ file, unpublished: true, state: initial() }).init(),
  'the file an earlier run left': async (file) => {
    await new DataStore({ file, state: initial() }).init();
    return new DataStore({ file, unpublished: true }).init();
  },
};
async function started(t, start) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stage-fingerprint-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const store = await STARTS[start](file);
  // The saves of the stages.
  const writes = [];
  for (const method of ['prepareCheckpoint', 'appendChanges']) {
    const write = store.storage[method].bind(store.storage);
    store.storage[method] = (...args) => (writes.push(method), write(...args));
  }
  return { file, store, writes };
}
const LATER = { deferSave: true };
const reset = (rows) => {
  rows.length = 0;
};
const addAgain = (rows) => rows.push({ widgetid: 'one', name: 'Original', qty: 1 });

for (const start of Object.keys(STARTS)) {
  for (const [name, change] of Object.entries(STAGES))
    test(`on ${start}, a stage that leaves ${name} writes the file once, and the next unchanged stage does not`, async (t) => {
      const { file, store, writes } = await started(t, start);
      const before = await fs.readFile(file);
      await store.initialize(() => {});
      assert.deepEqual(writes, [], 'a stage that changes nothing');
      assert.equal((await fs.readFile(file)).equals(before), true);
      await store.initialize(() => change(store.state.tables.widget));
      assert.equal(writes.length, 1);
      const saved = await fs.readFile(file);
      assert.equal(saved.equals(before), false);
      assert.deepEqual(await widgets(file), store.state.tables.widget);
      await store.initialize(() => {});
      assert.equal(writes.length, 1);
      assert.equal((await fs.readFile(file)).equals(saved), true);
      store.completeInitialization();
    });

  test(`on ${start}, stages that leave their save to a later one and end at the state of the file write nothing`, async (t) => {
    const { file, store, writes } = await started(t, start);
    const before = await fs.readFile(file);
    await store.initialize(() => reset(store.state.tables.widget), LATER);
    assert.throws(() => store.completeInitialization(), /left its save to a later one/);
    await store.initialize(() => addAgain(store.state.tables.widget), LATER);
    assert.throws(() => store.completeInitialization(), /left its save to a later one/);
    assert.deepEqual(writes, [], 'a stage that leaves its save writes nothing');
    // The first stage that is compared finds the state the file holds.
    await store.initialize(() => {});
    assert.deepEqual(writes, []);
    assert.equal((await fs.readFile(file)).equals(before), true);
    store.completeInitialization();
    assert.deepEqual(await widgets(file), initial().tables.widget);
  });

  for (const [name, change] of Object.entries(STAGES))
    test(`on ${start}, a stage that leaves its save to a later one is saved by the next compared stage: ${name}`, async (t) => {
      const { file, store, writes } = await started(t, start);
      const before = await fs.readFile(file);
      await store.initialize(() => change(store.state.tables.widget), LATER);
      assert.deepEqual(writes, []);
      assert.equal((await fs.readFile(file)).equals(before), true, 'the file still holds the state before the stage');
      const left = structuredClone(store.state.tables.widget);
      // The compared stage changes nothing itself: what the earlier one left is its difference from the file.
      await store.initialize(() => {});
      assert.equal(writes.length, 1);
      assert.deepEqual(await widgets(file), left);
      assert.deepEqual(store.state.tables.widget, left);
      await store.initialize(() => {});
      assert.equal(writes.length, 1, 'the next unchanged stage');
      store.completeInitialization();
    });

  test(`on ${start}, a stage that resets the state and a compared one that adds other rows of the same length are saved once`, async (t) => {
    const { file, store, writes } = await started(t, start);
    await store.initialize(() => reset(store.state.tables.widget), LATER);
    await store.initialize(() => store.state.tables.widget.push({ widgetid: 'two', name: 'ORIGINAL', qty: 1 }));
    assert.equal(writes.length, 1);
    store.completeInitialization();
    assert.deepEqual(await widgets(file), [{ widgetid: 'two', name: 'ORIGINAL', qty: 1 }]);
  });

  test(`on ${start}, a compared stage that cannot be written after one that left its save fails the start and leaves the file`, async (t) => {
    const { file, store, writes } = await started(t, start);
    const before = await fs.readFile(file);
    await store.initialize(() => {
      store.state.tables.widget[0].name = 'Renamed';
    }, LATER);
    await assert.rejects(
      store.initialize(() => store.state.tables.widget.push({ widgetid: 'two', big: 1n })),
      (error) => error instanceof TypeError && /BigInt/.test(error.message),
    );
    assert.deepEqual(writes, []);
    assert.equal(store.initializationFailed, true);
    assert.throws(() => store.initialize(() => {}), /unpublished/);
    assert.equal((await fs.readFile(file)).equals(before), true);
    assert.deepEqual(await widgets(file), initial().tables.widget);
  });
}
