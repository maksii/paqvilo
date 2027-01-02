// @test-kind contract: Paqvilo's own start (docs/state-storage.md): what a restart on unchanged sources writes to the state file
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { nextRowVersion } from '../lib/dataverse-changes.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { contoso, packStateFixture, rule } from './fixtures/pack-state.mjs';
import { generatedProject, persistence, settled } from './support/generated-project.mjs';

/** The content and the time of the last write, both of one open file. */
async function written(file) {
  const opened = await fs.open(file);
  try {
    return { bytes: await opened.readFile(), mtimeNs: (await opened.stat({ bigint: true })).mtimeNs };
  } finally {
    await opened.close();
  }
}

for (const host of ['startPortal', 'startStandalone'])
  test(`${host}: restarts without source changes write nothing to the state file`, async (t) => {
    const app = await generatedProject(t);
    // An activated custom process action is a message: its rows follow the workflow seed at every start.
    await fs.writeFile(
      path.join(app.solutionRoot, 'Workflows/InventedAction.xaml.data.xml'),
      '<Workflow WorkflowId="{c0c0c0c0-0000-4000-8500-000000000001}" Name="Invented action"><Type>1</Type><Category>3</Category><Mode>1</Mode><UniqueName>InventedAction</UniqueName><PrimaryEntity>none</PrimaryEntity><StateCode>1</StateCode></Workflow>',
    );
    const first = await app[host]();
    assert.ok(first.store.state.tables.sdkmessage.some((row) => row.name === 'x_InventedAction'));
    await settled(first);
    const { bytes, mtimeNs } = await written(app.stateFile);
    for (let restart = 1; restart <= 2; restart++) {
      const runtime = await app[host]();
      assert.ok(runtime.store.state.tables.systemform.length > 0);
      await settled(runtime);
      const now = await written(app.stateFile);
      assert.ok(bytes.equals(now.bytes), `restart ${restart} appended to the file`);
      assert.equal(now.mtimeNs, mtimeNs);
    }
  });

test('a restart copies no row of a table the start does not write', async (t) => {
  const app = await generatedProject(t);
  const first = await app.startPortal();
  await first.store.transact(
    () => {
      for (let index = 0; index < 500; index++)
        first.store.insertRow('x_item1', first.store.tableRows('x_item1'), {
          x_item1id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          x_name: `Row ${index}`,
          versionnumber: nextRowVersion(first.store),
        });
    },
    { incremental: true },
  );
  await settled(first);
  const bytes = (await fs.stat(app.stateFile)).size,
    copied = [];
  t.mock.method(DataStore.prototype, 'countBackupCopy', (kind, value) => {
    if (Array.isArray(value) && value[0]?.x_item1id) copied.push(value.length);
  });
  const second = await app.startPortal();
  assert.equal(second.store.state.tables.x_item1.length, 500);
  await settled(second);
  assert.deepEqual(copied, []);
  assert.equal((await fs.stat(app.stateFile)).size, bytes);
});

test('a save of an isolated transaction or a replaced state during a start is what the next stage is compared with', async (t) => {
  const { root } = await packStateFixture(t);
  const add = (store, id) => store.state.tables.a.push({ aid: id });
  const second = {
    plain: (store) => store.transact(() => add(store, '2')),
    isolated: (store) => store.transact(() => add(store, '2'), { isolated: true }),
    replaced: (store) =>
      store.initialize(() => {
        const { state } = store;
        store.state = { ...state, tables: { ...state.tables, a: [...state.tables.a, { aid: '2' }] } };
      }),
  };
  for (const [name, write] of Object.entries(second)) {
    const file = path.join(root, `${name}.json`);
    const open = async (unpublished) => {
      const store = new DataStore({ state: { tables: { a: [] } }, file, unpublished, persistence });
      t.after(() => store.close());
      return store.init();
    };
    const first = await open(true);
    await first.initialize(() => add(first, '0'));
    first.completeInitialization();
    await first.stopCompaction();

    const restarted = await open(true);
    await restarted.initialize(() => add(restarted, '1'));
    await write(restarted);
    await restarted.initialize(() => add(restarted, '3'));
    restarted.completeInitialization();
    await restarted.stopCompaction();
    const rows = (state) => state.tables.a.map((row) => row.aid);
    assert.deepEqual(rows(restarted.state), ['0', '1', '2', '3'], name);
    assert.deepEqual(rows((await open(false)).state), ['0', '1', '2', '3'], `${name}: the file holds the live rows`);
  }
});

test('findings about the sources are reported at every start and are not part of the state file', async (t) => {
  const app = await generatedProject(t);
  await fs.writeFile(
    path.join(app.portal, 'sitesetting.yml'),
    '- adx_sitesettingid: s1\n  adx_name: Webapi/x_missing/enabled\n  adx_value: true\n',
  );
  const finding = async (runtime) => {
    const { diagnostics } = await (await fetch(`${runtime.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((item) => item.code === 'TABLE_METADATA_MISSING' && item.entity === 'x_missing').length;
  };
  const first = await app.startPortal();
  assert.equal(await finding(first), 1);
  assert.equal(first.store.state.simulator.importDiagnostics.length, 1);
  await settled(first);
  assert.deepEqual((await readStateFile(app.stateFile)).simulator.importDiagnostics, []);

  // A state that a person wrote can hold findings.
  const older = await new DataStore({ file: app.stateFile, persistence }).init();
  older.close();
  const state = await readStateFile(app.stateFile);
  state.simulator.importDiagnostics = [{ code: 'INVENTED_STALE_FINDING', message: 'An earlier source had this.' }];
  await fs.writeFile(app.stateFile, JSON.stringify(state));
  const second = await app.startPortal();
  assert.equal(await finding(second), 1);
  assert.deepEqual(
    second.store.state.simulator.importDiagnostics.map((item) => item.code),
    ['TABLE_METADATA_MISSING'],
  );
  await second.store.transact(() => (second.store.state.settings.invented = 1));
  await settled(second);
  assert.ok(!(await fs.readFile(app.stateFile, 'utf8')).includes('INVENTED_STALE_FINDING'));

  await fs.writeFile(path.join(app.portal, 'sitesetting.yml'), '[]\n');
  const third = await app.startPortal();
  assert.equal(await finding(third), 0, 'a corrected source leaves no finding behind');
  await settled(third);
});

test('a restart writes nothing for unchanged pack rules, and only the difference when the pack changed them', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const title = (value) => contoso({ rules: [rule('title', value), rule('other', 'kept')] });
  const first = await start(title('one'), { persistence });
  await first.store.transact(
    () => {
      for (let index = 0; index < 500; index++)
        first.store.insertRow('contact', first.store.tableRows('contact'), {
          contactid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          fullname: `Contact ${index} ${'x'.repeat(200)}`,
          versionnumber: nextRowVersion(first.store),
        });
    },
    { incremental: true },
  );
  await settled(first);
  const bytes = await fs.readFile(stateFile);
  await settled(await start(title('one'), { persistence }));
  assert.ok(bytes.equals(await fs.readFile(stateFile)), 'an unchanged pack writes nothing');
  await settled(await start(title('two'), { persistence }));
  const followed = await fs.readFile(stateFile);
  assert.ok(followed.subarray(0, bytes.length).equals(bytes), 'the file is appended to, not rewritten');
  assert.ok(followed.length - bytes.length < 10_000, `${followed.length - bytes.length} bytes appended`);
  const stored = await readStateFile(stateFile);
  assert.deepEqual(stored.plugins, [rule('title', 'two'), rule('other', 'kept')]);
  assert.equal(stored.tables.contact.length, 500);
  await settled(await start(title('two'), { persistence }));
  assert.ok(followed.equals(await fs.readFile(stateFile)), 'the change is written once');
});
