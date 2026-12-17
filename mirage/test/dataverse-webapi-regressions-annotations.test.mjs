// @test-kind observation: FormattedValue annotations of a choice value that has no option, read through the direct Dataverse Web API; the null annotation of a row is the rule mirage/lib/dataverse-records.mjs formatRow states for the platform (a value of -1, for example); invented schema
// Regressions for a choice value without an option label: a collection or row read answers its FormattedValue as null, and a FetchXML row, which drops null values, leaves the annotation out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET } from './support/dataverse-query-rules.mjs';

const FORMATTED = 'kind@OData.Community.Display.V1.FormattedValue';
const ANNOTATIONS = { prefer: 'odata.include-annotations="*"' };
// Kind 3 is no option of the choice (1 Zinc, 2 Brass): w2 and w3 hold it.
const unlabelled = {
  configure: (state) => {
    state.tables.widget[1].kind = 3;
    state.tables.widget[2].kind = 3;
  },
};

test('a choice value without an option answers a null FormattedValue in a collection and a row', async (t) => {
  const { get } = await queryRulesApi(t, unlabelled);
  const collection = await get('widgets?$select=name,kind&$orderby=name', ANNOTATIONS);
  assert.equal(collection.status, 200);
  assert.deepEqual(
    collection.json.value.map((row) => [row.name, row.kind, row[FORMATTED]]),
    [
      ['w1', 1, 'Zinc'],
      ['w2', 3, null],
      ['w3', 3, null],
    ],
  );
  const row = await get(`widgets(${WIDGET(3)})?$select=kind`, ANNOTATIONS);
  assert.equal(row.json.kind, 3);
  assert.equal(Object.hasOwn(row.json, FORMATTED), true);
  assert.equal(row.json[FORMATTED], null);
  // Without the preference no annotation is written.
  const plain = await get(`widgets(${WIDGET(3)})?$select=kind`);
  assert.equal(Object.hasOwn(plain.json, FORMATTED), false);
});

// @test-kind unproven: local model; a FetchXML row of the Web API omits null values (mirage/lib/webapi-format.mjs formatFetchRow), and the FormattedValue of a value without an option is null, so it is left out; no capture of this case is cited
test('a FetchXML row leaves out the FormattedValue of a choice value without an option', async (t) => {
  const { get } = await queryRulesApi(t, unlabelled);
  const res = await get(
    `widgets?${fetchXml('<attribute name="name"/><attribute name="kind"/><order attribute="name"/>')}`,
    ANNOTATIONS,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.json.value.map((row) => [row.name, row.kind, Object.hasOwn(row, FORMATTED) ? row[FORMATTED] : 'absent']),
    [
      ['w1', 1, 'Zinc'],
      ['w2', 3, 'absent'],
      ['w3', 3, 'absent'],
    ],
  );
});
