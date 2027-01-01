// @test-kind compatibility: the limits that a column's definition states bound every write to it (Microsoft Learn .NET API reference, Microsoft.Xrm.Sdk.Metadata: StringAttributeMetadata.MaxLength, and MinValue, MaxValue and Precision of IntegerAttributeMetadata, DecimalAttributeMetadata, DoubleAttributeMetadata and MoneyAttributeMetadata), also for a column made or changed through the metadata API; the refusals are those of a Solution column
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { clientCredentialsToken, label, tableBody } from './support/web-api.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const SECRET_VARIABLE = 'PAQVILO_TEST_CREATED_COLUMN_LIMITS_SECRET';
const ATTRIBUTES = "EntityDefinitions(LogicalName='xx_box')/Attributes";

async function setup(t) {
  process.env[SECRET_VARIABLE] = 'invented';
  const simulator = await createSimulator({
    port: 0,
    watch: false,
    runtime: { kind: 'dataverse-api' },
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        {
          appId: APP,
          displayName: 'Invented',
          secretEnvironmentVariable: SECRET_VARIABLE,
          roles: ['System Administrator'],
        },
      ],
      users: [
        { objectId: '00000000-0000-4000-8000-000000000900', domainname: 'admin@example.test', fullname: 'Admin' },
      ],
    },
  });
  ownedFixture(t).add(() => simulator.close());
  const token = await clientCredentialsToken(simulator.dataverse, APP, 'invented');
  const call = async (method, route, body) => {
    const answer = await fetch(`${simulator.dataverse.origin}/api/data/v9.2/${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await answer.text();
    return { status: answer.status, body: text ? JSON.parse(text) : null };
  };
  const column = (type, schema, extra) => ({
    '@odata.type': `#Microsoft.Dynamics.CRM.${type}`,
    SchemaName: schema,
    DisplayName: label(schema),
    RequiredLevel: { Value: 'None' },
    ...extra,
  });
  const made = async (method, route, body) => {
    const answer = await call(method, route, body);
    assert.ok(answer.status < 300, `${method} ${route}: ${answer.status} ${JSON.stringify(answer.body)}`);
  };
  await made('POST', 'EntityDefinitions', tableBody('xx_box'));
  for (const body of [
    column('DecimalAttributeMetadata', 'xx_share', { MinValue: 0, MaxValue: 100, Precision: 4 }),
    column('MoneyAttributeMetadata', 'xx_fee', { MinValue: 0, MaxValue: 1000, Precision: 2 }),
    column('DoubleAttributeMetadata', 'xx_ratio', { MinValue: 0, MaxValue: 1, Precision: 3 }),
    column('IntegerAttributeMetadata', 'xx_count', { MinValue: 0, MaxValue: 10 }),
    column('StringAttributeMetadata', 'xx_code', { MaxLength: 5 }),
  ])
    await made('POST', ATTRIBUTES, body);
  const write = (data) => call('POST', 'xx_boxes', { fx_name: 'Box', ...data });
  const refused = async (data) => {
    const { status, body } = await write(data);
    return { status, code: body?.error?.code, message: body?.error?.message };
  };
  const rows = async () => (await call('GET', 'xx_boxes?$select=xx_share,xx_fee,xx_ratio,xx_count,xx_code')).body.value;
  return { call, made, column, write, refused, rows };
}
const range = (column, value, type, limits) => ({
  status: 400,
  code: '0x80044330',
  message: `A validation error occurred for xx_box.${column}. The value ${value} of type ${type} is outside the valid range(${limits}).`,
});

// @test-kind compatibility+observation+unproven: that the limits bound the write is the documented contract of the file tag. Recorded, and restated here on an invented table: the code and text of a decimal outside its declared range (a hosted organization, 2026-12-24, two agreeing runs, as dataverse-currency.test.mjs restates them for the rate of a currency), the text and the number 0x80044331 of a text longer than its MaxLength (replay case classic-workflow/hosted-f6: the failed background job, errorcode -2147204303 and friendlymessage), the code 0x80044330 that an infinite float is refused with (fixtures/webapi-native-input-errors.json, double.infinity.patch) and a decimal stored with the decimals of its Precision (live cov8-writes/1797664601445, as dataverse-ieee754.test.mjs restates it). Assumed, with no recording: the refusals of a currency, of a finite float and of a whole number outside their range (their texts, and the codes 0x80044330 and 0x8004432f), as the local model states them for a Solution column, and a float stored with the decimals of its Precision
test('a column made through the metadata API refuses a value outside the limits it was made with', async (t) => {
  const fixture = await setup(t);
  assert.deepEqual(
    await fixture.refused({ xx_share: 100.01 }),
    range('xx_share', '100.01', 'System.Decimal', '0 to 100'),
  );
  assert.deepEqual(await fixture.refused({ xx_share: -1 }), range('xx_share', '-1', 'System.Decimal', '0 to 100'));
  assert.deepEqual(
    await fixture.refused({ xx_fee: 1001 }),
    range('xx_fee', '1001', 'Microsoft.Xrm.Sdk.Money', '0 to 1000'),
  );
  assert.deepEqual(await fixture.refused({ xx_ratio: 2 }), range('xx_ratio', '2', 'System.Double', '0 to 1'));
  assert.deepEqual(await fixture.refused({ xx_count: 11 }), {
    status: 400,
    code: '0x8004432f',
    message:
      "A validation error occurred. The value 11 of 'xx_count' on record of type 'xx_box' is outside the valid range. Minimum Value: 0, Maximum value: 10",
  });
  assert.deepEqual(await fixture.refused({ xx_code: '012345' }), {
    status: 400,
    code: '0x80044331',
    message:
      "A validation error occurred.  The length of the 'xx_code' attribute of the 'xx_box' entity exceeded the maximum allowed length of '5'.",
  });
  assert.deepEqual(await fixture.rows(), []);
  // The limits themselves are inside, and a decimal and a float keep the decimals of the column's Precision.
  const kept = await fixture.write({
    xx_share: 99.123456,
    xx_fee: 1000,
    xx_ratio: 0.12345,
    xx_count: 10,
    xx_code: '01234',
  });
  assert.equal(kept.status, 204, JSON.stringify(kept.body));
  const [row] = await fixture.rows();
  assert.deepEqual(
    [row.xx_share, row.xx_fee, row.xx_ratio, row.xx_count, row.xx_code],
    [99.1235, 1000, 0.123, 10, '01234'],
  );
});

// @test-kind compatibility+observation: a changed MaxValue bounds the next write (the documented contract of the file tag); the code and text of the refusal are those recorded for a decimal outside its declared range (a hosted organization, 2026-12-24, two agreeing runs, as dataverse-currency.test.mjs restates them for the rate of a currency), restated here on an invented table
test('a limit changed through the metadata API bounds the next write', async (t) => {
  const fixture = await setup(t);
  assert.equal((await fixture.write({ xx_share: 50, xx_code: '01234' })).status, 204);
  await fixture.made(
    'PUT',
    `${ATTRIBUTES}(LogicalName='xx_share')`,
    fixture.column('DecimalAttributeMetadata', 'xx_share', {
      LogicalName: 'xx_share',
      MinValue: 0,
      MaxValue: 10,
      Precision: 4,
    }),
  );
  assert.deepEqual(await fixture.refused({ xx_share: 50 }), range('xx_share', '50', 'System.Decimal', '0 to 10'));
  assert.equal((await fixture.write({ xx_share: 10 })).status, 204);
});
