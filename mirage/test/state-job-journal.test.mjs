// @test-kind contract: Paqvilo's own state file (docs/state-storage.md): which commits are appended to the journal, what they write and what a reopened file holds
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { defineLazyPreset } from '../lib/preset-registry.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import {
  describeTransaction,
  generateTransaction,
  random,
  runOnModel,
  runOnStore,
  seedState,
} from './support/generated-transactions.mjs';

const plain = (value) => structuredClone(value);
const KIB = 1024;

// Every tracker in this file also keeps whole copies and compares them when it is released (stateTrackingChecks).
test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

async function journaledStore(t, state, settings = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-jobs-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const open = async (options = {}) => {
    const store = await new DataStore({ file, persistence: { journalThresholdBytes: 0 }, ...options }).init();
    ownedFixture(t).add(() => store.close());
    return store;
  };
  const store = await open({ ...settings, ...(state && { state }) });
  const modes = [];
  store.onSave = ({ mode }) => modes.push(mode);
  return { store, file, open, modes };
}

const widgets = (count, columns = {}) =>
  Array.from({ length: count }, (_, index) => ({ widgetid: `w${index}`, name: `Widget ${index}`, ...columns }));
function widgetState({ unrelated = 0 } = {}) {
  const state = emptyState();
  for (const name of ['job', 'widget', 'unrelated'])
    state.mappings[name] = { logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, fields: {} };
  Object.assign(state.tables, {
    job: [{ jobid: 'j1', status: 'ready' }],
    widget: widgets(3),
    unrelated: Array.from({ length: unrelated }, (_, index) => ({ unrelatedid: `u${index}`, text: 'x'.repeat(200) })),
  });
  return state;
}

// A job runner's transaction, and one that promotes its row journal before an SDK call.
const job = (store, round) =>
  store.transact(
    () => {
      store.state.tables.job[0].status = `done ${round}`;
      store.state.tables.widget[1].name = `Handled ${round}`;
    },
    { tracked: true },
  );
const promoted = (store, round) =>
  store.transact(
    () => {
      store.mutateRow('widget', store.tableRows('widget'), 0, { name: `Journaled ${round}` });
      store.sdkMutation(() => store.insertRow('job', store.tableRows('job'), { jobid: `s${round}` }));
    },
    { incremental: true },
  );
const isolated = (store, round) =>
  store.transact(
    () => {
      store.state.tables.widget[2].name = `Isolated ${round}`;
    },
    { isolated: true },
  );
// A step that waits for a service: the service reads the committed state, writes a row, and its write commits first.
async function waiting(store, round) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const outer = store.transact(
    async () => {
      store.mutateRow('widget', store.tableRows('widget'), 0, { name: `Pending ${round}` });
      store.isolatePluginTransaction();
      entered.resolve();
      await release.promise;
      store.insertRow('job', store.tableRows('job'), { jobid: `after ${round}` });
    },
    { incremental: true },
  );
  await entered.promise;
  assert.notEqual(store.state.tables.widget[0].name, `Pending ${round}`, 'readers see the committed state');
  await store.tryPluginCallback(() => assert.equal(store.tableRows('job')[0].jobid, 'j1'), { read: true });
  await store.tryPluginCallback(() =>
    store.insertRow('job', store.tableRows('job'), { jobid: `service ${round}`, note: 'written by the service' }),
  );
  assert.ok(store.state.tables.job.some((row) => row.jobid === `service ${round}`));
  release.resolve();
  await outer;
  assert.equal(store.state.tables.widget[0].name, `Pending ${round}`);
}

for (const [name, run] of Object.entries({ job, promoted, isolated, waiting }))
  test(`a ${name} transaction is appended to the journal, copies no whole state and leaves the file equal to the live state`, async (t) => {
    const { store, file, modes } = await journaledStore(t, widgetState({ unrelated: 20 }));
    const { stateCopies } = store.work;
    for (let round = 0; round < 3; round++) {
      await run(store, round);
      assert.deepEqual(await readStateFile(file), store.snapshot(), `round ${round}`);
    }
    assert.deepEqual([...new Set(modes)], ['journal']);
    assert.equal(store.work.stateCopies, stateCopies);
  });

for (const [name, run] of Object.entries({ job, promoted, isolated, waiting }))
  test(`the bytes a ${name} transaction writes and the rows it copies do not grow with unrelated rows`, async (t) => {
    const measured = [];
    for (const unrelated of [200, 400]) {
      const { store } = await journaledStore(t, widgetState({ unrelated }));
      await run(store, 0);
      const { committedBytes } = store.storage,
        { backupRows } = store.work;
      await run(store, 1);
      measured.push({
        bytes: store.storage.committedBytes - committedBytes,
        copied: store.work.backupRows - backupRows,
      });
    }
    assert.deepEqual(measured[1], measured[0]);
    assert.ok(measured[0].bytes > 0 && measured[0].bytes < 2 * KIB, `${measured[0].bytes} bytes`);
  });

for (const [name, run] of Object.entries({ job, promoted, isolated, waiting }))
  test(`a ${name} transaction on a table in paged storage is journaled, keeps the table on its pages and reopens equal`, async (t) => {
    const state = widgetState(),
      presets = {};
    defineLazyPreset(presets, 'paged', {
      name: 'Paged',
      createOwned: ({ records }) => ({
        mappings: state.mappings,
        tables: { ...state.tables, widget: records.table(widgets(500), { primaryKey: 'widgetid' }) },
      }),
    });
    const { store, file, modes, open } = await journaledStore(t, undefined, { presetLibrary: presets });
    await store.applyPreset('paged', { returnSnapshot: false });
    modes.length = 0;
    for (let round = 0; round < 3; round++) {
      await run(store, round);
      assert.deepEqual(await readStateFile(file), store.snapshot(), `round ${round}`);
    }
    assert.deepEqual([...new Set(modes)], ['journal']);
    assert.ok(pagedRecordsOf(store.state.tables.widget));
    const live = store.snapshot(),
      reopened = await open({ presetLibrary: presets });
    assert.ok(pagedRecordsOf(reopened.state.tables.widget));
    assert.deepEqual(reopened.snapshot(), live);
  });

test('a table that came into the state outside a saved write is written whole by the first journaled commit on it', async (t) => {
  const { store, file, open, modes } = await journaledStore(t, widgetState());
  // A module seeds its own table when it is installed, before any transaction.
  store.state.mappings.queue = { logicalName: 'queue', entitySet: 'queues', idColumn: 'queueid', fields: {} };
  store.state.tables.queue = [{ queueid: 'seeded' }];
  modes.length = 0;
  const add = (queueid) =>
    store.transact(() => void store.state.tables.queue.push({ queueid }, { queueid: `${queueid}-second` }), {
      tracked: true,
    });
  await add('a');
  await add('b');
  assert.deepEqual(modes, ['journal', 'journal']);
  const expected = ['seeded', 'a', 'a-second', 'b', 'b-second'];
  assert.deepEqual(
    (await readStateFile(file)).tables.queue.map((row) => row.queueid),
    expected,
  );
  await store.close();
  const again = await open();
  assert.deepEqual(plain(again.state.tables.queue), plain(store.state.tables.queue));
  // The reopened file names its tables: the next commit on this one writes its row operations only.
  const before = await fs.readFile(file, 'utf8');
  await again.transact(() => void (again.state.tables.queue[0].name = 'changed'), { tracked: true });
  const added = (await fs.readFile(file, 'utf8')).slice(before.length);
  assert.match(added, /"op":"set","table":"queue"/);
  assert.doesNotMatch(added, /table-value/);
});

test('a transaction without options is journaled too, unless it replaces the state', async (t) => {
  const written = [];
  for (const unrelated of [200, 400]) {
    const { store, file, open, modes } = await journaledStore(t, widgetState({ unrelated }));
    for (let round = 0; round < 3; round++) {
      const before = (await fs.stat(file)).size;
      await store.transact(() => {
        const { widget, job: jobs } = store.state.tables;
        widget[1].name = `Plain ${round}`;
        widget.push({ widgetid: `n${round}` });
        jobs[0].status = `round ${round}`;
        store.state.settings.round = round;
      });
      written.push((await fs.stat(file)).size - before);
      assert.deepEqual(await readStateFile(file), store.snapshot(), `round ${round}`);
    }
    await assert.rejects(
      store.transact(() => {
        store.state.tables.widget.length = 0;
        throw new Error('rolled back');
      }),
      /rolled back/,
    );
    await store.transact(() => (store.state.settings.round = 'last'));
    assert.deepEqual([...new Set(modes)], ['journal']);
    assert.deepEqual((await open()).snapshot(), store.snapshot());

    // An empty callback is a way to save rows that were written outside a transaction.
    store.state.tables.widget.push({ widgetid: 'outside' });
    await store.transact(() => {});
    assert.equal(modes.pop(), 'checkpoint');
    assert.deepEqual(await readStateFile(file), store.snapshot());
    await store.transact(() => {
      store.state = { ...store.state, tables: { ...store.state.tables, unrelated: [] } };
    });
    assert.equal(modes.at(-1), 'checkpoint');
    assert.deepEqual(await readStateFile(file), store.snapshot());
  }
  assert.deepEqual(written.slice(0, 3), written.slice(3), 'the bytes do not depend on unrelated rows');
});

test('a job journals what the file keeps of a projected section, never the launch-only value', async (t) => {
  const state = widgetState();
  state.settings = { ...state.settings, launchOnly: 'durable', note: 'first' };
  const { store, file, modes } = await journaledStore(t, state);
  // As a companion service of a startup profile does: its settings hold while it runs and never reach the file.
  store.companionScope = {
    project: (current) => ({ ...current, settings: { ...current.settings, launchOnly: 'durable' } }),
  };
  store.state.settings.launchOnly = 'launch';
  for (const [round, options] of [{ tracked: true }, { isolated: true }, { incremental: true }].entries()) {
    await store.transact(() => {
      if (options.incremental) store.mutateRow('widget', store.tableRows('widget'), 0, { name: `Row ${round}` });
      else {
        store.state.tables.widget[0].name = `Row ${round}`;
        store.state.settings.note = `note ${round}`;
      }
    }, options);
    assert.equal(store.state.settings.launchOnly, 'launch');
    const live = store.snapshot();
    assert.deepEqual(await readStateFile(file), { ...live, settings: { ...live.settings, launchOnly: 'durable' } });
  }
  assert.deepEqual([...new Set(modes)], ['journal']);
});

for (const outcome of ['commits', 'rolls back'])
  test(`a request of several transactions beside a waiting step is journaled, and a step that ${outcome} keeps it`, async (t) => {
    const { store, file, modes } = await journaledStore(t, widgetState({ unrelated: 20 }));
    const { stateCopies } = store.work,
      entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const outer = store.transact(
      async () => {
        store.mutateRow('widget', store.tableRows('widget'), 0, { name: 'Pending' });
        store.isolatePluginTransaction();
        entered.resolve();
        await release.promise;
        if (outcome === 'rolls back') throw new Error('Invented rejection');
      },
      { incremental: true },
    );
    const settledOuter = outer.catch((error) => error.message);
    await entered.promise;
    const insert = (jobid) => store.insertRow('job', store.tableRows('job'), { jobid });
    await store.runPluginCallback(async () => {
      for (const [name, options] of Object.entries({
        plain: {},
        tracked: { tracked: true },
        journaled: { incremental: true },
        changeset: { isolated: true },
        snapshot: { lazyReadSnapshot: true, skipSaveIfUnchanged: true },
      })) {
        await store.transact(() => {
          if (name === 'snapshot') store.ensureReadSnapshot();
          insert(name);
        }, options);
        const saved = await readStateFile(file);
        assert.equal(saved.tables.job.at(-1).jobid, name);
        assert.equal(saved.tables.widget[0].name, 'Widget 0', 'the write of the waiting step is not in the file');
      }
      const failed = store.transact(
        () => {
          insert('failed');
          throw new Error('Invented failure');
        },
        { isolated: true },
      );
      await assert.rejects(failed, /Invented failure/);
    });
    release.resolve();
    assert.equal(await settledOuter, outcome === 'rolls back' ? 'Invented rejection' : undefined);
    assert.equal(store.state.tables.widget[0].name, outcome === 'rolls back' ? 'Widget 0' : 'Pending');
    assert.deepEqual(
      store.state.tables.job.map((row) => row.jobid),
      ['j1', 'plain', 'tracked', 'journaled', 'changeset', 'snapshot'],
    );
    assert.deepEqual(await readStateFile(file), store.snapshot());
    assert.deepEqual([...new Set(modes)], ['journal']);
    assert.equal(store.work.stateCopies, stateCopies);
  });

test('a read step that writes keeps the rows and files another request commits meanwhile', async (t) => {
  const state = widgetState();
  state.dataverse = { files: { old: { data: 'AA' } } };
  const { store, file, modes } = await journaledStore(t, state);
  const outside = AsyncResource.bind((fn) => fn()),
    wrote = Promise.withResolvers(),
    release = Promise.withResolvers();
  // As a file upload of an SDK call does: the row and the content beside the tables change together.
  const upload = (id) => {
    store.promoteRowTransaction();
    store.insertRow('widget', store.tableRows('widget'), { widgetid: id, name: id });
    store.state.dataverse.files[id] = { data: 'BB' };
  };
  const read = store.withOperationContext(
    async () => {
      store.pluginReadOnly = true;
      store.sdkMutation(() => {
        upload('lane');
        delete store.state.dataverse.files.old;
      });
      wrote.resolve();
      await release.promise;
      store.closeReadLane(null);
    },
    { fresh: true },
  );
  await wrote.promise;
  await outside(() => store.transact(() => upload('other'), { incremental: true }));
  release.resolve();
  await read;
  await store.settleReadLanes();
  assert.deepEqual(
    store.state.tables.widget.map((row) => row.widgetid),
    ['w0', 'w1', 'w2', 'other', 'lane'],
  );
  assert.deepEqual(Object.keys(store.state.dataverse.files), ['other', 'lane']);
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.deepEqual([...new Set(modes)], ['journal']);
});

test('generated tracked, journaled and isolated transactions leave the file equal to the whole-copy model', async (t) => {
  const kinds = [
    { options: { tracked: true } },
    { options: { incremental: true }, journaled: true },
    { options: { isolated: true }, independent: false },
    { options: { isolated: true, incremental: true }, journaled: true, independent: false },
    { options: { isolated: true, pluginVisible: false } },
  ];
  for (let seed = 1; seed <= 8; seed++) {
    const next = random(seed * 104729),
      { store, file, open, modes } = await journaledStore(t, seedState()),
      model = { state: plain(store.snapshot()) };
    for (let round = 0; round < 15; round++) {
      const kind = kinds[Math.floor(next() * kinds.length)],
        transaction = generateTransaction(next, { journaled: Boolean(kind.journaled) }),
        context = `seed ${seed}, round ${round}: ${JSON.stringify(kind)} ${describeTransaction(transaction)}`;
      runOnModel(model, transaction, { independent: kind.independent ?? true });
      await runOnStore(store, transaction, kind.options);
      assert.deepEqual(store.snapshot(), model.state, context);
      assert.deepEqual(await readStateFile(file), model.state, context);
    }
    assert.deepEqual([...new Set(modes)], ['journal']);
    assert.deepEqual((await open()).snapshot(), model.state);
  }
});

const largeState = () => {
  const state = widgetState();
  state.dataverse = {
    solutions: Array.from({ length: 1500 }, (_, id) => ({ id, name: `Invented ${id}`, xml: '<form/>'.repeat(100) })),
    sequences: { job: 0 },
  };
  for (let index = 0; index < 300; index++)
    state.mappings[`x_table${index}`] = {
      idColumn: `x_table${index}id`,
      fields: Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`x_col${n}`, { type: 'x'.repeat(40) }])),
    };
  return state;
};
const largeJob = (store, round) =>
  store.transact(
    () => {
      store.state.tables.job[0].status = `done ${round}`;
      store.state.dataverse.sequences.job = round;
      store.state.dataverse.solutions[700].name = `Renamed ${round}`;
      store.state.mappings.x_table7.fields.x_new = { type: `t${round}` };
    },
    { tracked: true },
  );

test('a job that changes large sections writes their changed members only, also as the first write after a restart', async (t) => {
  const { store, file, open, modes } = await journaledStore(t, largeState());
  assert.ok(store.storage.committedBytes > 1024 * KIB);
  const written = async (target, round) => {
    const { committedBytes } = target.storage;
    await largeJob(target, round);
    assert.deepEqual(await readStateFile(file), target.snapshot());
    return target.storage.committedBytes - committedBytes;
  };
  assert.ok((await written(store, 1)) < 8 * KIB);
  assert.ok((await written(store, 2)) < 8 * KIB);
  assert.deepEqual(modes, ['journal', 'journal']);
  store.close();
  const reopened = await open();
  assert.ok((await written(reopened, 3)) < 8 * KIB, 'the loaded file is the base of the first change');
});

test('a transaction of members cut anywhere by a crash is dropped whole, and the next one is appended after the last complete one', async (t) => {
  const { store, file, open } = await journaledStore(t, largeState());
  await job(store, 0);
  const before = store.snapshot(),
    { committedBytes } = store.storage;
  await store.transact(
    () => {
      store.state.dataverse.sequences.job = 7;
      store.state.dataverse.solutions[3].xml = '<changed/>'.repeat(20000);
      store.state.dataverse.solutions.push({ id: 'added' });
      delete store.state.dataverse.sequences.job;
      store.state.tables.job[0].status = 'cut';
    },
    { tracked: true },
  );
  await store.close();
  const whole = await fs.readFile(file),
    added = whole.length - committedBytes;
  assert.ok(added > 100 * KIB, 'one member is larger than an inline operation');
  for (let part = 0; part < 16; part++) {
    await fs.writeFile(file, whole.subarray(0, committedBytes + Math.floor((added * part) / 16)));
    assert.deepEqual(await readStateFile(file), before, `cut ${part}`);
  }
  await fs.writeFile(file, whole.subarray(0, whole.length - 2));
  const reopened = await open();
  assert.deepEqual(reopened.snapshot(), before);
  await job(reopened, 1);
  assert.deepEqual(await readStateFile(file), reopened.snapshot());
});

test('a value written outside a transaction reaches the file with the next change of its section', async (t) => {
  const { store, file, open } = await journaledStore(t, largeState());
  // Not in the file: an operation that named only the member below it could not be replayed.
  store.state.dataverse.outside = { entries: Array.from({ length: 500 }, (_, id) => ({ id, text: 'invented' })) };
  await store.transact(
    () => {
      store.state.dataverse.outside.entries[3].text = 'changed';
      store.state.tables.job[0].status = 'done';
    },
    { tracked: true },
  );
  assert.deepEqual(await readStateFile(file), store.snapshot());
  store.close();
  assert.deepEqual((await open()).snapshot(), store.snapshot());
});

test('a replaced state still writes a checkpoint', async (t) => {
  const { store, file, modes } = await journaledStore(t, widgetState());
  const next = store.snapshot();
  next.tables.widget = widgets(5);
  await store.replaceState(next);
  assert.deepEqual(modes, ['checkpoint']);
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

test('elastic rows kept from a failed transaction are journaled without the writes that were rolled back', async (t) => {
  const { store, file, modes } = await journaledStore(t, widgetState());
  const failure = new Error('the change set failed'),
    row = { jobid: 'elastic', status: 'kept' };
  await assert.rejects(
    store.transact(
      () => {
        store.mutateRow('widget', store.tableRows('widget'), 0, { name: 'rolled back' });
        store.insertRow('job', store.tableRows('job'), row);
        store.pluginRollbackBoundary.elasticWrites = new Map([
          ['job:elastic', { mapping: store.resolveMapping('job'), row, removed: false }],
        ]);
        throw failure;
      },
      { incremental: true },
    ),
    failure,
  );
  assert.deepEqual(modes, ['journal']);
  assert.deepEqual(store.tableRows('job').at(-1), row);
  assert.equal(store.tableRows('widget')[0].name, 'Widget 0');
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('rolled back'));
});
