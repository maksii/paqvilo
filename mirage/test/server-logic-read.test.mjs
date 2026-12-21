// @test-kind contract: the hosted connector formats a single authorized projection using the portal JSON writer.
// Read and header shapes observed on 2026-12-21, sl-dec21 write-1797830499247, write-1797830513251,
// headers-1797830658254 and api-1797830524253. All schemas and rows below are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { DataStore } from '../lib/data.mjs';
import { exactNumeric } from '../lib/exact-numeric.mjs';
import { runExportedServerLogic } from '../lib/exported-operations.mjs';
import { hostedServerLogicRead } from '../lib/server-logic-read.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const siteUrl = 'https://portal.invalid/';
const id = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const reader = { roles: ['Reader'], contactId: id(1) };
function sample() {
  return new DataStore({
    state: {
      version: 1,
      mappings: {
        sample: {
          entitySet: 'samples',
          idColumn: 'sampleid',
          relationships: {
            ownercontact: { entity: 'contact', from: 'owner', to: 'contactid', many: false },
          },
          fields: {
            title: { dataverseType: 'nvarchar' },
            amount: { dataverseType: 'money' },
            qty: { dataverseType: 'bigint' },
            owner: { dataverseType: 'lookup', targets: ['contact'] },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        sample: [
          { sampleid: id(3), title: 'Café', owner: id(1), qty: exactNumeric('9007199254740993'), amount: 1000 },
          { sampleid: id(4), title: 'Other', owner: id(2) },
        ],
        contact: [{ contactid: id(1), fullname: 'Invented' }],
      },
      permissions: [
        { id: 'samples', roles: ['Reader'], entity: 'sample', scope: 'contact', field: 'owner' },
        { id: 'contacts', roles: ['Reader'], entity: 'contact', scope: 'global' },
      ],
      settings: { permissionMode: 'enforce' },
    },
  });
}
const message = (kind) => ({ kind, entitySet: 'samples' });

function present(store, kind, params, data) {
  // A response must never rerun a read, including through an expansion or a FetchXML branch.
  store.get = store.query = store.fetchXml = () => assert.fail('unexpected second read');
  return hostedServerLogicRead({ store, message: message(kind), params, data, siteUrl });
}

const query = (store, params) =>
  store.query('samples', params, reader, undefined, { dialect: 'dataverse', includeKeys: true });

test('a hosted keyed read preserves the selection, row ETag, CRLFs and UTF-8 content length', () => {
  const store = sample();
  const params = new URLSearchParams('$select=title');
  const row = query(store, params).value[0];
  const { body, headers } = present(store, 'get', params, row);
  const etag = store.etag(store.state.tables.sample[0]);
  const expected = {
    '@odata.context': 'https://portal.invalid/_api/$metadata#samples(title)/$entity',
    '@odata.etag': etag,
    sampleid: id(3),
    title: 'Café',
  };
  assert.equal(body, JSON.stringify(expected, null, 2).replaceAll('\n', '\r\n'));
  assert.deepEqual(Object.keys(headers), ['x-ms-cds-service-request-id', 'Content-Type', 'Content-Length']);
  assert.match(headers['x-ms-cds-service-request-id'], /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.equal(headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(headers['Content-Length'], String(Buffer.byteLength(body)));
  assert.notEqual(body.length, Buffer.byteLength(body));
});

test('a hosted expansion uses the projected contact and the authored context columns', () => {
  const store = sample();
  const params = new URLSearchParams('$select=title&$expand=ownercontact($select=fullname)');
  const { body } = present(store, 'query', params, query(store, params));
  const result = JSON.parse(body);
  assert.equal(result['@odata.context'], 'https://portal.invalid/_api/$metadata#samples(title,ownercontact(fullname))');
  assert.deepEqual(
    result.value.map((row) => row.ownercontact),
    [{ contactid: id(1), fullname: 'Invented' }],
  );
});

test('the collection uses only permitted rows and preserves exact integers and whole money amounts', () => {
  const store = sample();
  const params = new URLSearchParams('$select=qty,amount&$count=true');
  const data = query(store, params);
  const { body } = present(store, 'query', params, data);
  assert.match(body, /"qty": 9007199254740993,/);
  assert.match(body, /"amount": 1000\.0\r\n/);
  const result = JSON.parse(body);
  assert.equal(result['@odata.context'], 'https://portal.invalid/_api/$metadata#samples(qty,amount)');
  assert.equal(result['@odata.count'], 1);
  assert.equal(result['@Microsoft.Dynamics.CRM.totalrecordcount'], 1);
  assert.deepEqual(
    result.value.map((row) => row.sampleid),
    [id(3)],
  );
  assert.equal(Object.hasOwn(result.value[0], 'title'), false);
});

test('the worker preserves the FetchXML selection and caller scope in both response modes', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-logic-read-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'read.js');
  await fs.writeFile(
    file,
    `function get() {
    return Server.Connector.Dataverse.RetrieveMultipleRecords('samples', Server.Context.Body);
  }`,
  );
  const record = { file: await fs.realpath(file), name: 'read' };
  const xml = '<fetch><entity name="sample"><attribute name="title"/><attribute name="qty"/></entity></fetch>';
  const body = new URLSearchParams({ fetchXml: xml }).toString();
  const store = sample();
  const read = async (hosted) => {
    const response = JSON.parse(
      await runExportedServerLogic({
        record,
        portal: { settings: {} },
        store,
        identity: reader,
        siteUrl,
        body,
        hosted,
      }),
    );
    assert.equal(response.StatusCode, 200, response.ServerErrorMessage);
    assert.match(response.Body, /"qty":\s*9007199254740993\b/);
    const result = JSON.parse(response.Body);
    assert.deepEqual(
      result.value.map((row) => row.title),
      ['Café'],
    );
    assert.equal(Object.hasOwn(result.value[0], 'amount'), false);
    return { response, result };
  };
  const local = await read(false);
  assert.deepEqual(local.response.Headers, {});
  assert.equal(local.result['@odata.context'], undefined);
  const hosted = await read(true);
  assert.equal(hosted.result['@odata.context'], 'https://portal.invalid/_api/$metadata#samples(title,qty)');
  assert.equal(hosted.result['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(hosted.response.Headers['Content-Length'], String(Buffer.byteLength(hosted.response.Body)));
});

test('a FetchXML collection preserves aliases and emits the uncounted CRM annotations in order', () => {
  const store = sample();
  const xml = '<fetch><entity name="sample"><attribute name="title" alias="label"/></entity></fetch>';
  const params = new URLSearchParams({ fetchXml: xml });
  const data = store.fetchXml(xml, reader, { profile: 'webapi' });
  const { body } = present(store, 'query', params, data);
  const result = JSON.parse(body);
  const expected = {
    '@odata.context': 'https://portal.invalid/_api/$metadata#samples()',
    '@Microsoft.Dynamics.CRM.totalrecordcount': -1,
    '@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded': false,
    '@Microsoft.Dynamics.CRM.globalmetadataversion': globalMetadataVersion(store),
    value: [{ 'label@OData.Community.Display.V1.AttributeName': 'title', label: 'Café' }],
  };
  assert.deepEqual(Object.keys(result), Object.keys(expected));
  assert.deepEqual(result, expected);
});

function typedSamples() {
  return new DataStore({
    state: {
      version: 1,
      mappings: {
        sample: {
          entitySet: 'samples',
          idColumn: 'sampleid',
          fields: { link: { dataverseType: 'lookup', targets: ['contact', 'item'] } },
          relationships: {
            link_contact: { entity: 'contact', from: 'link', to: 'contactid', many: false },
            link_item: { entity: 'item', from: 'link', to: 'itemid', many: false },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        item: { entitySet: 'items', idColumn: 'itemid', nameColumn: 'title' },
      },
      tables: {
        sample: [
          { sampleid: id(3), link: { id: id(1), logical_name: 'item', name: 'Saved' } },
          { sampleid: id(4), link: { id: id(2), logical_name: 'item', name: 'Fallback' } },
        ],
        contact: [
          { contactid: id(1), fullname: 'Other table' },
          { contactid: id(5), fullname: 'Projected' },
        ],
        item: [{ itemid: id(1), title: 'Current' }],
      },
      settings: { permissionMode: 'permissive' },
    },
  });
}

// @test-kind contract: a scalar lookup projection keeps the matching reference's target and fallback label.
test('a hosted lookup projection resolves the stored type when two tables share an ID', () => {
  const store = typedSamples();
  const params = new URLSearchParams('$select=_link_value');
  const { body } = present(store, 'query', params, query(store, params));
  const rows = JSON.parse(body).value;
  assert.deepEqual(
    rows.map((row) => [
      row._link_value,
      row['_link_value@Microsoft.Dynamics.CRM.lookuplogicalname'],
      row['_link_value@Microsoft.Dynamics.CRM.associatednavigationproperty'],
      row['_link_value@OData.Community.Display.V1.FormattedValue'],
    ]),
    [
      [id(1), 'item', 'link_item', 'Current'],
      [id(2), 'item', 'link_item', 'Fallback'],
    ],
  );
});

// @test-kind security: a different projected ID or a masked value cannot inherit stored lookup details.
test('hosted typed lookups respect changed and null projections', () => {
  const store = typedSamples();
  const params = new URLSearchParams('$select=_link_value');
  const get = (value) => present(store, 'get', params, { sampleid: id(3), _link_value: value }).body;
  const masked = get(null);
  assert.equal(JSON.parse(masked)._link_value, null);
  assert.ok(!masked.includes(id(1)));
  assert.doesNotMatch(masked, /_link_value@|Saved|Current/);
  const changed = get(id(5));
  assert.ok(!changed.includes(id(1)));
  assert.doesNotMatch(changed, /Saved|Current|link_item/);
  const row = JSON.parse(changed);
  assert.equal(row._link_value, id(5));
  assert.equal(row['_link_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'contact');
  assert.equal(row['_link_value@OData.Community.Display.V1.FormattedValue'], 'Projected');
});

// @test-kind security: a masked lookup must not be replaced with its unmasked stored value or label.
test('a masked lookup stays null even when the stored row has an owner', () => {
  const store = sample();
  const params = new URLSearchParams('$select=_owner_value');
  const row = { sampleid: id(3), _owner_value: null };
  const { body } = present(store, 'get', params, row);
  assert.equal(JSON.parse(body)._owner_value, null);
  assert.ok(!body.includes(id(1)));
  assert.doesNotMatch(body, /Invented|_owner_value@/);
});

// @test-kind contract: a FetchXML query cannot silently replace the addressed record or entity set
test('Server Logic keeps the addressed key despite list options and refuses cross-table FetchXML', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'logic-query-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'query.js');
  await fs.writeFile(
    file,
    `function get(){
 const d=Server.Connector.Dataverse;
 const query=name=>'fetchXml='+encodeURIComponent('<fetch><entity name="'+name+'"><all-attributes/></entity></fetch>');
 const reads=[query('contact'),'$top=0&$select=title',"$filter=title eq 'Other'",'$apply=aggregate($count as n)'].map(options=>d.RetrieveRecord('samples','${id(3)}',options));
 return JSON.stringify({reads,other:d.RetrieveMultipleRecords('samples',query('contact'))});
 }`,
  );
  const record = { file: await fs.realpath(file), name: 'query' };
  for (const hosted of [false, true]) {
    const raw = await runExportedServerLogic({
      record,
      portal: {},
      store: sample(),
      identity: reader,
      siteUrl,
      hosted,
    });
    const { reads, other } = JSON.parse(raw);
    for (const result of reads) {
      const recordAnswer = JSON.parse(result);
      assert.equal(recordAnswer.StatusCode, 200);
      assert.equal(JSON.parse(recordAnswer.Body).title, 'Café');
    }
    const answer = JSON.parse(other);
    assert.equal(answer.StatusCode, 400);
    assert.equal(answer.IsSuccessStatusCode, false);
    assert.doesNotMatch(answer.Body, /Café|Invented/);
  }
});
