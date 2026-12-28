// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 12 recordings on the spare site (r12-spare-query-forms-a-1797704164279 and r12-spare-query-forms-b-1797704244209, both sent byte for byte as planned), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const R = (n) => `0dec1912-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PLUS = R(1);
const SPACE = R(2);
const VISITOR = R(9);

const OBSERVED = {
  webApiErrorDetails: 'odata-wrapper',
  webApiCdsErrorCode: 'cdscode',
  webApiReadResponse: 'jsonnet-indented',
  evidence: 'Invented loopback fixture for the dec17-portal round 12 recordings.',
};

// A JSON.NET portal with one enabled table the visitor may read.
async function boxSite(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r12-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${R(100)}\nadx_name: Boxes`);
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    [
      ['Webapi/x_box/enabled', 'true'],
      ['Webapi/x_box/fields', 'x_title,x_size'],
    ]
      .map(
        ([name, value], index) => `- adx_sitesettingid: ${R(200 + index)}\n  adx_name: ${name}\n  adx_value: ${value}`,
      )
      .join('\n'),
  );
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: OBSERVED,
      initial: {
        version: 1,
        mappings: {
          x_box: {
            entitySet: 'x_boxes',
            idColumn: 'x_boxid',
            nameColumn: 'x_title',
            fields: { x_title: { dataverseType: 'nvarchar' }, x_size: { dataverseType: 'int' } },
          },
        },
        tables: {
          x_box: [
            { x_boxid: PLUS, x_title: 'A+B', x_size: 1 },
            { x_boxid: SPACE, x_title: 'A B', x_size: 2 },
          ],
          contact: [{ contactid: VISITOR, fullname: 'Invented Visitor' }],
        },
        permissions: [{ id: 'x_box', entity: 'x_box', scope: 'global', roles: ['Member'], operations: ['read'] }],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, VISITOR, { roles: ['Member'] });
  return async (route) => {
    const response = await fetch(app.url + route, { headers: { cookie, Accept: 'application/json' } });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
}

const titles = (answer) => answer.json.value.map((row) => row.x_title);
const refused = (name) => ({
  status: 400,
  json: { error: { code: '9004010B', message: `The ${name} query parameter is not supported` } },
});
const EMPTY = {
  status: 400,
  json: { error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80060888' } },
};
const UNEXPECTED = {
  status: 400,
  json: { error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' } },
};

// plus-in-query and percent-encoded-option-names (a and b): a raw + reads as a space and %2B as a plus, in OData and in
// FetchXML; %24-encoded option names and a %2C between columns read as written.
test('the query string is form-decoded: + is a space, %2B a plus, %24 and %2C their characters', async (t) => {
  const call = await boxSite(t);
  const eq = (literal) => `/_api/x_boxes?$select=x_title&$filter=x_title%20eq%20%27${literal}%27`;
  assert.deepEqual(titles(await call(eq('A+B'))), ['A B']);
  assert.deepEqual(titles(await call(eq('A%2BB'))), ['A+B']);
  assert.deepEqual(titles(await call('/_api/x_boxes?$select=x_title&$filter=x_title+eq+%27A+B%27')), ['A B']);
  assert.deepEqual(titles(await call('/_api/x_boxes?%24select=x_title%2Cx_size&%24orderby=x_title&%24top=2')), [
    'A B',
    'A+B',
  ]);
  const fetchXml = encodeURIComponent(
    '<fetch><entity name="x_box"><attribute name="x_title"/><filter><condition attribute="x_title" operator="eq" value="A+B"/></filter></entity></fetch>',
  );
  assert.deepEqual(titles(await call(`/_api/x_boxes?fetchXml=${fetchXml}`)), ['A+B']);
});

// empty-option-values (a and b): an empty or blank $filter and an empty $orderby are refused by the service, a keyed
// $filter included; an empty $top is unreadable; an empty $select or $expand is ignored.
test('empty $filter and $orderby are refused, empty $select and $expand ignored', async (t) => {
  const call = await boxSite(t);
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$filter=&$top=2'), EMPTY);
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$filter=%20&$top=2'), EMPTY);
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$orderby=&$top=2'), EMPTY);
  assert.deepEqual(await call(`/_api/x_boxes(${PLUS})?$select=x_title&$filter=`), EMPTY);
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$top='), UNEXPECTED);
  assert.equal((await call('/_api/x_boxes?$select=&$expand=&$top=2')).status, 200);
  assert.equal((await call(`/_api/x_boxes(${PLUS})?$select=x_title&$expand=`)).status, 200);
});

// unknown-query-parameters (a and b): a parameter the read does not take is refused by name on the collection, the keyed
// read and a FetchXML read, before a repeated name; a repeated system option is unreadable. r12-spare-pcf-options a and b:
// a segment without "=" has no name and the message keeps its placeholder.
test('a parameter the read does not take is refused by name, also when repeated', async (t) => {
  const call = await boxSite(t);
  const key = `/_api/x_boxes(${PLUS})?$select=x_title`;
  for (const [suffix, name] of [
    ['&_=1734567890123', '_'],
    ['&$format=json', '$format'],
    ['&$foo=1', '$foo'],
    ['&x=1', 'x'],
    ['&x=1&x=1', 'x'],
  ]) {
    assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$top=2' + suffix), refused(name), suffix);
    assert.deepEqual(await call(key + suffix), refused(name), suffix);
  }
  const fetchXml = encodeURIComponent('<fetch><entity name="x_box"><attribute name="x_title"/></entity></fetch>');
  assert.deepEqual(await call(`/_api/x_boxes?fetchXml=${fetchXml}&_=1`), refused('_'));
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$filter=x_title%20eq%20%27A&B%27'), refused('{0}'));
  assert.deepEqual(await call('/_api/x_boxes?$select=x_title&$select=x_size'), UNEXPECTED);
  assert.deepEqual(await call(`${key}&$select=x_size`), UNEXPECTED);
  assert.deepEqual(titles(await call('/_api/x_boxes?$select=x_title&$filter=x_title%20eq%20@p1&@p1=%27A%2BB%27')), [
    'A+B',
  ]);
});
