// @test-kind observation: the direct Dataverse Web API reads at most ten collection-valued expansions per query and names the eleventh, also for $expand=* over the collections a row links (live open24 star.021 to .030, recorded 2026-12-17); invented schema
// The limit on expanding collections: ten collection-valued navigations per query, named or brought by a star from the
// collections a registered metadata document says a row links (linkedCollections).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emptyState } from '../lib/data.mjs';
import { validateDataverseMetadataDocument } from '../lib/dataverse-metadata-document.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000b7';
const ITEM = '40000000-0000-4000-8000-000000000001';
const CHILD = '50000000-0000-4000-8000-000000000001';
const text = { dataverseType: 'nvarchar' };
// Twelve one-to-many navigations from x_item to x_child: x_item_children_01 to _12.
const NAVIGATIONS = Array.from({ length: 12 }, (_, at) => `x_item_children_${String(at + 1).padStart(2, '0')}`);
// The collections the registered document says an x_item row links: the twelve above and three Mirage has no table for.
const LINKED = [...NAVIGATIONS.slice(0, 8), 'x_item_notes', 'x_item_tasks', 'x_item_posts', ...NAVIGATIONS.slice(8)];

function state() {
  const s = emptyState();
  s.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    schemaComplete: true,
    fields: { x_name: text },
    relationships: Object.fromEntries(
      NAVIGATIONS.map((name) => [name, { entity: 'x_child', from: 'x_itemid', to: 'x_itemid', many: true }]),
    ),
  };
  s.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    schemaComplete: true,
    fields: { x_name: text, x_itemid: { dataverseType: 'lookup', targets: ['x_item'] } },
    relationships: { x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false } },
  };
  s.tables.x_item = [{ x_itemid: ITEM, x_name: 'i1' }];
  s.tables.x_child = [{ x_childid: CHILD, x_name: 'c1', x_itemid: ITEM }];
  return s;
}

const csdl =
  '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">' +
  '<edmx:DataServices><Schema Namespace="Microsoft.Dynamics.CRM"><EntityType Name="x_item" /><EntityType Name="x_child" />' +
  '<EntityContainer Name="System"><EntitySet Name="x_items" EntityType="Microsoft.Dynamics.CRM.x_item" />' +
  '<EntitySet Name="x_children" EntityType="Microsoft.Dynamics.CRM.x_child" /></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>';
const metadataDocument = () =>
  validateDataverseMetadataDocument({
    version: 1,
    evidence: 'Invented document',
    metadataVersion: '4711',
    sha256: createHash('sha256').update(csdl).digest('hex'),
    document: csdl,
    linkedCollections: { x_item: LINKED },
  });

let secrets = 0;
async function expandApi(t, { document = null } = {}) {
  const variable = `PAQ_EXPAND_LIMITS_SECRET_${process.pid}_${++secrets}`;
  const { api, token } = await signedInDataverse(t, {
    app: APP,
    secret: variable,
    state: state(),
    settings: { tds: { enabled: false } },
    metadataDocument: document,
  });
  return async (path) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, json: await response.json() };
  };
}

const answer = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const limit = (name) => [
  400,
  '0x80060888',
  `Limit of number of '10' properties allowed for $expand on one-to-many/many-to-many relationship exceeded at property ${name}.`,
];
const expandOf = (names) => names.map((name) => `${name}($select=x_name)`).join(',');

// Recorded: open24 star.021 to .030 (the limit names the eleventh collection in the order the query reads them).
test('a collection read expands at most ten collections and names the eleventh', async (t) => {
  const get = await expandApi(t);
  const ten = await get(`x_items?$select=x_name&$expand=${expandOf(NAVIGATIONS.slice(0, 10))}`);
  assert.equal(ten.status, 200);
  assert.equal(ten.json.value[0].x_item_children_10.length, 1);
  assert.deepEqual(
    answer(await get(`x_items?$select=x_name&$expand=${expandOf(NAVIGATIONS.slice(0, 11))}`)),
    limit('x_item_children_11'),
  );
  const reversed = [...NAVIGATIONS].reverse();
  assert.deepEqual(answer(await get(`x_items?$select=x_name&$expand=${expandOf(reversed)}`)), limit(reversed[10]));
});

// Recorded: open24 star.021 to .030 (a star brings every collection a row links, also those Mirage has no table for).
test('a star over more than ten linked collections is refused by the name of the eleventh', async (t) => {
  const get = await expandApi(t, { document: metadataDocument() });
  assert.deepEqual(answer(await get('x_items?$select=x_name&$expand=*')), limit(LINKED[10]));
  // A named collection beside the star counts first; the star adds the linked ones not named.
  assert.deepEqual(
    answer(await get(`x_items?$select=x_name&$expand=${NAVIGATIONS[11]}($select=x_name),*`)),
    limit(LINKED[9]),
  );
});
