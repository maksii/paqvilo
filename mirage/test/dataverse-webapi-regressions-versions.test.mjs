// @test-kind observation: OData-Version admission of the direct Dataverse Web API as recorded native answers show it (412 0x80060888 with the platform text, cited in dataverse-routing-errors), over loopback HTTP on an invented schema
// The OData-Version and OData-MaxVersion headers of a direct Web API request: which versions are admitted, when the
// refusal comes, and the form of an answer to a client that accepts OData 4.01.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi } from './support/dataverse-query-rules.mjs';

const refusal = (version) => ({
  code: '0x80060888',
  message: `The value '${version}' of the OData-Version HTTP header is invalid. Only '4.0' and '4.01' are supported as values for the OData-Version header.`,
});

test('OData-Version is read trimmed, and an empty or older version is refused with 412', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = 'widgets?$select=name&$top=1';
  for (const version of [' 4.0 ', '4.01', '\t4.01'])
    assert.equal((await get(read, { 'OData-Version': version })).status, 200, JSON.stringify(version));
  for (const version of ['', '3.0', '4', '4.1']) {
    const answer = await get(read, { 'OData-Version': version });
    assert.equal(answer.status, 412, JSON.stringify(version));
    assert.deepEqual(answer.json.error, refusal(version));
    assert.equal(answer.headers.get('odata-version'), '4.0');
  }
});

// @test-kind unproven: dataverse-api.mjs answers the OData-Version refusal after the caller is known (so it carries the caller's limits); no capture of an anonymous request with a bad version is cited
test('the OData-Version refusal comes after authentication: an anonymous request is answered 401', async (t) => {
  const { base } = await queryRulesApi(t);
  const anonymous = await fetch(`${base}widgets`, { headers: { 'OData-Version': '3.0' } });
  await anonymous.arrayBuffer();
  assert.equal(anonymous.status, 401);
});

// @test-kind compatibility: OData JSON Format 4.01 section 4.5 (control information may omit the odata. prefix when the client accepts 4.01 through OData-MaxVersion) and OData Protocol 4.01 section 8.1.5 (the response states the version it is written in)
test('a client that accepts OData 4.01 gets a 4.01 answer with unprefixed control information', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = 'widgets?$select=name&$top=1';
  const plain = await get(read, { 'OData-MaxVersion': '4.0' });
  assert.equal(plain.headers.get('odata-version'), '4.0');
  assert.deepEqual(Object.keys(plain.json), ['@odata.context', 'value']);
  assert.deepEqual(Object.keys(plain.json.value[0]), ['@odata.etag', 'name', 'widgetid']);

  const newer = await get(read, { 'OData-MaxVersion': ' 4.01 ' });
  assert.equal(newer.status, 200);
  assert.equal(newer.headers.get('odata-version'), '4.01');
  assert.deepEqual(Object.keys(newer.json), ['@context', 'value']);
  assert.equal(newer.json['@context'], plain.json['@odata.context']);
  assert.deepEqual(Object.keys(newer.json.value[0]), ['@etag', 'name', 'widgetid']);
  assert.equal(newer.json.value[0]['@etag'], plain.json.value[0]['@odata.etag']);

  // Without control information there is nothing to rename, and the answer still states 4.01.
  const none = await get(read, { 'OData-MaxVersion': '4.01', accept: 'application/json;odata.metadata=none' });
  assert.equal(none.headers.get('odata-version'), '4.01');
  assert.deepEqual(none.json, { value: [{ name: 'w1', widgetid: plain.json.value[0].widgetid }] });
});
