// @test-kind unproven: the Parent → Contact OData failure is reported at https://olashyn.dev/server-logic-the-good-the-bad-the-ugly/ without a local hosted capture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { runExportedServerLogic } from '../lib/exported-operations.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const evidence = 'Invented project and item example';
const observed = { serverLogicParentODataError: ['item'], evidence };
const id = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const member = { roles: ['Reader'], contactId: id(1) };

// @test-kind contract: site observations require evidence and a list of unique logical table names
test('the Server Logic Parent OData observation requires explicit tables and evidence', () => {
  assert.deepEqual(observedConfig({ serverLogicParentODataError: ['Item'], evidence }), observed);
  assert.throws(() => observedConfig({ serverLogicParentODataError: ['item'] }), /evidence/);
  for (const bad of [true, 'item', [], ['*'], ['item', 'Item'], ['items(1)'], [null]])
    assert.throws(() => observedConfig({ serverLogicParentODataError: bad, evidence }), /serverLogicParentODataError/);
});

async function connector(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-parent-odata-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'read.js');
  await fs.writeFile(
    file,
    `function get(){
    const api = Server.Connector.Dataverse;
    return JSON.stringify(JSON.parse(Server.Context.Body).map(([set,options,key]) =>
      JSON.parse(key ? api.RetrieveRecord(set,key,options) : api.RetrieveMultipleRecords(set,options))));
  }`,
  );
  const record = { file: await fs.realpath(file), name: 'read' };
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        project: {
          entitySet: 'projects',
          idColumn: 'projectid',
          relationships: {
            project_items: { entity: 'item', from: 'projectid', to: 'projectid', many: true },
          },
        },
        item: { entitySet: 'items', idColumn: 'itemid' },
      },
      tables: {
        project: [
          { projectid: id(3), name: 'own', owner: id(1) },
          { projectid: id(4), name: 'other', owner: id(2) },
        ],
        item: [
          { itemid: id(5), subject: 'own-1', projectid: id(3), category: 1 },
          { itemid: id(6), subject: 'own-2', projectid: id(3), category: 2 },
          { itemid: id(7), subject: 'other-1', projectid: id(4), category: 1 },
        ],
      },
      permissions: [
        { id: 'projects', roles: ['Reader'], entity: 'project', scope: 'contact', field: 'owner' },
        {
          id: 'items',
          roles: ['Reader', 'ChildOnly'],
          entity: 'item',
          scope: 'parent',
          parentPermissionId: 'projects',
          relationship: { entity: 'project', from: 'projectid', to: 'projectid' },
        },
        { id: 'all', roles: ['Manager'], entity: 'item', scope: 'global' },
      ],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  return async (requests, identity = member, settings = observed) => {
    store.setObserved(observedConfig(settings));
    const body = JSON.stringify(requests);
    return JSON.parse(await runExportedServerLogic({ record, portal: { settings: {} }, store, identity, body }));
  };
}

const list = ['items', '$select=subject'];
const filtered = ['items', '$select=subject&$filter=_projectid_value eq ' + id(3) + ' and category eq 1'];
const expanded = ['projects', '$select=name&$expand=project_items($select=subject)'];
const keyed = ['items', '', id(5)];
const reads = [list, filtered, keyed, expanded, [...expanded, id(3)]];

test('observed child OData fails on lists, single records and parent expansions only for the scoped caller', async (t) => {
  const read = await connector(t);
  const results = await read(reads);
  for (const [index, response] of results.entries()) {
    const [set, , key] = reads[index];
    assert.equal(response.StatusCode, 400);
    assert.equal(response.Body, null);
    assert.equal(response.IsSuccessStatusCode, false);
    assert.equal(response.ServerError, true);
    assert.deepEqual(JSON.parse(response.ReasonPhrase), {
      error: {
        code: '9004010D',
        message: 'Common Data Service error occurred.',
        cdscode: '0x80040216',
        innererror: { code: '0x80040216', message: 'entityRelationshipRole for given navigation property not found' },
      },
    });
    const target = key ? set + '(' + key + ')' : set;
    assert.equal(response.ServerErrorMessage, `Error executing GET request to '${target}': ${response.ReasonPhrase}`);
  }
  const [all] = await read([list], { ...member, roles: ['Reader', 'Manager'] });
  assert.equal(JSON.parse(all.Body).value.length, 3);
  const [withoutParent] = await read([list], { ...member, roles: ['ChildOnly'] });
  assert.equal(withoutParent.StatusCode, 200);
  assert.deepEqual(JSON.parse(withoutParent.Body).value, []);
  const denied = await read([list, expanded, ['projects', '$expand=invalid(']], { ...member, roles: [] });
  assert.deepEqual(
    denied.map((result) => result.StatusCode),
    [403, 403, 403],
  );
});

// A hosted row also carries its key and its ETag.
const subjects = (rows) => rows.map((row) => row.subject);
test('Server Logic preserves ordinary OData without this table observation and scoped FetchXML with it', async (t) => {
  const read = await connector(t);
  for (const settings of [null, { serverLogicParentODataError: ['unrelated'], evidence }]) {
    const results = await read(reads, member, settings);
    assert.deepEqual(
      results.map((result) => result.StatusCode),
      [200, 200, 200, 200, 200],
    );
    assert.deepEqual(subjects(JSON.parse(results[1].Body).value), ['own-1']);
    assert.deepEqual(subjects(JSON.parse(results[3].Body).value[0].project_items), ['own-1', 'own-2']);
  }
  const fetchItems = (project) => {
    const condition = project ? `<condition attribute="projectid" operator="eq" value="${project}"/>` : '';
    const xml = `<fetch><entity name="item"><attribute name="subject"/><filter>${condition}
      <condition attribute="category" operator="eq" value="1"/></filter></entity></fetch>`;
    return ['items', 'fetchXml=' + encodeURIComponent(xml)];
  };
  const results = await read([['projects', '$select=name'], fetchItems(id(3)), fetchItems(id(4)), fetchItems()]);
  assert.deepEqual(
    results.map((result) => JSON.parse(result.Body).value.map((row) => row.name ?? row.subject)),
    [['own'], ['own-1'], [], ['own-1']],
  );
});
