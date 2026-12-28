// How the Dataverse connector of server logic reads the query of RetrieveMultipleRecords. Every name here is invented.
// @test-kind observation: paqvilo-developer online-behaviour-parity list-zt-other section 3, two agreeing runs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { runExportedServerLogic } from '../lib/exported-operations.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ROLE = '88888888-8888-4888-8888-888888888801';
const fetchXml = (attributes) =>
  'fetchXml=' +
  encodeURIComponent(
    `<fetch ${attributes}><entity name="x_row"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>`,
  );

/** read(query) runs one server logic that hands `query` to the connector; the table has no Web API site setting. */
async function connector(t, { hosted = true, roles = ['Reader'] } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'server-logic-connector-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x_logic.js');
  await fs.writeFile(
    file,
    "function get(){return Server.Connector.Dataverse.RetrieveMultipleRecords('x_rows', Server.Context.Body);}",
  );
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_row: {
          entitySet: 'x_rows',
          idColumn: 'x_rowid',
          nameColumn: 'x_name',
          fields: { x_name: { dataverseType: 'nvarchar' } },
        },
      },
      tables: {
        x_row: [1, 2, 3, 4].map((n) => ({ x_rowid: `88888888-8888-4888-8888-88888888881${n}`, x_name: `r${n}` })),
      },
      permissions: [{ id: 'rows', entity: 'x_row', scope: 'global', roles: ['Reader'], operations: ['read'] }],
      settings: { permissionMode: 'enforce' },
    },
  });
  const record = { name: 'x_logic', file: await fs.realpath(file) };
  return async (body) =>
    JSON.parse(
      await runExportedServerLogic({
        record,
        portal: { settings: {} },
        store,
        identity: { id: 'person', roles, roleIds: [ROLE] },
        body,
        hosted,
        siteUrl: 'https://portal.invalid',
        timeout: 5000,
      }),
    );
}
const names = ({ Body }) => JSON.parse(Body).value.map((row) => row.x_name);
const failure = (StatusCode, ReasonPhrase, detail) => ({
  StatusCode,
  Body: null,
  IsSuccessStatusCode: false,
  ReasonPhrase,
  ServerError: true,
  ServerErrorMessage: `Error executing GET request to 'x_rows': ${detail}`,
  Headers: null,
});

test('the connector returns every row of a FetchXML query with top', async (t) => {
  for (const hosted of [true, false]) {
    const read = await connector(t, { hosted });
    for (const attributes of ['', 'top="2"', 'top="0"']) {
      const answer = await read(fetchXml(attributes));
      assert.equal(answer.StatusCode, 200, attributes);
      assert.deepEqual(names(answer), ['r1', 'r2', 'r3', 'r4'], attributes);
      const body = JSON.parse(answer.Body);
      assert.equal(body['@Microsoft.Dynamics.CRM.morerecords'], undefined);
      assert.equal(body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'], undefined);
    }
  }
});

test('top beside a paging attribute answers 500 with the message and neither body nor headers', async (t) => {
  const read = await connector(t);
  for (const [name, attributes] of [
    ['count', 'top="2" count="3"'],
    ['page', 'top="2" page="1"'],
    ['returntotalrecordcount', 'top="2" returntotalrecordcount="true"'],
  ])
    assert.deepEqual(
      await read(fetchXml(attributes)),
      failure(500, 'Internal Server Error', `The top attribute can't be specified with paging attribute ${name}`),
    );
});

test('count pages the query, and OData $top and $count work', async (t) => {
  const read = await connector(t);
  const first = await read(fetchXml('count="2"'));
  assert.deepEqual(names(first), ['r1', 'r2']);
  assert.equal(JSON.parse(first.Body)['@Microsoft.Dynamics.CRM.morerecords'], true);
  assert.ok(JSON.parse(first.Body)['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie']);
  assert.deepEqual(names(await read(fetchXml('count="2" page="2"'))), ['r3', 'r4']);
  const odata = '$select=x_name&$orderby=x_name&$top=2';
  assert.deepEqual(names(await read(odata)), ['r1', 'r2']);
  const counted = await read(`${odata}&$count=true`);
  assert.deepEqual(names(counted), ['r1', 'r2']);
  assert.equal(JSON.parse(counted.Body)['@odata.count'], 4);
  assert.equal(JSON.parse(counted.Body)['@Microsoft.Dynamics.CRM.totalrecordcount'], 4);
});

test('a leading question mark is part of the name of the first option and refuses it', async (t) => {
  const read = await connector(t);
  const reason = '{"error":{"code":"9004010B","message":"The ?$select query parameter is not supported"}}';
  assert.deepEqual(await read('?$select=x_name&$top=2'), failure(400, reason, reason));
});

// @test-kind security: leaving top out of a query opens no table to a caller without its permission
test('a caller without the table permission reads no row with top', async (t) => {
  for (const hosted of [true, false]) {
    const read = await connector(t, { hosted, roles: [] });
    const [plain, top] = [await read(fetchXml('')), await read(fetchXml('top="2"'))];
    assert.equal(top.StatusCode, plain.StatusCode);
    assert.deepEqual(JSON.parse(top.Body).value ?? [], []);
    assert.doesNotMatch(JSON.stringify(top), /\br[1-4]\b/);
  }
});

// @test-kind contract: the local response mode answers the same refusals in its own envelope
test('the local response mode refuses the same queries with the plain message', async (t) => {
  const read = await connector(t, { hosted: false });
  const top = await read(fetchXml('top="2" count="3"'));
  assert.deepEqual(
    [top.StatusCode, top.ReasonPhrase, top.Headers],
    [500, "The top attribute can't be specified with paging attribute count", {}],
  );
  const prefixed = await read('?$select=x_name');
  assert.deepEqual(
    [prefixed.StatusCode, prefixed.ReasonPhrase],
    [400, 'The ?$select query parameter is not supported'],
  );
});
