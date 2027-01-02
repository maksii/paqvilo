// @test-kind contract: a kept state refuses the rows of a dataset that come to light for the reasons a new state of the same profile refuses them, and is left as it was (mirage/docs/data-packs.md, "Changed packs and kept state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { contactId, contoso, mappings as base, packStateFixture } from './fixtures/pack-state.mjs';

const accountId = (n) => contactId(n).replace(/^3{8}/, '55555555');
const MAIL = { name: 'x_mail', attributes: ['emailaddress1'], indexStatus: 'Active' };
const mappings = {
  ...base,
  contact: {
    ...base.contact,
    alternateKeys: [MAIL],
    fields: { jobtitle: { dataverseType: 'nvarchar', maxLength: 10 } },
  },
};
const contact = (n, columns) => ({ contactid: contactId(n), ...columns });
const body = (contacts, accounts) => ({
  mappings,
  tables: {
    contact: contacts,
    ...(accounts ? { account: accounts.map((n) => ({ accountid: accountId(n), name: `Account ${n}` })) } : {}),
  },
});
const employer = (n) => ({ parentcustomerid: { id: accountId(n), logical_name: 'account' } });
const item = (id, options) => ({ id, pack: 'contoso', ...options });
const A = item('a');
const B = item('b');
const TEMPORARY = item('a', { temporary: true });
/** How B's row comes to light: the profile before, and the one after. */
const WAYS = {
  'another order': [
    [A, B],
    [B, A],
  ],
  'the end of a temporary dataset': [[TEMPORARY, B], [B]],
};
const hiding = body([contact(1, { fullname: 'A' })]);
const people = ({ store }) => store.tableRows('contact').map(({ fullname }) => fullname);

/** The code of a refused start, or the names of the contacts of one that is accepted. */
async function verdict(start, pack, options) {
  let app;
  try {
    app = await start(pack, options);
  } catch (error) {
    return error.code;
  }
  const names = people(app);
  await app.close();
  return names;
}

const CASES = {
  'a link without a target': [[contact(1, { fullname: 'B', ...employer(9) })], 'DATASET_LOOKUP_UNRESOLVED'],
  'a repeated alternate key': [
    [contact(2, { emailaddress1: 'one@example.invalid' }), contact(1, { emailaddress1: 'ONE@example.invalid' })],
    'DuplicateRecord',
  ],
  'valid values': [[contact(1, { fullname: 'B' })], ['B']],
};
for (const [what, [rows, expected]] of Object.entries(CASES))
  for (const [way, [before, after]] of Object.entries(WAYS))
    test(`${what} in a row that comes to light by ${way}: a kept and a new state agree`, async (t) => {
      const pack = contoso({ datasets: { a: hiding, b: body(rows) } });
      const fresh = await packStateFixture(t);
      const kept = await packStateFixture(t);
      assert.deepEqual(await verdict(fresh.start, pack, { datasets: after }), expected);
      assert.ok(Array.isArray(await verdict(kept.start, pack, { datasets: before })));
      const stored = await fs.readFile(kept.stateFile);
      assert.deepEqual(await verdict(kept.start, pack, { datasets: after }), expected);
      if (typeof expected !== 'string') return;
      assert.ok(stored.equals(await fs.readFile(kept.stateFile)), 'the state file is unchanged');
      // The profile that had the state can still start.
      assert.ok(Array.isArray(await verdict(kept.start, pack, { datasets: before })));
    });

const MAILS = [contact(2, { fullname: 'B', emailaddress1: 'one@example.invalid' })];
const LINKED = [contact(1, { fullname: 'B', ...employer(9) })];

test('a lookup uncovered by a refresh must follow its target even when its value stays the same', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const fresh = await packStateFixture(t);
  const c = item('c', { patchRows: true });
  const profile = { datasets: [A, B, c] };
  // A hides B's row. C supplies the lookup and its target together.
  const datasets = { a: body([contact(1, { fullname: 'B' })]), b: body(LINKED), c: body(LINKED, [9]) };
  const pack = contoso({ datasets });
  const app = await start(pack, profile);
  const before = app.store.tableRows('contact')[0].versionnumber;
  assert.ok(before > 0);
  await app.close();
  const stored = await fs.readFile(stateFile);

  // B now supplies the same lookup, but before the account in C.
  datasets.a = body([]);
  datasets.c = body([], [9]);
  const refreshDatasets = ['a', 'c'];
  assert.equal(await verdict(fresh.start, pack, profile), 'DATASET_LOOKUP_UNRESOLVED');
  assert.equal(await verdict(start, pack, { ...profile, refreshDatasets }), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(stateFile)));

  const ordered = await start(pack, { datasets: [A, c, B], refreshDatasets });
  const [row] = ordered.store.tableRows('contact');
  assert.deepEqual(row.parentcustomerid, employer(9).parentcustomerid);
  assert.equal(row.versionnumber, before);
});

test('moving an unchanged lookup before its target is refused as on a new start', async (t) => {
  const pack = contoso({ datasets: { b: body(LINKED), c: body([], [9]) } });
  const { start, stateFile } = await packStateFixture(t);
  const c = item('c');
  assert.equal(await verdict(start, pack, { datasets: [B, c] }), 'DATASET_LOOKUP_UNRESOLVED');
  assert.deepEqual(await verdict(start, pack, { datasets: [c, B] }), ['B']);
  const stored = await fs.readFile(stateFile);
  assert.equal(await verdict(start, pack, { datasets: [B, c] }), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(stateFile)));
});

test('a later patch cannot hide a lookup moved ahead of its target', async (t) => {
  const c = item('c', { patchRows: true });
  const datasets = { a: body([], [9]), b: body(LINKED), c: body([contact(1, { parentcustomerid: null })]) };
  const pack = contoso({ datasets });
  const { start, stateFile } = await packStateFixture(t);
  const moved = { datasets: [B, A, c] };
  assert.equal(await verdict(start, pack, moved), 'DATASET_LOOKUP_UNRESOLVED');
  assert.deepEqual(await verdict(start, pack, { datasets: [A, B, c] }), ['B']);
  const stored = await fs.readFile(stateFile);
  assert.equal(await verdict(start, pack, moved), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(stateFile)));
  // The additive row of B does not write the lookup when C already has the row.
  assert.deepEqual(await verdict(start, pack, { datasets: [c, B, A] }), [undefined]);
});

test('moving an unchanged lookup ahead of both suppliers of its target is refused', async (t) => {
  const datasets = { a: body([], [9]), b: body(LINKED), c: body([], [9]) };
  const pack = contoso({ datasets });
  const { start, stateFile } = await packStateFixture(t);
  const c = item('c');
  const moved = { datasets: [B, c, A] };
  assert.equal(await verdict(start, pack, moved), 'DATASET_LOOKUP_UNRESOLVED');
  assert.deepEqual(await verdict(start, pack, { datasets: [A, B, c] }), ['B']);
  const stored = await fs.readFile(stateFile);
  assert.equal(await verdict(start, pack, moved), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(stateFile)));
  assert.deepEqual(await verdict(start, pack, { datasets: [c, B, A] }), ['B']);
});

for (const [change, before] of Object.entries({ inserted: [B], moved: [B, A] }))
  test(`a refreshed lookup can use a target ${change} before it on the same start`, async (t) => {
    const datasets = { a: body([], [9]), b: body([contact(1, { fullname: 'Before' })]) };
    const pack = contoso({ datasets });
    const { start, stateFile } = await packStateFixture(t);
    assert.deepEqual(await verdict(start, pack, { datasets: before }), ['Before']);
    datasets.b = body(LINKED);
    const stored = await fs.readFile(stateFile);
    const refreshDatasets = ['b'];
    const fresh = await packStateFixture(t);
    for (const run of [fresh.start, start]) {
      assert.equal(await verdict(run, pack, { datasets: [B, A], refreshDatasets }), 'DATASET_LOOKUP_UNRESOLVED');
      assert.ok(stored.equals(await fs.readFile(stateFile)));
      assert.deepEqual(await verdict(run, pack, { datasets: [A, B], refreshDatasets }), ['B']);
    }
    const app = await start(pack, { datasets: [A, B] });
    assert.deepEqual(app.store.state.provenance.datasetSlices, ['a', 'b']);
    assert.deepEqual(app.store.tableRows('contact')[0].parentcustomerid, employer(9).parentcustomerid);
    await app.close();
  });

test('a refreshed target can supply both a new and a refreshed lookup in the new order', async (t) => {
  const datasets = { a: body([], [8]), b: body([contact(1, { fullname: 'Before' })]) };
  const pack = contoso({ datasets });
  const { start } = await packStateFixture(t);
  assert.deepEqual(await verdict(start, pack, { datasets: [B, A] }), ['Before']);
  datasets.a = body([], [9]);
  datasets.b = body(LINKED);
  datasets.c = body([contact(2, { fullname: 'C', ...employer(9) })]);
  const profile = { datasets: [A, item('c'), B], refreshDatasets: ['b', 'a'] };
  const app = await start(pack, profile);
  assert.deepEqual(app.store.state.provenance.datasetSlices, ['a', 'c', 'b']);
  assert.deepEqual(people(app).toSorted(), ['B', 'C']);
  assert.deepEqual(
    app.store.tableRows('account').map(({ accountid }) => accountid),
    [accountId(9)],
  );
  await app.close();
});

for (const [change, initial, refreshDatasets] of [
  ['appends', undefined, ['a']],
  ['refreshes', body([], [8]), ['a', 'c']],
  ['moves', body([], [9]), ['a']],
])
  test(`a refresh drops a target as the profile ${change} another supplier behind the lookup`, async (t) => {
    const c = item('c');
    const datasets = { a: body([], [9]), b: body(LINKED), c: initial ?? body([], []) };
    const pack = contoso({ datasets });
    const { start, stateFile } = await packStateFixture(t);
    assert.deepEqual(await verdict(start, pack, { datasets: initial ? [A, B, c] : [A, B] }), ['B']);
    datasets.a = body([], []);
    datasets.c = body([], [9]);
    const stored = await fs.readFile(stateFile);
    const order = change === 'moves' ? [B, c, A] : [A, B, c];
    const fresh = await packStateFixture(t);
    assert.equal(await verdict(fresh.start, pack, { datasets: order }), 'DATASET_LOOKUP_UNRESOLVED');
    assert.equal(await verdict(start, pack, { datasets: order, refreshDatasets }), 'DATASET_LOOKUP_UNRESOLVED');
    assert.ok(stored.equals(await fs.readFile(stateFile)));
    assert.deepEqual(await verdict(start, pack, { datasets: [A, c, B], refreshDatasets }), ['B']);
  });

test('a lookup that comes to light cannot use the target of a later dataset', async (t) => {
  const pack = contoso({ datasets: { a: hiding, b: body(LINKED), c: body([], [9]) } });
  const fresh = await packStateFixture(t);
  const kept = await packStateFixture(t);
  const c = item('c');
  const after = { datasets: [B, c, A] };
  assert.equal(await verdict(fresh.start, pack, after), 'DATASET_LOOKUP_UNRESOLVED');
  assert.deepEqual(await verdict(kept.start, pack, { datasets: [A, c, B] }), ['A']);
  const stored = await fs.readFile(kept.stateFile);
  assert.equal(await verdict(kept.start, pack, after), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(kept.stateFile)));
  assert.deepEqual(await verdict(kept.start, pack, { datasets: [c, B, A] }), ['B']);
});

/** The rows of `b`, and the contacts and accounts of `c` and `d`, which come before it when the temporary dataset goes. */
const TWO_NEW = {
  'the second has the target of a link': [LINKED, [[contact(3, { fullname: 'C' })]], [[], [9]], ['B', 'C']],
  'the second has the row with the link': [
    LINKED,
    [[contact(3, { fullname: 'C' })]],
    [[contact(1, { fullname: 'D' })]],
    ['C', 'D'],
  ],
  'none has the target': [LINKED, [[contact(3, { fullname: 'C' })]], [[], [8]], 'DATASET_LOOKUP_UNRESOLVED'],
  'the first needs a target of the second': [
    LINKED,
    [[contact(3, { fullname: 'C', ...employer(9) })]],
    [[], [9]],
    'DATASET_LOOKUP_UNRESOLVED',
  ],
  'the second has the row that repeats an alternate key': [
    [...MAILS, contact(1, { emailaddress1: 'ONE@example.invalid' })],
    [[contact(3, { fullname: 'C' })]],
    [[contact(1, { fullname: 'D' })]],
    ['B', 'C', 'D'],
  ],
  'the first repeats an alternate key of a later one': [
    MAILS,
    [[contact(3, { emailaddress1: 'ONE@example.invalid' })]],
    [[]],
    'DuplicateRecord',
  ],
};
for (const [what, [rows, c, d, expected]] of Object.entries(TWO_NEW))
  test(`two new datasets before another one, and ${what}: a kept and a new state agree`, async (t) => {
    const pack = contoso({ datasets: { a: hiding, b: body(rows), c: body(...c), d: body(...d) } });
    const after = [item('c'), item('d'), B];
    const fresh = await packStateFixture(t);
    const kept = await packStateFixture(t);
    const sorted = (result) => (Array.isArray(result) ? result.toSorted() : result);
    assert.deepEqual(sorted(await verdict(fresh.start, pack, { datasets: after })), expected);
    assert.ok(Array.isArray(await verdict(kept.start, pack, { datasets: [TEMPORARY, B] })));
    const stored = await fs.readFile(kept.stateFile);
    assert.deepEqual(sorted(await verdict(kept.start, pack, { datasets: after })), expected);
    if (typeof expected === 'string') assert.ok(stored.equals(await fs.readFile(kept.stateFile)));
  });

test('the refusal names the row and says that another dataset had it', async (t) => {
  const { start } = await packStateFixture(t);
  const pack = contoso({ datasets: { a: hiding, b: body([contact(1, employer(9))]) } });
  await (await start(pack, { datasets: [A, B] })).close();
  await assert.rejects(start(pack, { datasets: [B, A] }), ({ message }) => {
    assert.ok(message.includes(`contact(${contactId(1)}).parentcustomerid -> account(${accountId(9)})`), message);
    assert.match(message, /Another dataset had these rows before/);
    return true;
  });
});

test('a refresh that gives the row of another dataset free checks it too, and changes nothing when it is refused', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const datasets = { a: hiding, b: body([contact(1, { fullname: 'B', ...employer(9) })]) };
  const pack = contoso({ datasets });
  await (await start(pack, { datasets: [A, B] })).close();
  // Not even the table is left in the dataset.
  datasets.a = { mappings, tables: {} };
  const stored = await fs.readFile(stateFile);
  const refreshed = { datasets: [A, B], refreshDatasets: ['a'] };
  assert.equal(await verdict(start, pack, refreshed), 'DATASET_LOOKUP_UNRESOLVED');
  assert.ok(stored.equals(await fs.readFile(stateFile)));
  const app = await start(pack, { datasets: [A, B] });
  const answer = await app.call('/datasets/a/refresh', 'POST', {});
  assert.equal(answer.status, 422);
  assert.deepEqual(people(app), ['A']);
});

test('a value that the columns no longer allow is refused when it comes to light', async (t) => {
  const { start } = await packStateFixture(t);
  const wide = structuredClone(mappings);
  wide.contact.fields.jobtitle.maxLength = 50;
  const b = body([contact(1, { jobtitle: 'Longer than ten' })]);
  // The definition of the first dataset counts while it is there.
  const pack = contoso({ datasets: { a: { ...hiding, mappings: wide }, b } });
  pack.presets = () => ({ base: { name: 'Base', description: 'Empty', tables: {} } });
  const fresh = await packStateFixture(t);
  assert.equal(await verdict(fresh.start, pack, { datasets: [B] }), 'DATASET_SCHEMA_VIOLATION');
  assert.ok(Array.isArray(await verdict(start, pack, { datasets: [TEMPORARY, B] })));
  assert.equal(await verdict(start, pack, { datasets: [B] }), 'DATASET_SCHEMA_VIOLATION');
});

test('the check comes after all changes of a start: one dataset goes, and a new one has the target', async (t) => {
  const { start } = await packStateFixture(t);
  const pack = contoso({
    datasets: { a: hiding, b: body([contact(1, { fullname: 'B', ...employer(9) })]), targets: body([], [9]) },
  });
  await (await start(pack, { datasets: [TEMPORARY, B] })).close();
  assert.deepEqual(await verdict(start, pack, { datasets: [item('targets'), B] }), ['B']);
});

test('a target that a person deleted is no reason to refuse the start', async (t) => {
  const { start } = await packStateFixture(t);
  const pack = contoso({ datasets: { a: hiding, b: body([contact(1, { fullname: 'B', ...employer(9) })], [9]) } });
  const app = await start(pack, { datasets: [TEMPORARY, B] });
  await app.store.remove('account', accountId(9), { admin: true });
  await app.close();
  assert.deepEqual(await verdict(start, pack, { datasets: [B] }), ['B']);
});

test('a refresh can uncover a lookup to a locally deleted target while patching the same row', async (t) => {
  const { start } = await packStateFixture(t);
  const datasets = { a: body(LINKED, [9]), b: body([contact(1, { parentcustomerid: null })]) };
  const pack = contoso({ datasets });
  const profile = { datasets: [A, item('b', { patchRows: true })] };
  const app = await start(pack, profile);
  await app.store.remove('account', accountId(9), { admin: true });
  await app.store.update('contact', contactId(1), { description: 'Mine' }, { admin: true });
  await app.close();

  datasets.b = body([contact(1, { jobtitle: 'New' })]);
  const next = await start(pack, { ...profile, refreshDatasets: ['b'] });
  const [row] = next.store.tableRows('contact');
  assert.deepEqual(row.parentcustomerid, employer(9).parentcustomerid);
  assert.equal(row.jobtitle, 'New');
  assert.equal(row.description, 'Mine');
  assert.equal(next.store.tableRows('account').length, 0);
});

test('a refresh cannot use a locally deleted target of a later dataset or a target it dropped', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const datasets = { a: body([], [8]), b: body([], [9]) };
  const pack = contoso({ datasets });
  const profile = { datasets: [A, B] };
  const app = await start(pack, profile);
  for (const id of [8, 9]) await app.store.remove('account', accountId(id), { admin: true });
  await app.close();
  const stored = await fs.readFile(stateFile);
  for (const id of [8, 9]) {
    datasets.a = body([contact(1, employer(id))]);
    assert.equal(await verdict(start, pack, { ...profile, refreshDatasets: ['a'] }), 'DATASET_LOOKUP_UNRESOLVED');
    assert.ok(stored.equals(await fs.readFile(stateFile)));
  }
});

test('adding a dataset after a reorder leaves the locally deleted target of an uncovered lookup alone', async (t) => {
  const { start } = await packStateFixture(t);
  const pack = contoso({ datasets: { a: hiding, b: body(LINKED, [9]), c: body([contact(2, { fullname: 'C' })]) } });
  const app = await start(pack, { datasets: [A, B] });
  await app.store.remove('account', accountId(9), { admin: true });
  await app.close();

  const next = await start(pack, { datasets: [B, A, item('c')] });
  assert.deepEqual(people(next), ['B', 'C']);
  assert.deepEqual(next.store.tableRows('contact')[0].parentcustomerid, employer(9).parentcustomerid);
  assert.equal(next.store.tableRows('account').length, 0);
});

const loose = structuredClone(mappings);
loose.contact.alternateKeys = [];
loose.contact.fields.jobtitle.maxLength = 50;
const describeOnly = { mappings: loose, tables: {} };
const duplicate = body([...MAILS, contact(1, { emailaddress1: 'ONE@example.invalid' })]);
const withoutBaseMapping = (datasets) =>
  contoso({ datasets, presets: () => ({ base: { name: 'Base', description: 'Empty', tables: {} } }) });

for (const [way, [before, after]] of Object.entries({
  ...WAYS,
  refresh: [
    [A, B],
    [A, B],
  ],
}))
  test(`a new alternate key checks unchanged rows after ${way}`, async (t) => {
    const datasets = { a: describeOnly, b: duplicate };
    const pack = withoutBaseMapping(datasets);
    const fresh = await packStateFixture(t);
    const { start, stateFile } = await packStateFixture(t);
    assert.ok(Array.isArray(await verdict(start, pack, { datasets: before })));
    const stored = await fs.readFile(stateFile);
    if (way === 'refresh') datasets.a = { tables: {} };
    assert.equal(await verdict(fresh.start, pack, { datasets: after }), 'DuplicateRecord');
    const refreshDatasets = way === 'refresh' ? ['a'] : [];
    assert.equal(await verdict(start, pack, { datasets: after, refreshDatasets }), 'DuplicateRecord');
    assert.ok(stored.equals(await fs.readFile(stateFile)));
  });

test('taking back a mapping checks the unchanged rows against the columns left in force at the end of the start', async (t) => {
  const b = body([contact(1, { fullname: 'B', jobtitle: 'Longer than ten' })]);
  const pack = withoutBaseMapping({ a: describeOnly, b, c: describeOnly });
  const fresh = await packStateFixture(t);
  const { start, stateFile } = await packStateFixture(t);
  assert.deepEqual(await verdict(start, pack, { datasets: [TEMPORARY, B] }), ['B']);
  const stored = await fs.readFile(stateFile);
  for (const run of [fresh.start, start]) {
    assert.equal(await verdict(run, pack, { datasets: [B] }), 'DATASET_SCHEMA_VIOLATION');
    assert.ok(stored.equals(await fs.readFile(stateFile)));
    assert.deepEqual(await verdict(run, pack, { datasets: [item('c'), B] }), ['B']);
  }
});

test('a later patch cannot hide a repeated alternate key of a refreshed slice', async (t) => {
  const a = body([...MAILS, contact(1, { emailaddress1: 'two@example.invalid' })]);
  const datasets = { a, b: body([contact(1, { emailaddress1: 'three@example.invalid' })]) };
  const profile = { datasets: [A, item('b', { patchRows: true })] };
  const pack = withoutBaseMapping(datasets);
  const fresh = await packStateFixture(t);
  const { start, stateFile } = await packStateFixture(t);
  assert.ok(Array.isArray(await verdict(start, pack, profile)));
  const stored = await fs.readFile(stateFile);
  datasets.a = duplicate;
  assert.equal(await verdict(fresh.start, pack, profile), 'DuplicateRecord');
  assert.equal(await verdict(start, pack, { ...profile, refreshDatasets: ['a'] }), 'DuplicateRecord');
  assert.ok(stored.equals(await fs.readFile(stateFile)));
  const app = await start(pack, profile);
  const answer = await app.call('/datasets/a/refresh', 'POST', {});
  assert.equal(answer.status, 412);
  assert.deepEqual(
    app.store
      .tableRows('contact')
      .map((row) => row.emailaddress1)
      .toSorted(),
    ['one@example.invalid', 'three@example.invalid'],
  );
});

test('a later refresh leaves a valid local value alone even when it matches a value hidden by an earlier patch', async (t) => {
  const datasets = {
    a: body([...MAILS, contact(1, { emailaddress1: 'two@example.invalid' })]),
    b: body([contact(1, { emailaddress1: 'three@example.invalid' })]),
    c: body([contact(3, { emailaddress1: 'four@example.invalid' })]),
  };
  const profile = { datasets: [A, item('b', { patchRows: true }), item('c')] };
  const pack = withoutBaseMapping(datasets);
  const { start } = await packStateFixture(t);
  const app = await start(pack, profile);
  await app.store.update('contact', contactId(2), { emailaddress1: 'two@example.invalid' }, { admin: true });
  await app.close();
  const next = await start(pack, { ...profile, refreshDatasets: ['c'] });
  assert.equal(
    next.store.tableRows('contact').find((row) => row.contactid === contactId(2)).emailaddress1,
    'two@example.invalid',
  );
});

for (const keyAtStart of [true, false])
  test(`a patch covers a repeated value after a temporary row goes, with the key introduced by the ${keyAtStart ? 'preset' : 'patch'}`, async (t) => {
    const c = item('c', { patchRows: true });
    const pack = contoso({
      presets: () => ({
        base: { name: 'Base', description: 'Empty', tables: {}, mappings: keyAtStart ? mappings : {} },
      }),
      datasets: {
        a: { tables: hiding.tables },
        b: { tables: duplicate.tables },
        c: body([contact(1, { emailaddress1: 'three@example.invalid' })]),
      },
    });
    const fresh = await packStateFixture(t);
    const { start, stateFile } = await packStateFixture(t);
    assert.ok(Array.isArray(await verdict(start, pack, { datasets: [TEMPORARY, B, c] })));
    const stored = await fs.readFile(stateFile);
    for (const run of [fresh.start, start]) {
      const result = await verdict(run, pack, { datasets: [B, c] });
      if (keyAtStart) assert.equal(result, 'DuplicateRecord');
      else assert.deepEqual(result.toSorted(), ['B', undefined]);
    }
    if (keyAtStart) assert.ok(stored.equals(await fs.readFile(stateFile)));
  });

const patchMail = item('c', { patchRows: true });
const beforePatch = [A, B, patchMail];
for (const [change, initial] of Object.entries({
  insertion: [A, patchMail],
  reorder: [A, patchMail, B],
  refresh: beforePatch,
  removal: [item('loose', { temporary: true }), ...beforePatch],
})) {
  test(`a mapping alone can expose a repeated key before a patch on ${change}`, async (t) => {
    const datasets = {
      a: { tables: duplicate.tables },
      b: { mappings: change === 'refresh' ? base : mappings, tables: {} },
      c: { tables: { contact: [contact(1, { emailaddress1: 'three@example.invalid' })] } },
      loose: describeOnly,
    };
    const pack = contoso({ datasets });
    const fresh = await packStateFixture(t);
    const { start, stateFile } = await packStateFixture(t);
    assert.ok(Array.isArray(await verdict(start, pack, { datasets: initial })));
    const stored = await fs.readFile(stateFile);
    datasets.b = { mappings, tables: {} };
    assert.equal(await verdict(fresh.start, pack, { datasets: beforePatch }), 'DuplicateRecord');
    const refreshDatasets = change === 'refresh' ? ['b'] : [];
    assert.equal(await verdict(start, pack, { datasets: beforePatch, refreshDatasets }), 'DuplicateRecord');
    assert.ok(stored.equals(await fs.readFile(stateFile)));
  });
}

test('a mapping alone can expose a repeated key in the preset before a patch', async (t) => {
  const pack = contoso({
    presets: () => ({ base: { name: 'Base', description: 'Contacts', mappings: base, tables: duplicate.tables } }),
    datasets: {
      b: { mappings, tables: {} },
      c: { tables: { contact: [contact(1, { emailaddress1: 'three@example.invalid' })] } },
    },
  });
  const { start } = await packStateFixture(t);
  const fresh = await packStateFixture(t);
  assert.ok(Array.isArray(await verdict(start, pack, { datasets: [patchMail, B] })));
  for (const run of [fresh.start, start])
    assert.equal(await verdict(run, pack, { datasets: [B, patchMail] }), 'DuplicateRecord');
});

for (const [change, order] of Object.entries({
  'refreshing an unchanged mapping before': beforePatch,
  'adding a mapping after': [A, patchMail, B],
}))
  test(`${change} a patch leaves a valid local value matching the hidden value alone`, async (t) => {
    const datasets = {
      a: body([...MAILS, contact(1, { emailaddress1: 'two@example.invalid' })]),
      b: { mappings: order === beforePatch ? mappings : base, tables: {} },
      c: body([contact(1, { emailaddress1: 'three@example.invalid' })]),
    };
    const pack = withoutBaseMapping(datasets);
    const { start } = await packStateFixture(t);
    const app = await start(pack, { datasets: order });
    await app.store.update('contact', contactId(2), { emailaddress1: 'two@example.invalid' }, { admin: true });
    await app.close();
    datasets.b = { mappings, tables: {} };
    const next = await start(pack, { datasets: order, refreshDatasets: ['b'] });
    assert.equal(
      next.store.tableRows('contact').find((row) => row.contactid === contactId(2)).emailaddress1,
      'two@example.invalid',
    );
  });
