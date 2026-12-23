// @test-kind observation: any, all and plain filters over an unsecured column with empty values, Dataverse Web API (recorded 2026-12-23, two runs, the same rows for a user and the administrator)
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `77777777-7777-4777-8777-000000000${String(n).padStart(3, '0')}`;
const text = { dataverseType: 'nvarchar' };
// The notes of the children of each parent; I4 has none.
const NOTES = [[null, 'B', 'C', 'A', 'B', 'D'], [null, 'A'], ['A'], [], ['B'], [null], [null, 'B']];
const CALLERS = ['user', 'admin'];

let organization;

before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_NULL_LAMBDAS',
    apps: { admin: APPS.admin, user: { appId: '88888888-8888-4888-8888-888888888880', role: 'System Customizer' } },
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: { x_name: text },
        relationships: { x_parts: { entity: 'x_part', from: 'x_itemid', to: 'x_item', many: true } },
      },
      x_part: {
        logicalName: 'x_part',
        entitySet: 'x_parts',
        idColumn: 'x_partid',
        nameColumn: 'x_name',
        fields: { x_name: text, x_note: text, x_item: { dataverseType: 'lookup', targets: ['x_item'] } },
      },
    },
  });
  const { store } = organization;
  await store.transact(() => {
    store.state.tables.x_item = NOTES.map((_, index) => ({ x_itemid: id(index), x_name: `I${index + 1}` }));
    store.state.tables.x_part = NOTES.flatMap((notes, parent) =>
      notes.map((x_note, index) => ({
        x_partid: id(100 + parent * 10 + index),
        x_name: `K${parent + 1}${index}`,
        x_note,
        x_item: { id: id(parent), logical_name: 'x_item' },
      })),
    );
  });
});
after(() => organization?.close());

async function rows(who, set, select, filter) {
  const route = `${set}?$select=${select}&$filter=${encodeURIComponent(filter)}`;
  const { status, body, text: answer } = await organization.call(who, 'GET', route);
  assert.equal(status, 200, answer);
  return body.value.map((row) => row[select]);
}

test('any and all settle a child with an empty column', async () => {
  for (const [condition, any, notAny, all, notAll] of [
    ["p/x_note gt 'A'", 'I1,I5,I7', 'I2,I3,I4,I6', 'I5', 'I1,I2,I3,I6,I7'],
    ["p/x_note ne 'A'", 'I1,I2,I5,I6,I7', 'I3,I4', 'I5,I6,I7', 'I1,I2,I3'],
    ["p/x_note eq 'A'", 'I1,I2,I3', 'I4,I5,I6,I7', 'I3', 'I1,I2,I5,I6,I7'],
    ["not (p/x_note gt 'A')", 'I1,I2,I3', null, 'I3', null],
  ])
    for (const [lambda, expected] of [
      [`x_parts/any(p:${condition})`, any],
      [`not x_parts/any(p:${condition})`, notAny],
      [`x_parts/all(p:${condition})`, all],
      [`not x_parts/all(p:${condition})`, notAll],
    ])
      for (const who of expected === null ? [] : CALLERS)
        assert.equal((await rows(who, 'x_items', 'x_name', lambda)).join(), expected, `${who} ${lambda}`);
});

test('a plain filter counts an empty column as different, but not as not greater', async () => {
  const different = [null, 'B', 'C', 'B', 'D', null, 'B', null, null, 'B'];
  for (const [filter, notes] of [
    ["x_note ne 'A'", different],
    ["not contains(x_note,'A')", different],
    ["not (x_note eq 'A')", different],
    ["not (x_note gt 'A')", ['A', 'A', 'A']],
  ])
    for (const who of CALLERS)
      assert.deepEqual(await rows(who, 'x_parts', 'x_note', filter), notes, `${who} ${filter}`);
});
