// @test-kind security: the columns a read projection masks for a caller follow the three definitions of a column (Solution metadata, field metadata, mapping field) exactly as their merged copy does
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createPrincipals, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { fieldSecurity, isSecuredField, MASKING_FIELD_KEYS } from '../lib/dataverse-fls.mjs';
import { unreadableField } from '../lib/dataverse-metadata.mjs';
import { fieldKind } from '../lib/dataverse-values.mjs';

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const BASIC = 'aaaaaaaa-0000-4000-8000-000000000002';
const SETTINGS = {
  organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f',
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [
    { objectId: ADMIN, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] },
    { objectId: BASIC, upn: 'basic@example.test', displayName: 'Basic', roles: ['Basic User'] },
  ],
};
const text = { dataverseType: 'nvarchar' };
// One column for each way the three definitions of a column meet. `source` is the Solution's, the lowest of the three.
const source = () => ({
  kept: { isSecured: true },
  lifted: { isSecured: true },
  unset: { isSecured: true },
  replaced: {},
  unread: { validForRead: false },
  reread: { validForRead: false },
  amount: { dataverseType: 'money' },
  owner: { type: 'nvarchar', isSecured: true },
  solutiononly: { dataverseType: 'nvarchar', isSecured: true },
});
const mapping = () => ({
  logicalName: 'x_layer',
  entitySet: 'x_layers',
  idColumn: 'x_layerid',
  nameColumn: 'name',
  fieldMetadata: {
    lifted: { isSecured: false },
    replaced: { columnMetadata: { isSecured: true } },
    reread: { validForRead: true },
    metadataonly: { isSecured: true },
  },
  fields: {
    name: text,
    kept: text,
    lifted: text,
    // A key that is present without a value takes the place of the one below it, as in a merged copy.
    unset: { ...text, isSecured: undefined },
    // The merge is shallow: this columnMetadata replaces the one of the field metadata.
    replaced: { ...text, columnMetadata: {} },
    unread: text,
    reread: text,
    amount: { isSecured: true },
    owner: { dataverseType: 'lookup' },
  },
});
const ROW = {
  x_layerid: 'cccccccc-0000-4000-8000-000000000001',
  name: 'n',
  kept: 'K',
  lifted: 'L',
  unset: 'U',
  replaced: 'R',
  unread: 'X',
  reread: 'Y',
  amount: 5,
  amount_base: 5,
  _owner_value: 'cccccccc-0000-4000-8000-000000000002',
  ownername: 'O',
  owneryominame: 'o',
  solutiononly: 'S',
  metadataonly: 'M',
};

async function setup(definitions = source()) {
  const state = emptyState();
  state.mappings.x_layer = mapping();
  state.tables.x_layer = [];
  const store = new DataStore({ state });
  await ensureSecurityModel(store, SETTINGS);
  const principals = createPrincipals(store, SETTINGS);
  const api = {
    store,
    principals,
    metadataFields: (logical) => (logical === 'x_layer' ? definitions : undefined),
    settings: { ...SETTINGS, organizationId: null },
    change: (fn) => fn(),
    registry: { register: () => {} },
    recordHooks: { add: () => {} },
  };
  await fieldSecurity.install(api);
  return { store, api, user: (id) => principals.byObjectId(id), definitions };
}
const nulled = (masked) => Object.keys(ROW).filter((key) => masked[key] === null);

test('the masked columns of a projection are those of the merged definitions, for each way the definitions meet', async () => {
  const { store, api, user, definitions } = await setup();
  const stored = store.state.mappings.x_layer;
  // The reference: the merged copy of the three definitions of each column.
  const merged = (name) => ({ ...definitions[name], ...stored.fieldMetadata[name], ...stored.fields[name] });
  const names = [
    ...new Set([...Object.keys(definitions), ...Object.keys(stored.fieldMetadata), ...Object.keys(stored.fields)]),
  ];
  assert.deepEqual(
    names.filter((name) => isSecuredField(merged(name))),
    ['kept', 'amount', 'owner', 'solutiononly', 'metadataonly'],
  );
  assert.deepEqual(
    names.filter((name) => unreadableField(merged(name))),
    ['unread'],
  );

  // A caller without a field security profile: the secured columns, the unreadable one and their companions.
  const basic = api.fieldSecurity.mask(user(BASIC), 'x_layer', ROW);
  assert.deepEqual(nulled(basic), [
    'kept',
    'unread',
    'amount',
    'amount_base',
    '_owner_value',
    'ownername',
    'owneryominame',
    'solutiononly',
    'metadataonly',
  ]);
  assert.deepEqual(
    Object.fromEntries(['name', 'lifted', 'unset', 'replaced', 'reread'].map((key) => [key, basic[key]])),
    { name: 'n', lifted: 'L', unset: 'U', replaced: 'R', reread: 'Y' },
  );
  // The administrator reads every secured column; nobody reads the unreadable one.
  assert.deepEqual(nulled(api.fieldSecurity.mask(user(ADMIN), 'x_layer', ROW)), ['unread']);
  // The rows of a batch answer what one row answers.
  assert.deepEqual(api.fieldSecurity.maskAll(user(BASIC), 'x_layer', [ROW, ROW]), [basic, basic]);
  assert.equal(ROW.kept, 'K', 'the source row is not changed');
});

// @test-kind contract: how often a projection reads a column's definition is Paqvilo's own design: the keys masking uses, once for the projection, and no other key
test('a projection reads of a column definition only what masking uses, once for all its rows', async () => {
  const reads = {};
  const counted = (definition) => {
    const out = {};
    for (const [key, value] of Object.entries(definition))
      Object.defineProperty(out, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return value;
        },
      });
    return out;
  };
  const definitions = {
    ...source(),
    // A column no one masks, defined by the Solution alone.
    plain: counted({
      dataverseType: 'nvarchar',
      validForRead: true,
      label: 'Plain',
      description: 'An invented column',
    }),
  };
  const { api, user } = await setup(definitions);
  const masked = api.fieldSecurity.maskAll(user(BASIC), 'x_layer', [ROW, ROW, ROW]);
  assert.equal(masked.length, 3);
  assert.deepEqual(reads, { validForRead: 1, dataverseType: 1 });
});

// @test-kind contract: the keys a projection reads of a column definition (MASKING_FIELD_KEYS) cover what the masking rules read of it
test('the masking rules read no key of a column definition beside the ones a projection reads', () => {
  const seen = new Set();
  const recorded = (definition) =>
    new Proxy(definition, {
      get(target, key) {
        if (typeof key === 'string') seen.add(key);
        return target[key];
      },
    });
  for (const definition of [
    {},
    { validForRead: true, dataverseMetadata: {}, columnMetadata: { validForRead: false } },
    { columnMetadata: { validForRead: false, type: 'nvarchar' } },
    { dataverseType: 'number', options: [] },
    { type: 'money' },
    { dataverseType: 'lookup', isSecured: true },
  ]) {
    unreadableField(recorded(definition));
    isSecuredField(recorded(definition));
    fieldKind(recorded(definition));
  }
  assert.deepEqual(
    [...seen].filter((key) => !MASKING_FIELD_KEYS.includes(key)),
    [],
  );
  assert.deepEqual(
    MASKING_FIELD_KEYS.filter((key) => !seen.has(key)),
    [],
  );
});
