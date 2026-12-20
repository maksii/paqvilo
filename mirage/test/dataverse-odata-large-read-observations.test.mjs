// @test-kind observation: OData reads of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov4-odata-query/1797644874008, steps cited per test); invented schema, not replay cases
// The organization's own privileges beside the ones Mirage seeds, managed property columns of an aggregate, and $levels on a
// row read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, keyRulesApi } from './support/dataverse-key-rules.mjs';

// An imported privilege carries its native row id; Mirage's own privileges for the invented tables stand beside it.
const IMPORTED = [
  ['a0000000-0000-4000-8000-000000000001', 'prvReadImported'],
  ['a0000000-0000-4000-8000-000000000002', 'prvWriteImported'],
].map(([privilegeid, name], index) => ({
  privilegeid,
  privilegerowid: privilegeid,
  name,
  accessright: index ? 2 : 1,
  canbebasic: false,
  canbelocal: false,
  canbedeep: false,
  canbeglobal: true,
}));
const withImported = (s) => {
  s.tables.privilege = IMPORTED.map((row) => ({ ...row }));
};

test('the privileges of the organization are read, counted and grouped without the ones Mirage seeds', async (t) => {
  const { send, rows } = await keyRulesApi(t, { configure: withImported });
  assert.ok(rows('privilege').length > IMPORTED.length);
  // large.collectionFirstPage, large.countSegment
  const listed = await send('GET', 'privileges?$select=name&$count=true');
  assert.equal(listed.status, 200);
  assert.equal(listed.json['@odata.count'], IMPORTED.length);
  assert.deepEqual(listed.json.value.map((row) => row.name).sort(), ['prvReadImported', 'prvWriteImported']);
  assert.equal((await send('GET', 'privileges/$count')).text, `\uFEFF${IMPORTED.length}`);
  // large.applyAggregateCountOverCap: a managed property column follows the aggregate without a value.
  const counted = await send('GET', 'privileges?$apply=aggregate($count%20as%20n)');
  assert.deepEqual(counted.json.value, [{ n: IMPORTED.length, iscustomizable: null }]);
  // large.applyGroupbyOverCap
  const grouped = await send('GET', 'privileges?$apply=groupby((name))');
  assert.deepEqual(
    grouped.json.value.map((row) => [row.name, row.iscustomizable]),
    [
      ['prvReadImported', null],
      ['prvWriteImported', null],
    ],
  );
});

test('a privilege list of Mirage alone is read whole', async (t) => {
  const { send, rows } = await keyRulesApi(t);
  const listed = await send('GET', 'privileges?$select=name&$count=true');
  assert.equal(listed.json['@odata.count'], rows('privilege').length);
});

const withParent = (s) => {
  s.mappings.widget.fields.parentid = { dataverseType: 'lookup', targets: ['widget'] };
  s.mappings.widget.relationships.parentid = { entity: 'widget', from: 'parentid', to: 'widgetid', many: false };
  s.mappings.widget.relationships.widget_children = { entity: 'widget', from: 'widgetid', to: 'parentid', many: true };
  s.tables.widget[1].parentid = WIDGET(1);
};

test('a row read takes $levels on a navigation to its own table and expands one level', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withParent });
  // expand.levelsKeyedSameType.lookupMax
  const parent = await send('GET', `widgets(${WIDGET(2)})?$select=name&$expand=parentid($select=name;$levels=max)`);
  assert.equal(parent.status, 200);
  assert.equal(parent.json.parentid.name, 'w1');
  // expand.levelsKeyedSameType
  const children = await send(
    'GET',
    `widgets(${WIDGET(1)})?$select=name&$expand=widget_children($select=name;$levels=1)`,
  );
  assert.equal(children.status, 200);
  assert.deepEqual(
    children.json.widget_children.map((row) => row.name),
    ['w2'],
  );
  // A collection still refuses it (live cov-odata-query expand.levels.selfLookup).
  const listed = await send('GET', 'widgets?$select=name&$expand=widget_children($select=name;$levels=1)');
  assert.equal(listed.status, 400);
});
