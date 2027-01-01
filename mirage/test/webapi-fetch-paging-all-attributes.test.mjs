// @test-kind observation: dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 (paqvilo-developer webapi-contract-parity): FetchXML top="abc" and top="5001", and count="1" with $count=true, answered 500 9004010A "An unexpected error occurred while processing the request"; <all-attributes/> on a table with a column list answered 403 90040101 "Attribute All Columns in table pqpcf_item is not enabled for Web Api." (observed webApiFetchAllAttributes refused); invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1902-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = { 'Webapi/x_part/enabled': 'true', 'Webapi/x_part/fields': 'x_name' };
const state = () => ({
  mappings: {
    x_part: {
      entitySet: 'x_parts',
      idColumn: 'x_partid',
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar', maxLength: 100 },
        x_code: { dataverseType: 'nvarchar', maxLength: 100 },
      },
    },
  },
  tables: {
    x_part: [
      { x_partid: G(1), x_name: 'Bolt', x_code: 'B' },
      { x_partid: G(2), x_name: 'Nut', x_code: 'N' },
    ],
  },
  permissions: [{ id: 'parts', entity: 'x_part', scope: 'global', roles: ['Member'], operations: ['read'] }],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const fetch = (attrs, body = '<attribute name="x_name"/><order attribute="x_name"/>', query = '') =>
  `/_api/x_parts?fetchXml=${encodeURIComponent(`<fetch${attrs}><entity name="x_part">${body}</entity></fetch>`)}${query}`;
const code = (answer) => [answer.status, answer.json?.error?.code];

test('the portal refuses a FetchXML top it cannot read and a count page size with $count=true', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'fetch-paging' });
  assert.deepEqual(code(await call(fetch(' top="abc"'))), [500, '9004010A']);
  assert.deepEqual(code(await call(fetch(' top="5001"'))), [500, '9004010A']);
  assert.deepEqual(code(await call(fetch(' count="1"', undefined, '&$count=true'))), [500, '9004010A']);
  // A readable top and a count without $count are answered.
  assert.equal((await call(fetch(' top="5000"'))).status, 200);
  const paged = await call(fetch(' count="1"'));
  assert.equal(paged.status, 200);
  assert.deepEqual(
    paged.json.value.map((row) => row.x_name),
    ['Bolt'],
  );
});

// @test-kind contract: Prefer paging, authored page sizes and optional totals share the validated fetch attributes.
test('a preferred FetchXML page size preserves authored paging, totals and malformed-query errors', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'fetch-prefer' });
  const read = (url) => call(url, { headers: { Prefer: 'odata.maxpagesize=1' } });
  const preferred = await read(fetch(''));
  assert.deepEqual(
    preferred.json.value.map((row) => row.x_name),
    ['Bolt'],
  );
  assert.equal(Object.hasOwn(preferred.json, '@odata.count'), false);
  const authored = await read(fetch(' count="2" returntotalrecordcount="true"'));
  assert.deepEqual(
    authored.json.value.map((row) => row.x_name),
    ['Bolt', 'Nut'],
  );
  assert.equal(authored.json['@odata.count'], 2);
  assert.deepEqual(code(await read(fetch('', undefined, '&$count=true'))), [500, '9004010A']);
  assert.deepEqual(code(await read(fetch('', '<attribute>'))), [500, '9004010A']);
});

test('all-attributes reads a table with a column list as All Columns, with and without the former setting', async (t) => {
  const allAttributes = fetch('', '<all-attributes/>');
  for (const observed of [undefined, { webApiFetchAllAttributes: 'refused', evidence: 'invented site' }]) {
    const read = await startPortalSite(t, {
      settings: SETTINGS,
      initial: state(),
      ...(observed ? { observed } : {}),
      name: `fetch-all-${observed ? 'attributes' : 'default'}`,
    });
    const refused = await read(allAttributes);
    assert.deepEqual(code(refused), [403, '90040101']);
    assert.equal(refused.json.error.message, 'Attribute All Columns in table x_part is not enabled for Web Api.');
    // A query without any attribute reads All Columns as well (recorded live 2026-12-23, two runs).
    const unnamed = await read(fetch('', ''));
    assert.deepEqual([unnamed.status, unnamed.json.error.message], [403, refused.json.error.message]);
    // The unlisted column is in neither answer.
    assert.doesNotMatch(JSON.stringify([refused.json, unnamed.json]), /x_code/);
  }
});
