// @test-kind observation: RetrieveUnpublished and RetrieveUnpublishedMultiple on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open27 bound.045 and open29 plain.094); invented rows, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyRulesApi } from './support/dataverse-key-rules.mjs';

const FORM = (n) => `60000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const text = { dataverseType: 'nvarchar' };
const configure = (state) => {
  state.mappings.systemform = {
    logicalName: 'systemform',
    entitySet: 'systemforms',
    idColumn: 'formid',
    nameColumn: 'name',
    fields: { name: text, description: text },
  };
  state.tables.systemform = [1, 2, 3].map((n) => ({
    formid: FORM(n),
    name: `form ${n}`,
    description: n === 2 ? 'second' : null,
  }));
};
const SELECT = '$select=name,description';

test('an unpublished read leaves empty columns out, a published one keeps them', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  const published = await send('GET', `systemforms(${FORM(1)})?${SELECT}`);
  assert.equal(published.json.description, null);
  const one = await send('GET', `systemforms(${FORM(1)})/Microsoft.Dynamics.CRM.RetrieveUnpublished()?${SELECT}`);
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json.name, 'form 1');
  assert.equal('description' in one.json, false);
  const many = await send('GET', `systemforms/Microsoft.Dynamics.CRM.RetrieveUnpublishedMultiple()?${SELECT}`);
  assert.equal(many.status, 200, many.text);
  const described = many.json.value.filter((row) => 'description' in row).map((row) => row.name);
  assert.deepEqual(described, ['form 2']);
});

test('$top is the page size of unpublished rows, and the next link repeats the call as it was written', async (t) => {
  const { send, base } = await keyRulesApi(t, { configure });
  for (const call of ['', '()']) {
    const path = `systemforms/Microsoft.Dynamics.CRM.RetrieveUnpublishedMultiple${call}`;
    const first = await send('GET', `${path}?$select=name&$top=2`);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.value.length, 2);
    const next = first.json['@odata.nextLink'];
    assert.ok(next.startsWith(`${base}${path}?$select=name&$top=2&$skiptoken=`), next);
    const second = await send('GET', next.slice(base.length));
    assert.equal(second.status, 200, second.text);
    const names = [...first.json.value, ...second.json.value].map((row) => row.name).sort();
    assert.deepEqual(names, ['form 1', 'form 2', 'form 3']);
    assert.equal(second.json['@odata.nextLink'], undefined);
  }
});

test('an unpublished read of a version the client holds answers 304 without a body', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  const path = `systemforms(${FORM(1)})/Microsoft.Dynamics.CRM.RetrieveUnpublished()?${SELECT}`;
  const first = await send('GET', path);
  const again = await send('GET', path, { headers: { 'If-None-Match': first.json['@odata.etag'] } });
  assert.equal(again.status, 304, again.text);
  assert.equal(again.text, '');
});
