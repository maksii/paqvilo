// @test-kind contract: a wrong dataset, pack or profile name lists the valid ones, and every merge failure has a stable code (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDataset } from '../lib/data-generation.mjs';
import { startupDataset } from '../lib/startup-dataset.mjs';
import { profileDatasets } from '../lib/startup-profiles.mjs';

const packs = [
  { id: 'sample', datasets: { 'slice-a': { tables: {} }, 'slice-b': { tables: {} } } },
  { id: 'legacy', profiles: { smoke: {}, deep: {} }, dataset: () => ({ tables: {} }) },
];
const select = (item) => startupDataset(packs, profileDatasets([item])[0]);
const failure = async (run) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return assert.fail('the call must fail');
};

test('an unregistered pack, an unknown slice and an unknown profile name the wrong value and the valid ones', async () => {
  const pack = await failure(() => select({ id: 'slice-b', pack: 'missing' }));
  assert.equal(pack.code, 'DATASET_PACK_UNKNOWN');
  assert.match(pack.message, /'slice-b'.*'missing', which is not registered.*Registered packs: sample, legacy\./);

  const slice = await failure(() => select({ id: 'typo', pack: 'sample' }));
  assert.equal(slice.code, 'DATASET_SLICE_UNKNOWN');
  assert.match(slice.message, /'sample' has no dataset slice 'typo'\. Available: slices: slice-a, slice-b\./);

  const profile = await failure(() => select({ id: 'typo', pack: 'legacy' }));
  assert.equal(profile.code, 'DATASET_PROFILE_UNKNOWN');
  assert.match(profile.message, /'legacy' has no dataset profile 'typo'.*dataset profiles: smoke, deep/);

  const anywhere = await failure(() => select({ id: 'items', profile: 'typo' }));
  assert.equal(anywhere.code, 'DATASET_SLICE_UNKNOWN');
  assert.match(
    anywhere.message,
    /'items' \(profile 'typo'\).*sample \(slices: slice-a, slice-b\); legacy \(slices: none; dataset profiles: smoke, deep\)/,
  );

  const twice = [...packs, { id: 'copy', datasets: { 'slice-a': {} } }];
  const ambiguous = await failure(() => startupDataset(twice, profileDatasets(['slice-a'])[0]));
  assert.equal(ambiguous.code, 'DATASET_PACK_AMBIGUOUS');
  assert.match(ambiguous.message, /sample, copy/);
});

const state = () => ({
  tables: {},
  permissions: [],
  mappings: {
    x_item: { entitySet: 'x_items', idColumn: 'x_itemid' },
    x_group: { entitySet: 'x_groups', idColumn: 'x_groupid' },
    x_typed: {
      entitySet: 'x_typeds',
      idColumn: 'x_typedid',
      schemaComplete: true,
      fieldMetadata: { x_typedid: { dataverseType: 'uniqueidentifier' } },
      alternateKeys: [{ name: 'x_key', attributes: ['x_code'] }],
    },
  },
});
const codeOf = (fragment, options = {}, input = state()) => {
  try {
    mergeDataset(input, fragment, { packId: 'sample', sliceId: 's', ...options });
  } catch (error) {
    return error;
  }
  return assert.fail('the merge must fail');
};

test('a merge failure names the row and prints a lookup as table(id).field -> target(value)', () => {
  const key = codeOf({ tables: { x_item: [{ x_itemid: 'a' }, { x_name: 'no id' }] } });
  assert.equal(key.code, 'DATASET_KEY_MISSING');
  assert.match(key.message, /x_item row without x_itemid \(row 1 /);
  assert.deepEqual(key.details, { table: 'x_item', row: 1, idColumn: 'x_itemid' });

  const parent = { id: 'b', logical_name: 'x_group' };
  const lookup = codeOf({ tables: { x_item: [{ x_itemid: 'a' }, { x_itemid: 'c', x_parent: parent }] } });
  assert.equal(lookup.code, 'DATASET_LOOKUP_UNRESOLVED');
  assert.match(lookup.message, /1 unresolved lookup\(s\): x_item\(c\)\.x_parent -> x_group\(b\) \[row 1\]/);
  assert.equal(lookup.details.lookups[0].row, 1);

  const many = Array.from({ length: 7 }, (_, index) => ({ x_itemid: 'i' + index, x_parent: parent }));
  assert.match(codeOf({ tables: { x_item: many } }).message, /7 unresolved.*\[row 4\], and 2 more$/);

  const schema = codeOf({ tables: { x_typed: [{ x_typedid: 'a' }, { x_typedid: 'b', x_other: 1 }] } });
  assert.equal(schema.code, 'DATASET_SCHEMA_VIOLATION');
  assert.match(schema.message, /x_typed\.x_other: unknown column.*\[first row 1\]/);
});

test('a value that is no plain data is named by its path', () => {
  const live = () => {};
  const row = codeOf({ tables: { x_item: [{ x_itemid: 'a' }, { x_itemid: 'b', x_data: { list: [1, live] } }] } });
  assert.equal(row.code, 'DATASET_INVALID');
  assert.match(row.message, /tables\.x_item\[1\]\.x_data\.list\[1\] is not plain data/);
  assert.deepEqual(row.details, { path: 'tables.x_item[1].x_data.list[1]' });
  const provenance = codeOf({ tables: {}, provenance: { made: Symbol('live') } });
  assert.equal(provenance.code, 'DATASET_INVALID');
  assert.deepEqual(provenance.details, { path: 'provenance.made' });
});

test('a call without a fragment or with an unknown option has a code', () => {
  for (const [args, message] of [
    [[], /requires a Mirage state object/],
    [[state()], /requires a dataset fragment/],
    [[state(), { tables: {} }, { sliceID: 's' }], /does not know the option 'sliceID' \(did you mean 'sliceId'\?\)/],
  ])
    assert.throws(() => mergeDataset(...args), { name: 'TypeError', code: 'DATASET_INVALID', message });
});

test('every other merge failure has a code too', () => {
  const applied = mergeDataset(state(), { tables: {} }, { packId: 'other', sliceId: 's' }).state;
  assert.equal(codeOf({ tables: {} }, {}, applied).code, 'DATASET_SLICE_CONFLICT');
  const grant = { id: 'one', entity: 'x_item', scope: 'global' };
  assert.equal(
    codeOf({ permissions: [grant, grant] }, { additivePermissions: true }).code,
    'DATASET_SLICE_CONFLICT',
    'two grants with one ID',
  );
  const contact = { personaRoles: [{ contactId: 'a', roles: ['Reviewers'] }] };
  assert.equal(
    codeOf(contact, { materializePersonaMemberships: true, portal: { records: [] } }).code,
    'DATASET_MEMBERSHIP_INVALID',
  );
  const invalid = [
    [null],
    [{ tables: [] }],
    [{ tables: { x_item: [null] } }],
    [{ mappings: { x_item: { idColumn: '../x' } } }],
    [{ permissions: {} }],
    [{ permissions: [{ entity: 'x_item' }] }, { additivePermissions: true }],
    [{ plugins: [{ id: 'rule' }] }],
    [{ plugins: [{ id: 'rule', entity: 'x_item', set: { x_name: { op: 'unknownOperator' } } }] }],
    [{ personaCatalog: { version: 9 } }],
    [
      {
        tables: {
          x_typed: [
            { x_typedid: 'a', x_code: 1 },
            { x_typedid: 'b', x_code: 1 },
          ],
        },
      },
    ],
    [{ tables: {} }, { patchRows: 'yes' }],
    [{ tables: {} }, { groupMetadata: 'other' }],
    [{ tables: {} }, { sliceId: '../s' }],
    [{ tables: {} }, { basePreset: [] }],
    [{ tables: {} }, { materializePersonaMemberships: 'yes' }],
    [{ tables: {} }, { materializePersonaMemberships: true }],
    [{ tables: {} }, {}, { tables: {} }],
  ];
  for (const [fragment, options, input] of invalid) {
    const error = codeOf(fragment, options, input);
    assert.equal(typeof error.code, 'string', error.message);
    assert.ok(error.code, error.message);
  }
});
