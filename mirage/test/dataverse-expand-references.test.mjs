// @test-kind observation: a named $select beside an expanded lookup and a $ref on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 run open24 owner.000 to owner.003, cited by assertReferences in dataverse-option-checks.mjs); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, queryRulesApi } from './support/dataverse-query-rules.mjs';

test('a named column list fails beside an expanded row and a reference; without one both are read', async (t) => {
  const { get } = await queryRulesApi(t);
  const expand = '$expand=makerid,transactioncurrencyid/$ref';
  // open24 owner.000, owner.001: the collection and the row.
  for (const path of [
    `widgets?$select=name&$filter=widgetid eq ${WIDGET(1)}&${expand}`,
    `widgets(${WIDGET(1)})?$select=name&${expand}`,
  ]) {
    const answer = await get(path);
    assert.deepEqual(
      [answer.status, answer.json?.error?.code, answer.json?.error?.message],
      [500, '0x0', 'Object reference not set to an instance of an object.'],
      path,
    );
  }
  // open24 owner.002, owner.003: without $select.
  for (const path of [`widgets?$filter=widgetid eq ${WIDGET(1)}&${expand}`, `widgets(${WIDGET(1)})?${expand}`])
    assert.equal((await get(path)).status, 200, path);
});
