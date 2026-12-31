// @test-kind compatibility: a float column holds at most the range the platform supports for the type, -100000000000 to 100000000000 (Microsoft Learn .NET API reference, Microsoft.Xrm.Sdk.Metadata.DoubleAttributeMetadata.MinSupportedValue and MaxSupportedValue); the refusal's code and text are those of a declared range
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { adminRecordSender } from './support/admin-record-sender.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-000000000001';
const SETTINGS = {
  organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f',
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
const lookup = { dataverseType: 'lookup' };
const SET = 'contoso_gauges';
const TABLE = 'contoso_gauge';

async function setup() {
  const state = emptyState();
  state.mappings[TABLE] = {
    logicalName: TABLE,
    entitySet: SET,
    idColumn: 'contoso_gaugeid',
    nameColumn: 'contoso_name',
    fields: {
      contoso_name: { dataverseType: 'nvarchar' },
      // No MinValue or MaxValue, as a hand-written definition has it.
      contoso_free: { dataverseType: 'float' },
      contoso_narrow: { dataverseType: 'float', minValue: -1000, maxValue: 1000 },
      contoso_floor: { dataverseType: 'float', minValue: 0 },
      ...Object.fromEntries(
        ['ownerid', 'owninguser', 'owningteam', 'owningbusinessunit', 'createdby', 'modifiedby'].map((name) => [
          name,
          lookup,
        ]),
      ),
      createdonbehalfby: lookup,
      modifiedonbehalfby: lookup,
    },
  };
  state.tables[TABLE] = [];
  const store = new DataStore({ state });
  const send = await adminRecordSender(store, SETTINGS, ADMIN_OID, { origin: ORIGIN, version: VERSION });
  const post = (body) => send('POST', `/api/data/${VERSION}/${SET}`, { contoso_name: 'Gauge', ...body });
  // The portal's coercion of the same write.
  const portal = (data) =>
    store.createRecord(TABLE, { contoso_name: 'Gauge', ...data }, { admin: true }, { coerce: true });
  return { store, send, post, portal, rows: () => store.state.tables[TABLE] };
}
async function refusal(run) {
  try {
    await run();
  } catch (error) {
    return { status: error.status, code: error.code, innerCode: error.details?.innerCode, message: error.message };
  }
  return null;
}
const outside = (column, value, range) => ({
  status: 400,
  code: 'DecimalValueOutOfRange',
  innerCode: '0x80044330',
  message: `A validation error occurred for ${TABLE}.${column}. The value ${value} of type System.Double is outside the valid range(${range}).`,
});
const SUPPORTED = '-100000000000 to 100000000000';

// @test-kind compatibility+unproven: the range is the documented one of the type (file tag); no recording has a float column refuse a write, so the refusal's code and text are a local model: those recorded for a decimal column's declared range (mirage/test/dataverse-currency.test.mjs) with the type name System.Double and the value as .NET prints a double by default, and the portal's coercion is assumed to refuse as the Web API does
test('a float column without a declared range refuses a value outside the range of the type', async () => {
  const t = await setup();
  for (const [value, shown] of [
    [1e200, '1E+200'],
    [-1e200, '-1E+200'],
    [100000000001, '100000000001'],
    [-100000000000.5, '-100000000000.5'],
    [Number.MAX_VALUE, '1.79769313486232E+308'],
  ]) {
    assert.deepEqual(await refusal(() => t.post({ contoso_free: value })), outside('contoso_free', shown, SUPPORTED));
    assert.deepEqual(await refusal(() => t.portal({ contoso_free: value })), outside('contoso_free', shown, SUPPORTED));
  }
  assert.equal(t.rows().length, 0);
  // The limits themselves are inside the range.
  for (const value of [100000000000, -100000000000, 0.5]) {
    assert.equal((await t.post({ contoso_free: value })).status, 204);
    assert.equal(t.portal({ contoso_free: value }).contoso_free, value);
  }
  assert.deepEqual(
    t.rows().map((row) => row.contoso_free),
    [100000000000, 100000000000, -100000000000, -100000000000, 0.5, 0.5],
  );
});

// @test-kind compatibility+unproven: the range of the type bounds an update as it bounds a create; the refusal's code and text are the local model of the test above, which no recording of a refused float covers
test('an update refuses the value as a create does, and the row keeps its value', async () => {
  const t = await setup();
  const created = await t.post({ contoso_free: 12.5 });
  const id = /\(([^()]+)\)$/.exec(created.headers['OData-EntityId'])[1];
  assert.deepEqual(
    await refusal(() => t.send('PATCH', `/api/data/${VERSION}/${SET}(${id})`, { contoso_free: 1e200 })),
    outside('contoso_free', '1E+200', SUPPORTED),
  );
  assert.equal(t.rows()[0].contoso_free, 12.5);
});

// @test-kind compatibility+unproven: a declared MinValue and MaxValue bound a write and a bound left out is that of the type (DoubleAttributeMetadata); that a double beyond the exact-number representation (1e200) is compared with the range and not refused as a conversion, and the refusal's text, are a local model without a recording
test('a declared range refuses a float beyond the exact-number representation as outside the range', async () => {
  const t = await setup();
  assert.deepEqual(
    await refusal(() => t.post({ contoso_narrow: 1e200 })),
    outside('contoso_narrow', '1E+200', '-1000 to 1000'),
  );
  assert.deepEqual(
    await refusal(() => t.portal({ contoso_narrow: -1e200 })),
    outside('contoso_narrow', '-1E+200', '-1000 to 1000'),
  );
  // A bound that the definition leaves out is the bound of the type.
  assert.deepEqual(
    await refusal(() => t.post({ contoso_floor: 1e200 })),
    outside('contoso_floor', '1E+200', '0 to 100000000000'),
  );
  assert.deepEqual(
    await refusal(() => t.post({ contoso_floor: -1 })),
    outside('contoso_floor', '-1', '0 to 100000000000'),
  );
  assert.equal(t.rows().length, 0);
});

// @test-kind compatibility+unproven: the range named for a column without a declared one is the documented range of the type; that Infinity is refused as outside the range and that the text shows it as the infinity sign is a local model, no recording has Infinity written to a float column
test('Infinity names the range of the type where the definition declares none', async () => {
  const t = await setup();
  assert.deepEqual(await refusal(() => t.post({ contoso_free: 'Infinity' })), outside('contoso_free', '∞', SUPPORTED));
  assert.deepEqual(
    await refusal(() => t.post({ contoso_narrow: '-Infinity' })),
    outside('contoso_narrow', '-∞', '-1000 to 1000'),
  );
});
