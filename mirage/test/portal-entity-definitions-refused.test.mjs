// @test-kind observation: paqvilo-developer webapi-contract-parity r10-spare-defs-page-a-1797680950854 and -b-1797681012427 (the home page and a page hosting a code component, 2026-12-19), r9-spare-defs-a-1797674901164/-b-1797674941039 and r9-demo-defs-a-1797674975951/-b-1797675029692 (two sites): every EntityDefinitions read with the host header answers 403 9004010E "Configuration table {0} is not supported.", without it 404 9004010C; invented schema
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetadataService } from '../lib/dataverse-metadata.mjs';
import { webApiErrorResponse } from '../lib/webapi-handler.mjs';
import { portalEntityDefinition } from '../lib/portal-entity-definitions.mjs';

const ORIGIN = 'http://127.0.0.1:5000';
const metadata = createMetadataService({
  organizationId: '00000000-0000-4000-8000-000000000001',
  schema: null,
  mappings: {
    x_part: {
      entitySet: 'x_parts',
      idColumn: 'x_partid',
      nameColumn: 'x_label',
      fields: { x_label: { dataverseType: 'nvarchar' }, x_kind: { dataverseType: 'picklist' } },
    },
  },
});
const contact = { id: 'c0000000-0000-4000-8000-000000000002', contactId: 'c0000000-0000-4000-8000-000000000002' };
const portal = (observed) => ({ settings: {}, observed, webApiEntities: { x_part: { fields: {} } } });
const host = (table) => ({
  'pcf-entity-logical-name': table,
  'x-requested-with': 'XMLHttpRequest',
  'content-type': 'application/json',
  accept: '*/*',
});

async function answer(path, headers, observed) {
  try {
    const { status } = await portalEntityDefinition({
      method: 'GET',
      url: new URL(path, ORIGIN),
      origin: ORIGIN,
      identity: contact,
      metadata,
      portal: portal(observed),
      headers,
    });
    return { status };
  } catch (error) {
    const { status, body } = webApiErrorResponse(error);
    return { status, body };
  }
}

const REFUSED = {
  status: 403,
  body: { error: { code: '9004010E', message: 'Configuration table {0} is not supported.' } },
};
const columns =
  "/_api/EntityDefinitions(LogicalName='x_part')?$expand=Attributes($filter=LogicalName%20eq%20%27x_label%27%20or%20LogicalName%20eq%20%27x_kind%27)";

test('a read with the host header is refused whatever its table, query or token', async () => {
  const shapes = [
    [columns, host('x_part')],
    ["/_api/EntityDefinitions(LogicalName='x_part')", host('x_part')],
    ["/_api/EntityDefinitions(LogicalName='x_part')?$select=LogicalName,EntitySetName", host('x_part')],
    // A header naming another table, a table outside the export and the token today's host sends.
    [columns, host('x_other')],
    [
      "/_api/EntityDefinitions(LogicalName='x_absent')?$expand=Attributes($filter=LogicalName%20eq%20%27x_label%27)",
      host('x_absent'),
    ],
    [columns, { ...host('x_part'), __requestverificationtoken: 'fixture-token' }],
  ];
  for (const [path, headers] of shapes) assert.deepEqual(await answer(path, headers), REFUSED, path);
});

test('without the header the read is 404 EntityMetadata; a site observed to answer gets the metadata', async () => {
  const { 'pcf-entity-logical-name': _name, ...plain } = host('x_part');
  assert.deepEqual(await answer(columns, plain), {
    status: 404,
    body: { error: { code: '9004010C', message: 'Resource not found for the segment EntityMetadata.' } },
  });
  assert.deepEqual(await answer(columns, host('x_part'), { webApiEntityDefinitions: 'answered' }), { status: 200 });
});
