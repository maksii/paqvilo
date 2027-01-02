// @test-kind contract: pack DATA persistence round-trips declared records and schema through the simulation level policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readStateFile, StateStorage } from '../lib/state-storage.mjs';
import { DataStore } from '../lib/data.mjs';
import { QUEUE_MESSAGE_TABLE, QUEUE_RULE_TABLE } from '../lib/service-state.mjs';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { loadPack, validatePack } from '../lib/preset-registry.mjs';
import { createSimulationPersistence } from '../lib/simulation-persistence.mjs';
import { simulationSettings } from '../lib/simulation-settings.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const mapping = {
  entitySet: 'items',
  idColumn: 'itemid',
  fields: { itemid: { type: 'guid' }, name: { type: 'text' } },
};
const initial = () => ({
  mappings: { item: mapping },
  tables: { item: [] },
  settings: { permissionMode: 'permissive' },
});
async function workspace(t, level, { io, files, seed = initial(), data } = {}) {
  // Persistence refuses declared files below a symbolic link (lib/transactional-files.mjs), and a runner's temporary
  // directory may be one (a symlinked TMPDIR, macOS /var): start from its real path.
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'paqvilo-pack-data-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const definition = files ?? [
    {
      file: 'data.json',
      tables: { item: { path: ['records'], idColumn: 'itemid' } },
      newTablesPath: ['newTables'],
      schemaPath: ['schema'],
    },
  ];
  for (const file of definition)
    await fs.writeFile(
      path.join(directory, file.file),
      JSON.stringify(
        Array.isArray(data)
          ? data
          : {
              records: [{ itemid: id, name: 'Original', sibling: 'retained' }],
              schema: {},
              newTables: {},
              unrelated: { keep: true },
              ...data,
            },
        null,
        2,
      ),
    );
  const packModule = path.join(directory, 'pack.mjs');
  await fs.writeFile(path.join(directory, 'data-files.json'), JSON.stringify(definition));
  await fs.writeFile(
    packModule,
    `import dataFiles from './data-files.json' with { type: 'json' }; export default {id:'invented',name:'Invented',description:'Invented fixture',matches:()=>true,presets:()=>({}),dataFiles};`,
  );
  const pack = await loadPack(packModule),
    stateFile = path.join(directory, '.runtime', 'state.json');
  const open = async () => {
    const storageAdapter = await createSimulationPersistence({ settings: { level }, packs: [pack], stateFile, io });
    const store = await new DataStore({ file: stateFile, state: seed, storageAdapter }).init();
    storageAdapter.activate(store.state);
    return store;
  };
  return {
    directory,
    stateFile,
    packModule,
    pack,
    open,
    store: await open(),
    dataFile: path.join(directory, definition[0].file),
  };
}

test('checkpoint reads are detached without a second whole-state copy, while caller seeds stay isolated', async (t) => {
  const { directory, pack } = await workspace(t, 'dry-run');
  const stateFile = path.join(directory, 'checkpoint.json');
  const seed = initial();
  const load = async (level) => {
    const adapter = await createSimulationPersistence({ settings: { level }, stateFile, packs: [pack] });
    return adapter.load(seed);
  };
  const first = await load('simulation');
  first.settings.permissionMode = 'enforce';
  assert.equal(seed.settings.permissionMode, 'permissive');
  assert.deepEqual(seed.tables.item, []);
  await fs.writeFile(stateFile, JSON.stringify({ ...seed, settings: { saved: { value: 'Original' } } }));
  const memory = await load('dry-run');
  memory.settings.permissionMode = 'enforce';
  assert.equal(seed.settings.permissionMode, 'permissive');

  const copies = t.mock.method(globalThis, 'structuredClone');
  const restored = await load('simulation');
  restored.settings.saved.value = 'Changed';
  restored.tables.item[0].name = 'Changed';
  const next = await load('simulation');
  assert.equal(next.settings.saved.value, 'Original');
  assert.equal(next.tables.item[0].name, 'Original');
  assert.equal(copies.mock.calls.filter(({ arguments: [value] }) => value?.settings?.saved).length, 0);
});

test('simulation compares against the checkpoint it loaded, even if the file changes immediately after parsing', async (t) => {
  const { directory } = await workspace(t, 'dry-run');
  const stateFile = path.join(directory, 'checkpoint.json');
  const external = JSON.stringify({ ...initial(), settings: { saved: 'external' } });
  const load = StateStorage.prototype.load;
  t.mock.method(StateStorage.prototype, 'load', async function (options) {
    const state = await load.call(this, options);
    if (this.file === stateFile) await fs.writeFile(stateFile, external);
    return state;
  });
  for (const journalThresholdBytes of [0, 1024 * 1024]) {
    await fs.rm(stateFile, { force: true });
    await new StateStorage(stateFile, { journalThresholdBytes }).prepareCheckpoint(stateFile, initial());
    const adapter = await createSimulationPersistence({ settings: { level: 'simulation' }, stateFile });
    const restored = await adapter.load(initial());
    assert.equal(restored.settings.permissionMode, 'permissive');
    adapter.activate(restored);
    restored.settings.saved = 'stale write';
    await assert.rejects(adapter.save(restored), { code: 'PackDataConflict' });
    assert.equal(await fs.readFile(stateFile, 'utf8'), external);
  }
  // A recovered journal needs its tail read separately. Refuse the replacement before returning that state.
  await fs.rm(stateFile);
  await new StateStorage(stateFile, { journalThresholdBytes: 0 }).prepareCheckpoint(stateFile, initial());
  await fs.appendFile(stateFile, '{"op":"begin"}\n{"op":');
  const adapter = await createSimulationPersistence({ settings: { level: 'simulation' }, stateFile });
  await assert.rejects(adapter.load(initial()), { code: 'StateConflict' });
  assert.equal(await fs.readFile(stateFile, 'utf8'), external);
});

test('simulation can save a recovered journal using the exact file digest including its incomplete tail', async (t) => {
  const { directory } = await workspace(t, 'dry-run');
  const stateFile = path.join(directory, 'checkpoint.json');
  await new StateStorage(stateFile, { journalThresholdBytes: 0 }).prepareCheckpoint(stateFile, initial());
  await fs.appendFile(stateFile, '{"op":"begin"}\n{"op":');
  const adapter = await createSimulationPersistence({ settings: { level: 'simulation' }, stateFile });
  const restored = await adapter.load(initial());
  adapter.activate(restored);
  restored.settings.saved = 'after recovery';
  await adapter.save(restored);
  assert.equal((await readStateFile(stateFile)).settings.saved, 'after recovery');
});

test('a root DATA array is replaced without cloning the discarded rows', async (t) => {
  const { store, dataFile, open } = await workspace(t, 'simulation', {
    files: [{ file: 'data.json', tables: { item: { path: [], idColumn: 'itemid' } } }],
    data: [{ itemid: id, name: 'Original' }],
  });
  const copies = t.mock.method(globalThis, 'structuredClone');
  await store.update('item', id, { name: 'Updated' });
  const discarded = copies.mock.calls.filter(
    ({ arguments: [value] }) => Array.isArray(value) && value[0]?.name === 'Original',
  );
  assert.equal(discarded.length, 0);
  copies.mock.restore();
  const saved = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(saved[0].name, 'Updated');
  assert.deepEqual((await open()).tableRows('item'), saved);
});

test('dry run edits records in memory, refuses schema, and never reads or writes a saved runtime', async (t) => {
  const { store, open, directory, dataFile, stateFile } = await workspace(t, 'dry-run');
  const readSnapshot = async () => {
    const handle = await fs.open(dataFile, 'r');
    try {
      return { bytes: await handle.readFile(), info: await handle.stat() };
    } finally {
      await handle.close();
    }
  };
  const before = await readSnapshot();
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, 'not runtime JSON; dry run must ignore it');
  await store.update('item', id, { name: 'Memory' });
  const created = await store.create('item', { name: 'New memory record' });
  await store.remove('item', created.itemid);
  assert.equal(store.tableRows('item')[0].name, 'Memory');
  assert.equal((await open()).tableRows('item')[0].name, 'Original');
  const after = await readSnapshot();
  assert.deepEqual(after.bytes, before.bytes);
  assert.equal(after.info.mtimeMs, before.info.mtimeMs);
  assert.equal(await fs.readFile(stateFile, 'utf8'), 'not runtime JSON; dry run must ignore it');
  const saved = store.snapshot();
  await assert.rejects(
    store.transact(() => {
      store.state.mappings.another = { idColumn: 'anotherid', entitySet: 'anothers' };
    }),
    { code: 'SimulationSchemaDisabled' },
  );
  assert.deepEqual(store.snapshot(), saved);
  assert.deepEqual((await fs.readdir(directory)).sort(), ['.runtime', 'data-files.json', 'data.json', 'pack.mjs']);
});

test('simulation updates the existing DATA file directly and survives a clean restart', async (t) => {
  const { store, open, dataFile, packModule } = await workspace(t, 'simulation');
  const source = await fs.readFile(packModule);
  await store.update('item', id, { name: 'Persisted' });
  const created = await store.create('item', { name: 'Second' });
  let document = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(document.records[0].name, 'Persisted');
  assert.equal(document.records[0].sibling, 'retained');
  assert.deepEqual(document.unrelated, { keep: true });
  assert.deepEqual(document.schema, {});
  assert.equal(document.records[1].itemid, created.itemid);
  assert.equal((await open()).tableRows('item').length, 2);
  await store.remove('item', id);
  document = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(document.records.length, 1);
  assert.equal((await open()).tableRows('item')[0].itemid, created.itemid);
  assert.deepEqual(await fs.readFile(packModule), source);
});

test('a DATA file with a byte order mark loads and is written back without it; UTF-16 is refused by name', async (t) => {
  const { open, dataFile } = await workspace(t, 'simulation');
  const text = await fs.readFile(dataFile, 'utf8');
  await fs.writeFile(dataFile, '\uFEFF' + text);
  const store = await open();
  assert.equal(store.tableRows('item')[0].name, 'Original');
  await store.update('item', id, { name: 'Persisted' });
  assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).records[0].name, 'Persisted');
  await fs.writeFile(dataFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  await assert.rejects(open(), { message: `${dataFile} is saved as UTF-16. Save it as UTF-8.` });
});

test('simulation rejects all schema changes and undeclared business tables without partial state', async (t) => {
  const { store, dataFile } = await workspace(t, 'simulation');
  const before = await fs.readFile(dataFile),
    saved = store.snapshot();
  await assert.rejects(
    store.transact(() => {
      store.state.mappings.item.fields.extra = { type: 'text' };
    }),
    { code: 'SimulationSchemaDisabled' },
  );
  assert.deepEqual(store.snapshot(), saved);
  await assert.rejects(
    store.transact(() => {
      store.state.mappings.other = { idColumn: 'otherid', entitySet: 'others' };
      store.state.tables.other = [];
    }),
    { code: 'SimulationSchemaDisabled' },
  );
  assert.deepEqual(await fs.readFile(dataFile), before);
});

test('an undeclared plug-in secondary business write rolls back its primary record and every file', async (t) => {
  const seed = initial();
  seed.mappings.other = { idColumn: 'otherid', entitySet: 'others' };
  seed.tables.other = [];
  seed.plugins = [
    {
      entity: 'item',
      operations: ['update'],
      secondary: [{ entity: 'other', operation: 'create', set: { name: 'Secondary' } }],
    },
  ];
  const { store, dataFile } = await workspace(t, 'simulation', { seed });
  const before = store.snapshot(),
    bytes = await fs.readFile(dataFile);
  let events = 0;
  store.addCommittedEvents(() => events++);
  await assert.rejects(store.update('item', id, { name: 'Must roll back' }), { code: 'SimulationDataTargetRequired' });
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(await fs.readFile(dataFile), bytes);
  assert.equal(events, 0);
});

test('pack identity preserves elastic partition case and canonical GUID equality', async (t) => {
  const seed = initial();
  seed.mappings.item = { ...mapping, tableType: 'Elastic' };
  const { store, dataFile, open } = await workspace(t, 'simulation', { seed });
  await store.transact(() => {
    store.state.tables.item = [
      { itemid: id, partitionid: 'Region', name: 'Upper' },
      { itemid: id.toUpperCase(), partitionid: 'region', name: 'Lower' },
    ];
  });
  const restarted = await open();
  assert.equal(restarted.tableRows('item').length, 2);
  await restarted.transact(() => {
    restarted.state.tables.item[1].name = 'One changed partition';
  });
  assert.equal(restarted.storageAdapter.report(restarted.state).dirtyRecords, 1);
  assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).records[1].name, 'One changed partition');
  const snapshot = restarted.snapshot();
  await assert.rejects(
    restarted.transact(() => {
      restarted.state.tables.item.push({ itemid: `{${id}}`, partitionid: 'Region', name: 'Duplicate' });
    }),
    /duplicate record identity/,
  );
  assert.deepEqual(restarted.snapshot(), snapshot);
});

test('deep simulation stores normalized schema and new-table records in declared existing DATA', async (t) => {
  const { store, open, dataFile } = await workspace(t, 'deep');
  await store.transact(() => {
    store.state.mappings.extra = { entitySet: 'extras', idColumn: 'extraid', fields: { name: { type: 'text' } } };
    store.state.tables.extra = [{ extraid: id, name: 'Added table' }];
    store.state.dataverse ??= {};
    store.state.dataverse.passwords = { private: 'hashed-only-private-runtime' };
  });
  const document = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(document.schema.mappings.extra.idColumn, 'extraid');
  assert.equal(document.newTables.extra[0].name, 'Added table');
  assert.ok(!JSON.stringify(document).includes('hashed-only-private-runtime'));
  let restarted = await open();
  assert.equal(restarted.tableRows('extra')[0].extraid, id);
  await store.transact(() => {
    delete store.state.mappings.extra;
    delete store.state.tables.extra;
  });
  restarted = await open();
  assert.equal(restarted.state.mappings.extra, undefined);
  assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).newTables.extra, undefined);
});

test('valid pack schema mappings merge over the boot mappings', async (t) => {
  const { dataFile, open } = await workspace(t, 'deep');
  const document = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  document.schema = { mappings: { extra: { entitySet: 'extras', idColumn: 'extraid', fields: {} } } };
  await fs.writeFile(dataFile, JSON.stringify(document));
  const restarted = await open();
  assert.equal(restarted.state.mappings.extra.idColumn, 'extraid');
  assert.equal(restarted.state.mappings.item.idColumn, 'itemid');
  assert.equal(Object.getPrototypeOf(restarted.state.mappings), Object.prototype);
});

// @test-kind security: a pack schema naming a prototype key or a non-identifier table must never change the runtime mappings.
test('unsafe pack schema table names are refused before any mapping or record loads', async (t) => {
  const { dataFile, open } = await workspace(t, 'deep');
  const entry = '{"entitySet":"ghosts","idColumn":"ghostid"}';
  const unsafeSchemas = [
    `{"mappings":{"__proto__":${entry}}}`,
    `{"mappings":{"constructor":${entry}}}`,
    `{"mappings":{"prototype":${entry}}}`,
    `{"mappings":{"not-simple":${entry}}}`,
    '{"schemaRecords":{"__proto__":[]}}',
  ];
  const document = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  for (const text of unsafeSchemas) {
    document.schema = JSON.parse(text);
    await fs.writeFile(dataFile, JSON.stringify(document));
    await assert.rejects(open(), { code: 'InvalidPackData' });
  }
});

test('external edits fail CAS and preserve the external file, runtime memory and committed events', async (t) => {
  const { store, dataFile } = await workspace(t, 'simulation');
  let events = 0;
  store.addCommittedEvents(() => events++);
  const saved = store.snapshot();
  const external = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  external.unrelated.external = true;
  await fs.writeFile(dataFile, JSON.stringify(external));
  await assert.rejects(store.update('item', id, { name: 'Lost update' }), { code: 'PackDataConflict' });
  assert.deepEqual(store.snapshot(), saved);
  assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')), external);
  assert.equal(events, 0);
});

test('custom API operation definitions require deep simulation and survive from declared schema DATA', async (t) => {
  for (const level of ['dry-run', 'simulation', 'deep']) {
    const { store, dataFile, stateFile, open } = await workspace(t, level);
    const before = store.snapshot(),
      bytes = await fs.readFile(dataFile);
    const change = () =>
      store.transact(() => {
        store.state.tables.customapi = [{ customapiid: id, uniquename: 'invented_Operation' }];
        store.state.tables.customapirequestparameter = [
          { customapirequestparameterid: id, customapiid: id, uniquename: 'Input', type: 10 },
        ];
        store.state.tables.customapiresponseproperty = [
          { customapiresponsepropertyid: id, customapiid: id, uniquename: 'Result', type: 10 },
        ];
      });
    assert.equal(store.storageAdapter.recordCapabilities('customapi').create, level === 'deep');
    if (level !== 'deep') {
      await assert.rejects(change(), { code: 'SimulationSchemaDisabled' });
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(await fs.readFile(dataFile), bytes);
    } else {
      await change();
      const schema = JSON.parse(await fs.readFile(dataFile, 'utf8')).schema;
      assert.equal(schema.schemaRecords.customapi[0].uniquename, 'invented_Operation');
      await fs.rm(stateFile);
      const restarted = await open();
      for (const table of ['customapi', 'customapirequestparameter', 'customapiresponseproperty'])
        assert.deepEqual(restarted.state.tables[table], store.state.tables[table]);
    }
  }
});

test('late publication failure rolls back every pack file and memory, and a retry works', async (t) => {
  let publications = 0,
    failOnce = true;
  const io = {
    ...fs,
    rename: async (...args) => {
      if (failOnce && ++publications === 2) {
        failOnce = false;
        throw Object.assign(new Error('Invented I/O failure'), { code: 'EIO' });
      }
      return fs.rename(...args);
    },
  };
  const files = [
    { file: 'first.json', tables: { item: { path: ['records'], idColumn: 'itemid' } } },
    { file: 'second.json', tables: { copy: { path: ['records'], idColumn: 'itemid' } } },
  ];
  const seed = initial();
  seed.mappings.copy = { ...mapping, entitySet: 'copies' };
  seed.tables.copy = [];
  const { store, directory, dataFile, open } = await workspace(t, 'simulation', { io, files, seed });
  const second = path.join(directory, 'second.json'),
    before = [await fs.readFile(dataFile), await fs.readFile(second)],
    snapshot = store.snapshot();
  const change = () =>
    store.transact(() => {
      store.state.tables.item[0].name = 'First write';
      store.state.tables.copy[0].name = 'Second write';
    });
  await assert.rejects(change(), /Invented I\/O failure/);
  assert.deepEqual(store.snapshot(), snapshot);
  assert.deepEqual([await fs.readFile(dataFile), await fs.readFile(second)], before);
  await change();
  assert.equal((await open()).tableRows('copy')[0].name, 'Second write');
  assert.ok(!(await fs.readdir(directory)).some((name) => /\.paqvilo-.*\.(bak|tmp)$/.test(name)));
});

// @test-kind security: credentials persist only in private state, never in the business data target
test('credentials and organization control-plane rows persist privately without a business DATA target', async (t) => {
  const seed = initial();
  seed.mappings.systemuser = { idColumn: 'systemuserid', entitySet: 'systemusers' };
  seed.tables.systemuser = [];
  const { store, dataFile, stateFile } = await workspace(t, 'simulation', { seed });
  await store.transact(() => {
    store.state.tables.systemuser.push({ systemuserid: id, fullname: 'Invented Staff' });
    store.state.dataverse ??= {};
    store.state.dataverse.passwords = { [id]: { hash: 'private-invented-hash' } };
  });
  assert.ok(!(await fs.readFile(dataFile, 'utf8')).includes('private-invented-hash'));
  assert.ok((await fs.readFile(stateFile, 'utf8')).includes('private-invented-hash'));
});

test('failed persistence never retains elastic writes or independent plug-in writes in memory', async () => {
  for (const isolated of [false, true])
    for (const failOperation of [false, true]) {
      let saves = 0,
        events = 0;
      const state = initial();
      state.mappings.item.tableType = 'Elastic';
      state.tables.item = [{ itemid: id, name: 'Before', partitionid: 'invented' }];
      const store = await new DataStore({
        state,
        storageAdapter: {
          load: (value) => value,
          save() {
            saves++;
            throw Object.assign(new Error('Invented save failure'), { code: 'EIO' });
          },
        },
      }).init();
      const before = store.snapshot(),
        revision = store.revision;
      store.addCommittedEvents(() => events++);
      await assert.rejects(
        store.transact(
          () => {
            const row = store.state.tables.item[0];
            row.name = 'Must roll back';
            store.recordCommittedEvent('item', 'update', row, ['name']);
            store.checkpointElastic({ ...store.state.mappings.item, logicalName: 'item', tableType: 'Elastic' }, row);
            if (failOperation) throw new Error('Invented PostOperation rejection');
          },
          { isolated },
        ),
        { code: 'EIO', persistenceFailure: true },
      );
      assert.equal(saves, 1);
      assert.deepEqual(store.snapshot(), before, `isolated=${isolated}, PostOperation=${failOperation}`);
      assert.equal(store.revision, revision);
      await store.flushCommittedEvents();
      assert.equal(events, 0);
    }
  const store = await new DataStore({
    state: initial(),
    storageAdapter: {
      load: (value) => value,
      save() {
        throw new Error('Invented independent save failure');
      },
    },
  }).init();
  const before = store.snapshot();
  await assert.rejects(
    store.transact(() => {
      store.sdkMutation(() => {
        store.state.tables.item.push({ itemid: id, name: 'Independent' });
      });
      throw new Error('Outer rejection');
    }),
    /Invented independent save failure/,
  );
  assert.deepEqual(store.snapshot(), before);
});

// @test-kind security: a pack data manifest cannot name executable locations or paths outside its root
test('pack DATA manifest rejects executable locations, path escapes, overlap and duplicate ownership', async (t) => {
  const base = {
    id: 'invented',
    name: 'Invented',
    description: 'Invented fixture',
    matches: () => true,
    presets: () => ({}),
  };
  for (const file of ['pack.mjs', '../data.json', 'C:/data.json', '.paqvilo/state.json'])
    assert.throws(
      () => validatePack({ ...base, dataFiles: [{ file, tables: { item: { path: [], idColumn: 'itemid' } } }] }),
      /dataFiles\[0\]\.file must name an existing relative JSON data file inside the pack/,
      file,
    );
  assert.throws(
    () =>
      validatePack({
        ...base,
        dataFiles: [
          { file: 'data.json', tables: { item: { path: ['schema'], idColumn: 'itemid' } }, schemaPath: ['schema'] },
        ],
      }),
    /data and schema locations must not overlap/,
  );
  assert.throws(() => simulationSettings({ level: 'unknown' }), /level: dry-run, simulation, deep/);
  const { pack, packModule, directory, stateFile } = await workspace(t, 'simulation');
  const persistence = (packs) => createSimulationPersistence({ settings: { level: 'deep' }, packs, stateFile });
  await assert.rejects(persistence([pack, { ...pack }]), /has no explicit module directory/);
  await assert.rejects(
    persistence([pack, await loadPack(packModule)]),
    /Each pack data file must have exactly one descriptor/,
  );
  const other = path.join(directory, 'other');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'data.json'), JSON.stringify({ records: [] }));
  await fs.writeFile(
    path.join(other, 'pack.mjs'),
    "export default {id:'invented-other',name:'Other',description:'Invented fixture',matches:()=>true,presets:()=>({}),dataFiles:[{file:'data.json',tables:{item:{path:['records'],idColumn:'itemid'}}}]};",
  );
  await assert.rejects(
    persistence([pack, await loadPack(path.join(other, 'pack.mjs'))]),
    /Table item has more than one pack data owner/,
  );
});

test('a queued writer cannot borrow a paused source publication to bypass schema policy', async (t) => {
  const { store, dataFile } = await workspace(t, 'dry-run');
  let release, entered;
  const paused = new Promise((resolve) => {
      release = resolve;
    }),
    started = new Promise((resolve) => {
      entered = resolve;
    });
  const blocker = store.transact(
    async () => {
      entered();
      await paused;
    },
    { skipSaveIfUnchanged: true },
  );
  await started;
  const forbidden = assert.rejects(
    store.transact(() => {
      store.state.mappings.item.fields.fromUnrelatedWriter = { type: 'text' };
    }),
    { code: 'SimulationSchemaDisabled' },
  );
  const source = store.storageAdapter.bootstrap(
    () =>
      store.transact(() => {
        store.state.mappings.item.fields.fromSelectedSolution = { type: 'text' };
      }),
    () => store.state,
  );
  release();
  await blocker;
  await forbidden;
  await source;
  assert.equal(store.state.mappings.item.fields.fromUnrelatedWriter, undefined);
  assert.deepEqual(store.state.mappings.item.fields.fromSelectedSolution, { type: 'text' });
  await store.update('item', id, { name: 'Ordinary record edit remains allowed' });
  assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).records[0].name, 'Original');
});

test('a rejected source publication cannot poison the schema baseline before its outer transaction rolls back', async (t) => {
  const { store } = await workspace(t, 'simulation');
  const before = store.snapshot();
  await assert.rejects(
    store.transact(
      () =>
        store.storageAdapter.bootstrap(
          () => {
            store.state.mappings.item.fields.failedSource = { type: 'text' };
            throw new Error('Source validation failed');
          },
          () => store.state,
        ),
      { isolated: true },
    ),
    /Source validation failed/,
  );
  assert.deepEqual(store.snapshot(), before);
  await store.update('item', id, { name: 'Allowed after rollback' });
  assert.equal(store.tableRows('item')[0].name, 'Allowed after rollback');
});

test('continuations scheduled by a completed source publication no longer bypass policy', async (t) => {
  const { store } = await workspace(t, 'dry-run');
  let release, later;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  await store.storageAdapter.bootstrap(
    () => {
      later = wait.then(() =>
        store.transact(() => {
          store.state.mappings.item.fields.late = { type: 'text' };
        }),
      );
    },
    () => store.state,
  );
  const rejected = assert.rejects(later, { code: 'SimulationSchemaDisabled' });
  release();
  await rejected;
  assert.equal(store.state.mappings.item.fields.late, undefined);
});

// The mappings of the local services come before the others, as in a composed organization.
const withServiceTables = () => {
  const seed = initial();
  const service = (name) => [name, { idColumn: `${name}id`, fields: {} }];
  seed.mappings = {
    ...Object.fromEntries([service(QUEUE_MESSAGE_TABLE), service(QUEUE_RULE_TABLE)]),
    ...seed.mappings,
  };
  return seed;
};
const second = '22222222-2222-4222-8222-222222222222';
/** A transaction that renames the record and waits, as for the service that its step calls, while `beside` runs. */
async function besideWaitingWrite(store, beside, after = () => {}) {
  const waiting = Promise.withResolvers(),
    release = Promise.withResolvers();
  const run = store.transact(
    async () => {
      store.mutateRow('item', store.tableRows('item'), 0, { name: 'Waiting' });
      store.isolatePluginTransaction();
      waiting.resolve();
      await release.promise;
      after();
    },
    { incremental: true },
  );
  run.catch(() => {});
  await waiting.promise;
  try {
    await beside();
  } finally {
    release.resolve();
  }
  return run;
}
const besides = {
  'a record write': (store) =>
    store.tryPluginCallback(() =>
      store.insertRow('item', store.tableRows('item'), { itemid: second, name: 'From the service' }),
    ),
  'a write of a local service': (store) =>
    store.serviceTransact(() => {
      store.state.simulator ??= {};
      store.state.simulator.azureTables = { jobs: {} };
    }),
};
const withoutSchema = [{ file: 'data.json', tables: { item: { path: ['records'], idColumn: 'itemid' } } }];
for (const [title, level, files] of [
  ['dry run', 'dry-run'],
  ['simulation', 'simulation'],
  ['deep simulation without a schema location', 'deep', withoutSchema],
  ['deep simulation', 'deep'],
])
  for (const [what, beside] of Object.entries(besides))
    test(`${title}: ${what} beside a waiting write changes no schema`, async (t) => {
      const work = await workspace(t, level, { files, seed: withServiceTables() });
      const { store } = work;
      const before = [JSON.stringify(store.state.mappings), globalMetadataVersion(store)];
      await besideWaitingWrite(store, () => beside(store));
      const added = what === 'a record write' ? ['From the service'] : [];
      const names = (rows) => rows.map((row) => row.name);
      assert.deepEqual(names(store.tableRows('item')), ['Waiting', ...added]);
      assert.deepEqual([JSON.stringify(store.state.mappings), globalMetadataVersion(store)], before);
      const data = JSON.parse(await fs.readFile(work.dataFile, 'utf8'));
      assert.deepEqual(data.schema, {}, 'no schema was written');
      assert.deepEqual(names(data.records), level === 'dry-run' ? ['Original'] : ['Waiting', ...added]);
    });

test('a schema change beside a waiting write or in it is refused in dry run, also in a nested value only', async (t) => {
  const { store } = await workspace(t, 'dry-run', { seed: withServiceTables() });
  const refused = { code: 'SimulationSchemaDisabled', status: 403 };
  const type = () => store.state.mappings.item.fields.name.type;
  const change = () => {
    store.state.mappings.item.fields.name.type = 'memo';
  };
  await besideWaitingWrite(store, () => assert.rejects(store.tryPluginCallback(change), refused));
  assert.deepEqual([store.tableRows('item')[0].name, type()], ['Waiting', 'text']);
  await store.transact(() => store.mutateRow('item', store.tableRows('item'), 0, { name: 'Original' }));
  for (const beside of Object.values(besides)) {
    await assert.rejects(
      besideWaitingWrite(store, () => beside(store), change),
      refused,
    );
    assert.deepEqual([store.tableRows('item')[0].name, type()], ['Original', 'text']);
  }
});

test('a replacement whose schema only has another order of members is no schema change', async (t) => {
  const { store } = await workspace(t, 'dry-run', { seed: withServiceTables() });
  const reversed = (value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([name, member]) => [name, reversed(member)]),
        )
      : value;
  const next = store.snapshot();
  next.mappings = reversed(next.mappings);
  await store.replaceState(next);
  assert.equal(Object.keys(store.state.mappings)[0], 'item');
  const changed = store.snapshot();
  changed.mappings.item.fields.name.type = 'memo';
  await assert.rejects(store.replaceState(changed), { code: 'SimulationSchemaDisabled', status: 403 });
});

test('reapplying unchanged operation definitions preserves legacy and stored versions without permitting schema edits', async (t) => {
  const seed = initial();
  seed.rowVersion = 41;
  const definitions = {
    customapi: [{ customapiid: id, uniquename: 'invented_Operation', versionnumber: 40 }],
    customapirequestparameter: [{ customapirequestparameterid: id, customapiid: id, type: 10 }],
    customapiresponseproperty: [{ customapiresponsepropertyid: id, customapiid: id, type: 10, versionnumber: 41 }],
  };
  Object.assign(seed.tables, structuredClone(definitions));
  const files = [{ file: 'data.json', tables: { item: { path: ['records'], idColumn: 'itemid' } } }];
  const { store, open } = await workspace(t, 'simulation', { seed, files });
  const apply = (tables) => store.applyPreset('same', { generatedPresets: { same: { tables } } });
  const submitted = structuredClone(definitions);
  submitted.customapi[0] = { uniquename: 'invented_Operation', customapiid: id };
  submitted.customapirequestparameter[0] = { type: 10, customapiid: id, customapirequestparameterid: id };
  submitted.customapiresponseproperty[0].versionnumber = null;
  await apply(submitted);
  await store.transact(() => {
    for (const table of Object.keys(definitions)) {
      const row = store.state.tables[table][0];
      store.state.tables[table][0] = Object.fromEntries(Object.entries(row).reverse());
    }
  });
  assert.equal(store.storageAdapter.report(store.state).dirtyRecords, 0);
  const reopened = await open();
  for (const [table, rows] of Object.entries(definitions)) {
    assert.deepEqual(store.state.tables[table], rows);
    assert.deepEqual(reopened.state.tables[table], rows);
    const changed = structuredClone(submitted);
    changed[table][0].name = 'Changed';
    await assert.rejects(apply(changed), { code: 'SimulationSchemaDisabled' });
  }
});

for (const table of ['flowrun', 'x_measurement'])
  test(`partial DATA schema keeps partition identity for ${table} on load, write and restart`, async (t) => {
    const fixed = table === 'flowrun';
    const idColumn = `${table}id`;
    const partial = { entitySet: table + 's', idColumn, nameColumn: 'name', fields: { name: { type: 'text' } } };
    if (!fixed) partial.dataverseMetadata = { TableType: 'Elastic' };
    const schema = { mappings: { [table]: partial } };
    const rows = ['West', 'west'].map((partitionid) => ({ [idColumn]: id, partitionid, name: partitionid }));
    const location = fixed
      ? { tables: { [table]: { path: ['records'], idColumn } } }
      : { newTablesPath: ['newTables'] };
    const files = [{ file: 'data.json', schemaPath: ['schema'], ...location }];
    const data = fixed ? { schema, records: rows } : { schema, newTables: { [table]: rows } };
    const { store, open, dataFile } = await workspace(t, 'simulation', { files, data });
    assert.equal(store.resolveMapping(table).tableType, 'Elastic');
    assert.deepEqual(
      store.state.tables[table].map((row) => row.versionnumber),
      [1, 2],
    );
    await store.update(table, id, { name: 'changed' }, { admin: true }, { partitionId: 'west' });
    assert.equal(store.storageAdapter.report(store.state).dirtyRecords, 1);
    const saved = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.deepEqual(saved.schema, schema);
    const records = fixed ? saved.records : saved.newTables[table];
    assert.deepEqual(
      records.map((row) => [row.name, row.versionnumber]),
      [
        ['West', 1],
        ['changed', 3],
      ],
    );
    // A file without versions reuses the previous versions by partition even after the rows move.
    records.reverse();
    for (const row of records) delete row.versionnumber;
    await fs.writeFile(dataFile, JSON.stringify(saved));
    const restarted = await open();
    assert.deepEqual(
      restarted.state.tables[table].map((row) => row.versionnumber),
      [3, 1],
    );
    saved.schema.mappings[table].tableType = 'Standard';
    await fs.writeFile(dataFile, JSON.stringify(saved));
    await assert.rejects(open(), /duplicate record identity/);
  });

test('declared DATA can load partitions before the organization seeds its standard mappings', async (t) => {
  const files = [{ file: 'data.json', tables: { flowrun: { path: ['records'], idColumn: 'flowrunid' } } }];
  const records = ['West', 'west'].map((partitionid) => ({ flowrunid: id, partitionid }));
  records.push({ flowrunid: '22222222-2222-4222-8222-222222222222', partitionid: 'West' });
  const { store, open } = await workspace(t, 'simulation', { files, data: { records } });
  assert.equal(store.state.tables.flowrun.length, 3);
  await store.update('flowrun', id, { name: 'changed' }, { admin: true }, { partitionId: 'west' });
  assert.equal(store.storageAdapter.report(store.state).dirtyRecords, 1);
  assert.deepEqual(
    (await open()).state.tables.flowrun.map((row) => row.name),
    [undefined, 'changed', undefined],
  );
});

test('another version of an unchanged row is no edit, in a table without a DATA file and in an operation definition', async (t) => {
  const seed = {
    mappings: { item: { entitySet: 'items', idColumn: 'itemid' }, other: { entitySet: 'others', idColumn: 'otherid' } },
    tables: {
      other: [{ otherid: id, name: 'Same', versionnumber: 7 }],
      customapi: [{ customapiid: id, uniquename: 'invented_Operation', versionnumber: 8 }],
    },
  };
  const files = [{ file: 'data.json', tables: { item: { path: ['records'], idColumn: 'itemid' } } }];
  const { store, open } = await workspace(t, 'simulation', { seed, files });
  const write = (table, values) =>
    store.transact(() =>
      store.mutateRow(table, store.state.tables[table], 0, { ...store.state.tables[table][0], ...values }),
    );
  await write('other', { versionnumber: 20 });
  await write('customapi', { versionnumber: 21 });
  assert.equal(store.storageAdapter.report(store.state).dirtyRecords, 0);
  const { tables } = (await open()).state;
  assert.deepEqual([tables.other[0].versionnumber, tables.customapi[0].versionnumber], [20, 21]);
  await assert.rejects(write('other', { name: 'Changed' }), { code: 'SimulationDataTargetRequired' });
  await assert.rejects(write('customapi', { name: 'Changed' }), { code: 'SimulationSchemaDisabled' });
});
