// @test-kind observation: operation answers checked against the private live runs of 2026-12-19 (dec17-lead cov3-operations 1797639396738 and cov3-operations-defs 1797639826792; step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f1';
const SECRET = 'PAQVILO_OPERATIONS_R3_LIVE_TEST_SECRET';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    dataverseMetadata: { schemaName: 'x_Item' },
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_item = [
    { x_itemid: '20000000-0000-4000-8000-0000000000f1', x_name: 'alpha' },
    { x_itemid: '20000000-0000-4000-8000-0000000000f2', x_name: 'beta' },
  ];
  return state;
}

async function start(t, state = fixtureState()) {
  const session = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state,
    extensions: [...EXTENSIONS, { name: 'customapi', install: (host) => installCustomApis(host) }],
  });
  return { send: jsonRequests(session) };
}

const refusal = (answer, status, code, message) => {
  assert.equal(answer.status, status, answer.text);
  assert.deepEqual([answer.json?.error?.code, answer.json?.error?.message], [code, message]);
};
const alias = (value) => encodeURIComponent(JSON.stringify(value));

// Live r3-metadata-changes-in-string-array and its .not-in step (an AttributeQuery condition).
test('RetrieveMetadataChanges refuses a string array written as one string, in the entity and the attribute query', async (t) => {
  const { send } = await start(t);
  const array = { Type: 'System.String[]', Value: '["x_item","x_other"]' };
  const condition = (Value) => ({
    FilterOperator: 'And',
    Conditions: [{ PropertyName: 'LogicalName', ConditionOperator: 'In', Value }],
  });
  refusal(
    await send(
      'GET',
      `RetrieveMetadataChanges(Query=@q)?@q=${alias({ Criteria: condition(array), Properties: { AllProperties: false, PropertyNames: ['LogicalName'] } })}`,
    ),
    400,
    '0x80060888',
    `Invalid string array '["x_item","x_other"]'.`,
  );
  const query = {
    Criteria: condition({ Type: 'System.String', Value: 'x_item' }),
    Properties: { AllProperties: false, PropertyNames: ['LogicalName', 'Attributes'] },
    AttributeQuery: { Criteria: condition({ Type: 'System.String[]', Value: '["x_name"]' }) },
  };
  refusal(
    await send('GET', `RetrieveMetadataChanges(Query=@q)?@q=${alias(query)}`),
    400,
    '0x80060888',
    `Invalid string array '["x_name"]'.`,
  );
});

// Live r3-relationship-eligibility-intersect.unknown-referenced and .unknown-referencing.
test('the valid-entities functions refuse a table name the metadata cache does not know', async (t) => {
  const { send } = await start(t);
  const miss = "The entity with a name = 'x_none' with namemapping = 'Logical' was not found in the MetadataCache.";
  refusal(await send('GET', "GetValidReferencedEntities(ReferencingEntityName='x_none')"), 400, '0x80041102', miss);
  refusal(await send('GET', "GetValidReferencingEntities(ReferencedEntityName='x_none')"), 400, '0x80041102', miss);
});

// Live r3-track-changes-standard-table: the cookie of a tracked page names contact as Contact.
test('a tracked page cookie names the table by its SchemaName', async (t) => {
  const { send } = await start(t);
  const page = await send('GET', 'x_items?$select=x_name', undefined, {
    prefer: 'odata.track-changes,odata.maxpagesize=1',
  });
  assert.equal(page.status, 200, page.text);
  assert.match(page.json['@odata.nextLink'], /pagingcookie=%22%253ccookie%253e%253cx_Item%2520minTimestamp/);
});
