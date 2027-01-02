// @test-kind contract: a row that a dataset file declares is the file's, also when a preset supplies the same ID: a start and a refresh write its columns, what a project adds to the row stays, and the collision is reported, and a later dataset fills the columns that the file does not have, or is reported where it cannot (mirage/docs/hosted-data.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyStartupDatasets, refreshDataset } from '../lib/data-generation.mjs';
import { contactId, contoso, mappings, packStateFixture } from './fixtures/pack-state.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const contact = (n, fields) => ({ contactid: contactId(n), ...fields });
/** A pack whose preset has these contacts; `load` makes it one that generates its rows. */
const packOf = (rows, { generated = false } = {}) => {
  const body = () => ({ mappings, tables: { contact: structuredClone(rows) } });
  const base = { name: 'Base', description: 'Contacts' };
  return contoso({ presets: () => ({ base: generated ? { ...base, load: body } : { ...base, ...body() } }) });
};

async function fixture(t) {
  const made = await packStateFixture(t);
  const file = path.join(made.root, 'people.json');
  const write = (rows, columns) =>
    fs.writeFileSync(
      file,
      JSON.stringify({ provenance: { tables: { contact: { columns } } }, mappings, tables: { contact: rows } }),
    );
  const start = (pack, options) => made.start(pack, { datasets: [{ id: 'people', file }], ...options });
  return { ...made, write, start };
}
const rowsOf = (app) =>
  app.store
    .tableRows('contact')
    .map(({ contactid: id, fullname, jobtitle, description }) => [
      Number(id.slice(-2)),
      fullname,
      jobtitle ?? null,
      description ?? null,
    ])
    .toSorted(([a], [b]) => a - b);
const collisions = async (app) =>
  (await app.call('/diagnostics')).value.diagnostics.filter(({ code }) => code === 'DATASET_ROW_COLLISION');

for (const generated of [false, true])
  test(`a refresh writes the new value of a row that the preset has too${generated ? ' and generates' : ''}, and the state keeps it`, async (t) => {
    const { start, write } = await fixture(t);
    const pack = packOf(
      [contact(1, { fullname: 'Preset', description: 'Local note' }), contact(2, { fullname: 'Other' })],
      { generated },
    );
    write([contact(1, { fullname: 'Hosted 1' }), contact(3, { fullname: 'New' })], ['fullname']);
    const first = await start(pack);
    assert.deepEqual(rowsOf(first), [
      [1, 'Hosted 1', null, 'Local note'],
      [2, 'Other', null, null],
      [3, 'New', null, null],
    ]);
    const [found, ...more] = await collisions(first);
    assert.deepEqual(more, []);
    assert.deepEqual([found.preset, found.dataset, found.table, found.rows], ['base', 'people', 'contact', 1]);
    assert.deepEqual(found.columns, ['fullname']);
    await first.store.update('contact', contactId(3), { jobtitle: 'Added here' }, { admin: true });
    await first.close();

    write([contact(1, { fullname: 'Hosted 2' }), contact(3, { fullname: 'Newer' })], ['fullname']);
    const refreshed = await start(pack, { refreshDatasets: ['people'] });
    const expected = [
      [1, 'Hosted 2', null, 'Local note'],
      [2, 'Other', null, null],
      [3, 'Newer', 'Added here', null],
    ];
    assert.deepEqual(rowsOf(refreshed), expected);
    await refreshed.close();

    const kept = await start(pack);
    assert.deepEqual(rowsOf(kept), expected);
    assert.equal(kept.state().status.startupPreset.drift, undefined);
    assert.equal((await collisions(kept)).length, 1, 'a kept state still says it');
    await kept.close();

    // The rows are still those of the file: what it drops goes, but for the row of the preset.
    write([contact(4, { fullname: 'Last' })], ['fullname']);
    assert.deepEqual(
      rowsOf(await start(pack, { refreshDatasets: ['people'] })).map(([id]) => id),
      [1, 2, 4],
    );
  });

test('columns that only the preset has are no collision, and a column that the file drops is cleared', async (t) => {
  const { start, write } = await fixture(t);
  const pack = packOf([contact(1, { description: 'Local note' })]);
  write(
    [contact(1, { fullname: 'One' }), contact(3, { fullname: 'Three', jobtitle: 'Clerk' })],
    ['fullname', 'jobtitle'],
  );
  const first = await start(pack);
  assert.deepEqual(await collisions(first), []);
  await first.close();
  write([contact(1, { fullname: 'One' }), contact(3, { fullname: 'Three' })], ['fullname']);
  assert.deepEqual(rowsOf(await start(pack, { refreshDatasets: ['people'] })), [
    [1, 'One', null, 'Local note'],
    [3, 'Three', null, null],
  ]);
});

const stored = (app, n) => app.store.tableRows('contact').find(({ contactid: id }) => id === contactId(n));

test('a column that the file drops gives the value of the preset back, as a new version of the row', async (t) => {
  const { start, write } = await fixture(t);
  const pack = packOf([
    contact(1, { fullname: 'Preset', jobtitle: 'Preset role', description: 'Local note' }),
    contact(2, { fullname: 'Preset 2', jobtitle: 'Preset role 2' }),
  ]);
  const refresh = () => start(pack, { refreshDatasets: ['people'] });
  const clerk = { jobtitle: 'Clerk' };
  const all = [
    contact(1, { fullname: 'One', ...clerk }),
    contact(3, { fullname: 'Three', ...clerk }),
    contact(4, clerk),
  ];
  write(all, ['fullname', 'jobtitle']);
  const first = await start(pack);
  await first.store.update('contact', contactId(3), { description: 'Added here' }, { admin: true });
  const before = [1, 2, 3, 4].map((n) => ({ row: stored(first, n), ifMatch: first.store.etag(stored(first, n)) }));
  await first.close();

  write([contact(1, { fullname: 'One' }), contact(3, { fullname: 'Three' }), contact(4, clerk)], ['fullname']);
  const second = await refresh();
  assert.deepEqual(rowsOf(second), [
    [1, 'One', 'Preset role', 'Local note'],
    [2, 'Preset 2', 'Preset role 2', null],
    [3, 'Three', null, 'Added here'],
    [4, undefined, 'Clerk', null],
  ]);
  for (const [index, n] of [1, 2, 3, 4].entries()) {
    const { row, ifMatch } = before[index];
    const check = () => second.store.assertPrecondition({ logicalName: 'contact' }, stored(second, n), { ifMatch });
    if ([1, 3].includes(n)) {
      assert.ok(stored(second, n).versionnumber > row.versionnumber, `row ${n} has a new version`);
      assert.throws(check, { status: 412, code: 'PreconditionFailed' });
    } else {
      assert.equal(stored(second, n).versionnumber, row.versionnumber, `row ${n} keeps its version`);
      check();
    }
  }
  await second.close();

  // Two refreshes that write the column do not take the value of the file for the one of the preset.
  for (const jobtitle of ['Clerk', 'Senior clerk']) {
    write([contact(1, { fullname: 'One', jobtitle })], ['fullname', 'jobtitle']);
    const again = await refresh();
    assert.equal(stored(again, 1).jobtitle, jobtitle);
    await again.close();
  }
  write([], ['fullname']);
  assert.deepEqual(rowsOf(await refresh()), [
    [1, 'Preset', 'Preset role', 'Local note'],
    [2, 'Preset 2', 'Preset role 2', null],
  ]);
});

test('a file that names no columns gives a dropped column back too, and one row can drop it alone', async (t) => {
  const { start, write } = await fixture(t);
  const pack = packOf([contact(1, { jobtitle: 'Preset role' })]);
  write([contact(1, { jobtitle: 'Clerk' }), contact(3, { jobtitle: 'Clerk' }), contact(4, { jobtitle: 'Clerk' })]);
  await (await start(pack)).close();
  write([contact(1, { fullname: 'One' }), contact(3, { fullname: 'Three' }), contact(4, { jobtitle: 'Clerk' })]);
  assert.deepEqual(rowsOf(await start(pack, { refreshDatasets: ['people'] })), [
    [1, 'One', 'Preset role', null],
    [3, 'Three', null, null],
    [4, undefined, 'Clerk', null],
  ]);
});

test('a column that a later dataset replaced keeps that value when the file drops it', async (t) => {
  const { root, start, write } = await fixture(t);
  const extra = { mappings, tables: { contact: [contact(1, { jobtitle: 'Local role' })] } };
  const pack = { ...packOf([contact(1, { jobtitle: 'Preset role' })]), datasets: { extra } };
  const datasets = [
    { id: 'people', file: path.join(root, 'people.json') },
    { id: 'extra', pack: 'contoso', patchRows: true },
  ];
  write([contact(1, { fullname: 'One', jobtitle: 'Clerk' })], ['fullname', 'jobtitle']);
  await (await start(pack, { datasets })).close();
  write([contact(1, { fullname: 'One' })], ['fullname']);
  const dropped = await start(pack, { datasets, refreshDatasets: ['people'] });
  assert.deepEqual(rowsOf(dropped), [[1, 'One', 'Local role', null]]);
  await dropped.close();

  // Also when the file writes the column again: the order of the datasets decides, not that of the refreshes.
  write([contact(1, { fullname: 'One', jobtitle: 'Clerk' })], ['fullname', 'jobtitle']);
  const written = await start(pack, { datasets, refreshDatasets: ['people'] });
  assert.deepEqual(rowsOf(written), [[1, 'One', 'Local role', null]]);
  await written.close();
  write([contact(1, { fullname: 'One' })], ['fullname']);
  assert.deepEqual(rowsOf(await start(pack, { datasets, refreshDatasets: ['people'] })), [
    [1, 'One', 'Local role', null],
  ]);
});

test('a row that stays for another row loses a dropped column when the file has the row again', async (t) => {
  const { root, write } = await fixture(t);
  const item = { id: 'people', file: path.join(root, 'people.json') };
  const sources = { packs: [], library: {} };
  const state = {
    mappings: structuredClone(mappings),
    tables: { account: [], contact: [] },
    permissions: [],
    plugins: [],
  };
  const refresh = (rows, columns) => {
    write(rows, columns);
    return refreshDataset(state, item, sources);
  };
  write([contact(3, { fullname: 'Three', jobtitle: 'Clerk' })], ['fullname', 'jobtitle']);
  await applyStartupDatasets(state, [item], sources);
  state.tables.account.push({ accountid: contactId(7), name: 'Mine', primarycontactid: contactId(3) });
  assert.deepEqual((await refresh([], ['fullname'])).keptRows, [{ table: 'contact', id: contactId(3) }]);
  assert.equal(state.tables.contact[0].jobtitle, 'Clerk');
  await refresh([contact(3, { fullname: 'Three' })], ['fullname']);
  assert.deepEqual(state.tables.contact, [contact(3, { fullname: 'Three' })]);
});

test('a pack dataset with patchRows adds columns to the rows of a file, and a refresh of the file keeps them', async (t) => {
  const { root, start, write } = await fixture(t);
  const pack = {
    ...packOf([]),
    datasets: { extra: { mappings, tables: { contact: [contact(1, { jobtitle: 'Local role' })] } } },
  };
  const datasets = [
    { id: 'people', file: path.join(root, 'people.json') },
    { id: 'extra', pack: 'contoso', patchRows: true },
  ];
  write([contact(1, { fullname: 'One' })], ['fullname']);
  await (await start(pack, { datasets })).close();
  write([contact(1, { fullname: 'Two' })], ['fullname']);
  const refreshed = await start(pack, { datasets, refreshDatasets: ['people'] });
  assert.deepEqual(rowsOf(refreshed), [[1, 'Two', 'Local role', null]]);
});

const lostColumns = async (app) =>
  (await app.call('/diagnostics')).value.diagnostics.filter(({ code }) => code === 'DATASET_COLUMNS_LOST');

/** A pack whose dataset `extra` has these contacts: as data, from a function, or from one that stores them in pages. */
const extraPack = (kind, rows, preset = []) => {
  const fragment = (list = structuredClone(rows)) => ({ mappings, tables: { contact: list } });
  const made = {
    declared: fragment(),
    generated: () => fragment(),
    paged: ({ records }) => fragment(records.table(structuredClone(rows), { primaryKey: 'contactid' })),
  };
  return { ...packOf(preset), datasets: { extra: made[kind] } };
};
const extra = { id: 'extra', pack: 'contoso' };
const wideRows = () => [
  contact(1, { fullname: 'Wide 1', jobtitle: 'Role 1', description: 'Note 1' }),
  contact(2, { fullname: 'Wide 2', jobtitle: 'Role 2' }),
  contact(3, { fullname: 'Wide 3', jobtitle: 'Role 3' }),
  contact(4, { fullname: 'Wide 4' }),
];

for (const kind of ['declared', 'generated', 'paged'])
  test(`a later ${kind} dataset fills the columns that the row of a file does not have`, async (t) => {
    const { root, start, write } = await fixture(t);
    const datasets = [{ id: 'people', file: path.join(root, 'people.json') }, extra];
    const run = (rows, refreshDatasets) => start(extraPack(kind, rows), { datasets, refreshDatasets });
    // The hosted row 3 has no job title, and the file says so.
    const hosted = (fields = {}) => [
      contact(1, { fullname: 'Hosted 1', ...fields }),
      contact(2, { fullname: 'Hosted 2' }),
      contact(3, { fullname: 'Hosted 3', jobtitle: null }),
      contact(5, { fullname: 'Hosted 5' }),
    ];
    write(hosted());
    const first = await run(wideRows());
    const expected = [
      [1, 'Hosted 1', 'Role 1', 'Note 1'],
      [2, 'Hosted 2', 'Role 2', null],
      [3, 'Hosted 3', null, null],
      [4, 'Wide 4', null, null],
      [5, 'Hosted 5', null, null],
    ];
    assert.deepEqual(rowsOf(first), expected);
    assert.deepEqual(await lostColumns(first), []);
    const versions = (app) => [1, 2, 3, 4, 5].map((n) => stored(app, n)?.versionnumber);
    const before = versions(first);
    await first.close();

    const kept = await run(wideRows());
    assert.deepEqual(rowsOf(kept), expected);
    assert.deepEqual(versions(kept), before);
    await kept.close();

    // The same content again changes no row, whichever of the two is refreshed.
    for (const ids of [['extra'], ['people'], ['people', 'extra'], ['extra', 'people']]) {
      const same = await run(wideRows(), ids);
      assert.deepEqual(rowsOf(same), expected, ids.join());
      const changed = versions(same).flatMap((version, index) => (version === before[index] ? [] : [index + 1]));
      // A refresh adds the rows that are only its dataset's anew.
      assert.deepEqual(
        changed.filter((n) => n <= 3),
        [],
        ids.join(),
      );
      await same.close();
    }

    // The file takes a column over and gives it up again: the value of the other dataset returns, as a new version.
    write(hosted({ jobtitle: 'Clerk' }));
    const over = await run(wideRows(), ['people']);
    assert.deepEqual(rowsOf(over)[0], [1, 'Hosted 1', 'Clerk', 'Note 1']);
    const clerk = stored(over, 1).versionnumber;
    await over.close();
    write(hosted());
    const back = await run(wideRows(), ['people']);
    assert.deepEqual(rowsOf(back), expected);
    assert.ok(stored(back, 1).versionnumber > clerk);
    assert.deepEqual(versions(back).slice(1, 3), before.slice(1, 3));
    await back.close();
  });

test('a refresh of the dataset that filled a row changes what it filled, and nothing of the file or the project', async (t) => {
  const { root, start, write } = await fixture(t);
  const datasets = [{ id: 'people', file: path.join(root, 'people.json') }, extra];
  const run = (rows, refreshDatasets) => start(extraPack('generated', rows), { datasets, refreshDatasets });
  const names = [1, 2, 3].map((n) => contact(n, { fullname: `Hosted ${n}` }));
  write(names);
  const first = await run(wideRows().slice(0, 2));
  await first.store.update('contact', contactId(2), { description: 'Added here' }, { admin: true });
  await first.close();

  const second = await run(
    [
      contact(1, { fullname: 'Wide 1', jobtitle: 'New role' }),
      contact(2, { fullname: 'Wide 2', jobtitle: 'Role 2', description: 'Note 2' }),
      contact(3, { jobtitle: 'Role 3' }),
    ],
    ['extra'],
  );
  assert.deepEqual(rowsOf(second), [
    [1, 'Hosted 1', 'New role', null],
    [2, 'Hosted 2', 'Role 2', 'Added here'],
    [3, 'Hosted 3', 'Role 3', null],
  ]);
  await second.close();

  const dropped = await run([contact(3, { jobtitle: 'Role 3' })], ['extra']);
  assert.deepEqual(rowsOf(dropped), [
    [1, 'Hosted 1', null, null],
    [2, 'Hosted 2', null, 'Added here'],
    [3, 'Hosted 3', 'Role 3', null],
  ]);
  await dropped.close();

  // The value under a column of the file is no longer there either.
  write(names.map(({ contactid }) => ({ contactid })));
  const bare = await run([contact(3, { jobtitle: 'Role 3' })], ['people']);
  assert.deepEqual(rowsOf(bare), [
    [1, undefined, null, null],
    [2, undefined, null, 'Added here'],
    [3, undefined, 'Role 3', null],
  ]);
});

test('a row that the file drops stays as the row of the dataset that filled it, which then owns it', async (t) => {
  const { root, start, write } = await fixture(t);
  const datasets = [{ id: 'people', file: path.join(root, 'people.json') }, extra];
  const run = (rows, refreshDatasets) => start(extraPack('generated', rows), { datasets, refreshDatasets });
  write([contact(1, { fullname: 'Hosted 1', jobtitle: 'Clerk' }), contact(5, { fullname: 'Hosted 5' })]);
  await (await run(wideRows().slice(0, 2))).close();
  write([]);
  const dropped = await run(wideRows().slice(0, 2), ['people']);
  const wide = [
    [1, 'Wide 1', 'Role 1', 'Note 1'],
    [2, 'Wide 2', 'Role 2', null],
  ];
  assert.deepEqual(rowsOf(dropped), wide);
  await dropped.close();
  const refreshed = await run(wideRows().slice(0, 2), ['extra']);
  assert.deepEqual(rowsOf(refreshed), wide);
  await refreshed.close();
  assert.deepEqual(rowsOf(await run([], ['extra'])), []);
});

test('two files over the row of a later dataset: each gives back what lies under it', async (t) => {
  const { root, start, write } = await fixture(t);
  const second = path.join(root, 'second.json');
  const writeSecond = (row) => fs.writeFileSync(second, JSON.stringify({ mappings, tables: { contact: [row] } }));
  const datasets = [{ id: 'people', file: path.join(root, 'people.json') }, { id: 'second', file: second }, extra];
  const run = (refreshDatasets) => start(extraPack('declared', wideRows().slice(0, 1)), { datasets, refreshDatasets });
  write([contact(1, { fullname: 'First', jobtitle: 'First role' })]);
  writeSecond(contact(1, { jobtitle: 'Second role', description: 'Second note' }));
  const steps = [
    [() => {}, undefined, ['First', 'Second role', 'Second note']],
    [() => writeSecond(contact(1, { jobtitle: 'Second role' })), ['second'], ['First', 'Second role', 'Note 1']],
    [() => write([contact(1, { fullname: 'First' })]), ['people'], ['First', 'Second role', 'Note 1']],
    [() => writeSecond(contact(1, {})), ['second'], ['First', 'Role 1', 'Note 1']],
  ];
  for (const [change, ids, expected] of steps) {
    change();
    const app = await run(ids);
    assert.deepEqual(rowsOf(app), [[1, ...expected]]);
    await app.close();
  }
});

test('a row that a preset or another pack dataset supplied is left as it is, also when a file wrote into it', async (t) => {
  const { root, start, write } = await fixture(t);
  const pack = extraPack(
    'declared',
    [contact(1, { jobtitle: 'Extra role' }), contact(2, { description: 'Extra' })],
    [contact(1, { fullname: 'Preset' })],
  );
  pack.datasets.more = { mappings, tables: { contact: [contact(2, { jobtitle: 'More role' })] } };
  write([contact(1, { fullname: 'Hosted 1' }), contact(2, { fullname: 'Hosted 2' })]);
  const people = { id: 'people', file: path.join(root, 'people.json') };
  const app = await start(pack, { datasets: [people, { id: 'more', pack: 'contoso' }, extra] });
  assert.deepEqual(rowsOf(app), [
    [1, 'Hosted 1', null, null],
    [2, 'Hosted 2', 'More role', null],
  ]);
  assert.deepEqual(await lostColumns(app), []);
});

test('a file named after the wider dataset, or before one with patchRows, loses no column', async (t) => {
  const { root, start, write } = await fixture(t);
  const pack = extraPack('declared', [contact(1, { fullname: 'Wide', jobtitle: 'Role' })]);
  write([contact(1, { fullname: 'Hosted' })], ['fullname']);
  const people = { id: 'people', file: path.join(root, 'people.json') };
  for (const [datasets, name] of [
    [[extra, people], 'Hosted'],
    [[people, { ...extra, patchRows: true }], 'Wide'],
  ]) {
    const app = await start(pack, { datasets, presetMode: 'always' });
    assert.deepEqual(rowsOf(app), [[1, name, 'Role', null]]);
    assert.deepEqual(await lostColumns(app), []);
    await app.close();
  }
});

for (const [name, file, later, way] of [
  ['a file with patchRows: false', { patchRows: false }, {}, /or take patchRows: false from 'people'/],
  ['a temporary file', { temporary: true }, {}, /or take temporary: true from 'people'/],
  ['a file before a temporary dataset', {}, { temporary: true }, /or take temporary: true from 'extra'/],
])
  test(`${name} still hides columns, which is reported`, async (t) => {
    const { root, start, write } = await fixture(t);
    const people = { id: 'people', file: path.join(root, 'people.json') };
    const secret = [
      contact(1, { fullname: 'Wide 1', jobtitle: 'Secret role', description: 'Secret note' }),
      contact(2, { fullname: 'Wide 2', jobtitle: 'Secret role' }),
      contact(3, { fullname: 'Wide 3', jobtitle: 'Secret role' }),
      contact(4, { fullname: 'Wide 4', jobtitle: null }),
    ];
    const pack = extraPack('generated', secret);
    // Row 3 is empty on purpose, and row 4 loses nothing.
    write([1, 2, 3, 4].map((n) => contact(n, { fullname: `Hosted ${n}`, ...(n === 3 && { jobtitle: null }) })));
    const datasets = [
      { ...people, ...file },
      { ...extra, ...later },
    ];
    for (const round of ['first', 'kept']) {
      const app = await start(pack, { datasets });
      assert.deepEqual(rowsOf(app)[0], [1, 'Hosted 1', null, null]);
      const [{ message, ...found }, ...more] = await lostColumns(app);
      assert.deepEqual(more, [], round);
      const { severity, dataset, hidden, table, rows, id, columns } = found;
      assert.deepEqual(
        { severity, dataset, hidden, table, rows, id, columns },
        {
          severity: 'warning',
          dataset: 'people',
          hidden: 'extra',
          table: 'contact',
          rows: 2,
          id: contactId(1),
          columns: ['description', 'jobtitle'],
        },
      );
      assert.match(message, /nothing supplies description, jobtitle\. Add the columns to the file/);
      assert.match(message, way);
      assert.doesNotMatch(message + JSON.stringify(found), /Secret|Hosted|Wide/);
      await app.close();
    }
    // Without the option, a refresh of both fills the rows.
    const filled = await start(pack, { datasets: [people, extra], refreshDatasets: ['people', 'extra'] });
    assert.deepEqual(rowsOf(filled)[0], [1, 'Hosted 1', 'Secret role', 'Secret note']);
    assert.deepEqual(await lostColumns(filled), []);
  });

for (const generated of [false, true])
  test(`the draft says which columns of a later temporary ${generated ? 'generated ' : ''}dataset its rows hide, and --fail-on-rule fails on it`, async (t) => {
    const row = { x_regionid: recordId(21), x_name: 'North' };
    const mapped = { x_region: { entitySet: 'x_regions', idColumn: 'x_regionid', nameColumn: 'x_name' } };
    const site = hostedSite(t, {
      data: {
        x_region: { set: 'x_regions', id: 'x_regionid', name: 'x_name', columns: { x_name: 'String' }, rows: [row] },
      },
      mirage: {
        dataPacks: [{ module: './pack.mjs' }],
        hostedData: { places: { file: 'data/places.json', tables: { x_region: { columns: ['x_name'] } } } },
        profiles: { team: { datasets: [{ id: 'extra', pack: 'contoso', temporary: true }] } },
      },
    });
    const fragment = JSON.stringify({ mappings: mapped, tables: { x_region: [{ ...row, x_code: 'Secret' }] } });
    site.write(
      'pack.mjs',
      `export default { id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true, presets: () => ({}), datasets: { extra: ${generated ? `() => (${fragment})` : fragment} } };\n`,
    );
    await site.captureData();
    const lost = (findings) => findings.filter(({ code }) => code === 'DATASET_COLUMNS_LOST');
    const check = (findings, name) => {
      const [found, ...more] = lost(findings);
      assert.ok(found, name);
      assert.deepEqual(more, [], name);
      assert.deepEqual([found.dataset, found.hidden, found.columns, found.rows], ['places', 'extra', ['x_code'], 1]);
      assert.match(found.message, /mirage\.hostedData\.places\.tables\.x_region\.columns and capture again/);
      assert.doesNotMatch(JSON.stringify(found), /Secret|North/);
    };
    check((await site.compareData('--draft')).comparison.findings, 'first draft');
    const text = await site.hosted('mirage', 'compare-data', '--env', 'dev', '--draft');
    assert.match(text.stdout, /\[DATASET_COLUMNS_LOST\] The dataset 'places' has 1 row of x_region/);
    assert.equal((await site.compareData()).status, 0);
    assert.equal((await site.compareData('--fail-on-rule', 'DATASET_COLUMNS_LOST')).status, 1);
    for (const command of [['preflight', '--profile', 'team'], ['inspect']]) {
      const { stdout } = await site.hosted('mirage', ...command, '--env', 'dev', '--json');
      const { diagnostics } = JSON.parse(stdout);
      // A report runs no function of a pack: before the first start nobody knows these rows.
      if (generated) assert.deepEqual(lost(diagnostics), [], command[0]);
      else check(diagnostics, command[0]);
    }
  });

test('inspect, preflight and compare-data name the preset and the dataset of a shared row', async (t) => {
  const row = { x_regionid: recordId(21), x_name: 'North' };
  const mapped = { x_region: { entitySet: 'x_regions', idColumn: 'x_regionid', nameColumn: 'x_name' } };
  const site = hostedSite(t, {
    data: {
      x_region: { set: 'x_regions', id: 'x_regionid', name: 'x_name', columns: { x_name: 'String' }, rows: [row] },
    },
    mirage: {
      preset: 'base',
      dataPacks: [{ module: './pack.mjs' }],
      hostedData: { places: { file: 'data/places.json', tables: { x_region: { columns: ['x_name'] } } } },
    },
  });
  const preset = { name: 'Base', description: 'Regions', mappings: mapped, tables: { x_region: [row] } };
  site.write(
    'pack.mjs',
    `export default { id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true, presets: () => (${JSON.stringify({ base: preset })}) };\n`,
  );
  await site.captureData();
  await site.compareData('--draft');
  const { comparison } = await site.compareData();
  const preflight = await site.hosted('mirage', 'preflight', '--env', 'dev', '--json');
  const inspect = await site.hosted('mirage', 'inspect', '--env', 'dev', '--json');
  for (const [name, findings] of Object.entries({
    compared: comparison.findings,
    preflight: JSON.parse(preflight.stdout).diagnostics,
    inspect: JSON.parse(inspect.stdout).diagnostics,
  })) {
    const found = findings.filter(({ code }) => code === 'DATASET_ROW_COLLISION');
    assert.equal(found.length, 1, name);
    assert.match(found[0].message, /The preset 'base' and the dataset 'places' both supply 1 row of x_region/, name);
  }
});
