// @test-kind observation: Dataverse Web API v9.2 FetchXML rows a top read without an order takes, recorded 2026-12-17 (run open5 1797477332437 and 1797503778875; step ids beside the test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET } from './support/dataverse-query-rules.mjs';

const PART_LINK = 'from="widgetid" to="widgetid"';
// SQL Server orders a uniqueidentifier by its last byte group first: this part sorts before the others.
const FIRST_PART = '50000000-0000-4000-8000-000000000000';

async function rulesApi(t, configure) {
  const { get } = await queryRulesApi(t, { configure });
  return async (body, attributes) => (await get(`widgets?${fetchXml(body, attributes)}`)).json.value;
}

// open5 columns.none.innerAttribute.no.top and columns.noAttrs.innerAttribute.no.top (both recordings); .outerAttribute.,
// .inner. and .innerAttribute.no.no read the root first.
test('a top read without an order takes the rows of an inner link with columns in the order of its key', async (t) => {
  const widgets = await rulesApi(t, (s) => {
    s.tables.part[2].partid = FIRST_PART;
  });
  const names = (rows) => rows.map((row) => [row.widgetid, row['p.name']]);
  const link = (type, columns = '<attribute name="name"/>') =>
    `<link-entity name="part" ${PART_LINK} link-type="${type}" alias="p">${columns}</link-entity>`;
  assert.deepEqual(names(await widgets(link('inner'), ' top="2"')), [
    [WIDGET(2), 'p3'],
    [WIDGET(1), 'p1'],
  ]);
  // Without top the read pages by the root key; an outer link keeps every root row and reads the root first.
  assert.deepEqual(names(await widgets(link('inner'))), [
    [WIDGET(1), 'p1'],
    [WIDGET(1), 'p2'],
    [WIDGET(2), 'p3'],
  ]);
  assert.deepEqual(names(await widgets(link('outer'), ' top="2"')), [
    [WIDGET(1), 'p1'],
    [WIDGET(1), 'p2'],
  ]);
  assert.deepEqual(
    (await widgets(link('inner', ''), ' top="2"')).map((row) => row.widgetid),
    [WIDGET(1), WIDGET(1)],
  );
});
