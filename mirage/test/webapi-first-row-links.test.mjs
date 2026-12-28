// @test-kind observation: two equal live runs on one site, 2026-12-24 (paqvilo-developer list-y-filecolumns RESULTS.md): the portal Web API drops link-type="matchfirstrowusingcrossapply" and names the file of a column in that link; signed-in contact with Global Read, listed columns; invented schema and files
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2401-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = G(99);
const CODE = 'WEBAPI_LINK_TYPE_IGNORED';
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const order = (n, parent, file) => ({
  x_orderid: G(n),
  x_name: `D${n}`,
  x_case: { id: G(parent), logical_name: 'x_case' },
  ...(file ? { x_file: G(50 + n), x_file_name: file } : {}),
});

async function site(t) {
  const call = await startPortalSite(t, {
    name: 'first-row-links',
    settings: {
      'Webapi/x_case/enabled': 'true',
      'Webapi/x_case/fields': 'x_caseid,x_name',
      'Webapi/x_order/enabled': 'true',
      'Webapi/x_order/fields': 'x_orderid,x_name,x_case,x_file,x_file_name',
    },
    initial: {
      mappings: {
        x_case: {
          entitySet: 'x_cases',
          idColumn: 'x_caseid',
          nameColumn: 'x_name',
          fields: { x_name: text },
          relationships: { x_case_orders: { entity: 'x_order', from: 'x_caseid', to: 'x_case', many: true } },
        },
        x_order: {
          entitySet: 'x_orders',
          idColumn: 'x_orderid',
          nameColumn: 'x_name',
          fields: {
            x_name: text,
            x_file: { dataverseType: 'file' },
            x_case: { dataverseType: 'lookup', targets: ['x_case'] },
          },
          relationships: { x_case: { entity: 'x_case', from: 'x_case', to: 'x_caseid', many: false } },
        },
      },
      tables: {
        x_case: [11, 12, 13, 14, 15].map((n) => ({ x_caseid: G(n), x_name: `C${n - 10}` })),
        x_order: [
          order(1, 11),
          order(2, 12, 'two.txt'),
          order(3, 13, 'three.txt'),
          order(4, 13),
          order(5, 14),
          order(6, 14, 'six.txt'),
        ],
      },
      permissions: ['x_case', 'x_order'].map((entity) => ({
        id: entity,
        entity,
        scope: 'global',
        roles: ['Member'],
        operations: ['read'],
      })),
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: VISITOR, contactId: VISITOR, roles: ['Member'] },
        live: {},
        endpoints: [],
      },
    },
  });
  const read = async (type, content, { alias = '', descending = '' } = {}) => {
    const link = `<link-entity name="x_order" from="x_case" to="x_caseid" link-type="${type}"${alias}>${content}</link-entity>`;
    const xml = `<fetch><entity name="x_case"><attribute name="x_name"/><order attribute="x_name"${descending}/>${link}</entity></fetch>`;
    const answer = await call(`/_api/x_cases?fetchXml=${encodeURIComponent(xml)}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    return answer.json.value;
  };
  return { call, read };
}

const FILE = '<attribute name="x_file"/>';
const FIRST = 'matchfirstrowusingcrossapply';
// The columns of the link, without their annotations.
const ofLink = (row) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => key.includes('.') && !key.includes('@')));
const byName = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));

test('a link of the type matchfirstrowusingcrossapply returns every matching child and the name of its file', async (t) => {
  const { read } = await site(t);
  const rows = await read(FIRST, FILE);
  assert.deepEqual(
    rows.map((row) => row.x_name),
    ['C1', 'C2', 'C3', 'C3', 'C4', 'C4'],
  );
  const files = (prefix) => [
    { [`${prefix}.x_file`]: G(52), [`${prefix}.x_file_x_file_name`]: 'two.txt' },
    { [`${prefix}.x_file`]: G(53), [`${prefix}.x_file_x_file_name`]: 'three.txt' },
    { [`${prefix}.x_file`]: G(56), [`${prefix}.x_file_x_file_name`]: 'six.txt' },
  ];
  const named = (answer) => answer.map(ofLink).filter((row) => Object.keys(row).length);
  assert.deepEqual(named(rows).sort(byName), files('x_order1').sort(byName));
  const attributes = Object.keys(rows[1]).filter((key) => key.endsWith('@OData.Community.Display.V1.AttributeName'));
  assert.deepEqual(attributes.map((key) => key.split('@')[0]).sort(), [
    'x_order1.x_file',
    'x_order1.x_file_x_file_name',
  ]);
  assert.deepEqual(await read('inner', FILE), rows, 'as the inner link');
  const down = await read(FIRST, FILE, { descending: ' descending="true"' });
  assert.deepEqual(
    down.map((row) => row.x_name),
    ['C4', 'C4', 'C3', 'C3', 'C2', 'C1'],
  );
  assert.deepEqual(named(await read(FIRST, FILE, { alias: ' alias="d"' })).sort(byName), files('d').sort(byName));
  const both = (await read(FIRST, `<attribute name="x_name"/>${FILE}`)).map(ofLink);
  assert.deepEqual(both.map((row) => row['x_order1.x_name']).sort(), ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']);
  assert.deepEqual(both.map((row) => row['x_order1.x_file_x_file_name'] ?? '').sort(), [
    '',
    '',
    '',
    'six.txt',
    'three.txt',
    'two.txt',
  ]);
});

// @test-kind contract: the finding is Mirage's own; its cause, the dropped link type, is the recorded one above
test('a finding names the table of a link whose type the portal drops', async (t) => {
  const { call, read } = await site(t);
  const findings = async () => {
    const { json } = await call('/_sim/api/diagnostics');
    return (json.diagnostics ?? json).filter((entry) => entry.code === CODE);
  };
  await read('inner', FILE);
  assert.deepEqual(await findings(), []);
  await read(FIRST, FILE);
  await read(FIRST, FILE, { alias: ' alias="d"' });
  const [finding, ...others] = await findings();
  assert.deepEqual(others, []);
  assert.deepEqual([finding.table, finding.readTable, finding.severity], ['x_order', 'x_case', 'warning']);
  assert.equal(finding.count, 2);
});
