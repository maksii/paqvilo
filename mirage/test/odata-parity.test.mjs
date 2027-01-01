// @test-kind unproven: local model of the portal Web API (/_api) against documented Power Pages and Dataverse behaviour; no assertion here replays a recorded case
// Local portals Web API (/_api) against the documented Power Pages and
// Dataverse Web API behaviour.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { annotationMatcher } from '../lib/dataverse-odata.mjs';
import { parsePrefer, parseWebApiRoute, webApiErrorResponse } from '../lib/webapi-handler.mjs';
import { DataError } from '../lib/data-error.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const settingsYaml = (settings) =>
  Object.entries(settings)
    .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${String(value).replace(/'/g, "''")}'`)
    .join('\n');
// A lookup's _x_value is listed next to its logical name, as a hosted site needs (hosted session F1 summary-F1 API-02c).
const SETTINGS = {
  'Webapi/account/enabled': 'true',
  'Webapi/account/fields':
    'accountid,name,revenue,industrycode,primarycontactid,_primarycontactid_value,statecode,statuscode,createdon,modifiedon,accountnumber,description,employees,account_tags,contact_customer_accounts,openedon',
  'Webapi/contact/enabled': 'true',
  'Webapi/contact/fields': 'fullname,parentcustomerid,_parentcustomerid_value,birthdate,emailaddress1',
  'Webapi/tag/enabled': 'true',
  'Webapi/tag/fields': 'name',
  'Webapi/validationconfiguration/enabled': 'true',
  'Webapi/validationconfiguration/fields': 'formname,processtype,isenabled,statecode',
  'Webapi/adx_contentsnippet/enabled': 'true',
  'Webapi/adx_contentsnippet/fields': 'adx_name',
  'Webapi/error/innererror': 'true',
};
// The same lists with the key of the contact table, for the tests that name it in a $select or a $filter.
const KEYED_CONTACTS = { ...SETTINGS, 'Webapi/contact/fields': `contactid,${SETTINGS['Webapi/contact/fields']}` };
const fixture = () => ({
  mappings: {
    account: {
      entitySet: 'accounts',
      idColumn: 'accountid',
      nameColumn: 'name',
      alternateKeys: [{ name: 'account_number_key', attributes: ['accountnumber'] }],
      recordDefaults: { statecode: 0 },
      stateStatusDefaults: { 0: 1, 1: 2 },
      fields: {
        name: { dataverseType: 'nvarchar', maxLength: 40 },
        description: { dataverseType: 'memo', maxLength: 2000 },
        revenue: { dataverseType: 'money', precision: 2 },
        employees: { dataverseType: 'int' },
        industrycode: {
          dataverseType: 'picklist',
          options: [
            { value: 1, label: 'Accounting' },
            { value: 2, label: 'Agriculture' },
          ],
        },
        statecode: {
          dataverseType: 'state',
          options: [
            { value: 0, label: 'Active' },
            { value: 1, label: 'Inactive' },
          ],
        },
        statuscode: {
          dataverseType: 'status',
          options: [
            { value: 1, label: 'Active' },
            { value: 2, label: 'Inactive' },
          ],
        },
        primarycontactid: { dataverseType: 'lookup', targets: ['contact'] },
        accountnumber: { dataverseType: 'nvarchar', autoNumberFormat: 'ACC-{SEQNUM:4}' },
        createdon: { dataverseType: 'datetime', validForCreate: false, validForUpdate: false },
        modifiedon: { dataverseType: 'datetime', validForCreate: false, validForUpdate: false },
        openedon: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly', format: 'DateOnly' },
      },
      relationships: {
        primarycontactid: { entity: 'contact', from: 'primarycontactid', to: 'contactid', many: false },
        contact_customer_accounts: { entity: 'contact', from: 'accountid', to: 'parentcustomerid', many: true },
        account_tags: {
          entity: 'tag',
          from: 'accountid',
          to: 'tagid',
          many: true,
          intersect: { entity: 'account_tag', from: 'accountid', to: 'tagid' },
        },
      },
    },
    contact: {
      entitySet: 'contacts',
      idColumn: 'contactid',
      nameColumn: 'fullname',
      fields: {
        fullname: { dataverseType: 'nvarchar' },
        emailaddress1: { dataverseType: 'nvarchar', maxLength: 20 },
        birthdate: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly', format: 'DateOnly' },
        parentcustomerid: { dataverseType: 'customer', targets: ['account'] },
        secretnote: { dataverseType: 'nvarchar' },
      },
      relationships: {
        parentcustomerid: { entity: 'account', from: 'parentcustomerid', to: 'accountid', many: false },
      },
    },
    tag: { entitySet: 'tags', idColumn: 'tagid', nameColumn: 'name', fields: { name: { dataverseType: 'nvarchar' } } },
    account_tag: { entitySet: 'account_tags_intersect', idColumn: 'account_tagid' },
    validationconfiguration: {
      entitySet: 'validationconfigurations',
      idColumn: 'validationconfigurationid',
      fields: {
        formname: { dataverseType: 'nvarchar' },
        processtype: { dataverseType: 'picklist', options: [{ value: 100000000, label: 'Create' }] },
        isenabled: { dataverseType: 'bit' },
        statecode: { dataverseType: 'state' },
      },
    },
    adx_contentsnippet: { entitySet: 'adx_contentsnippets', idColumn: 'adx_contentsnippetid' },
  },
  tables: {
    account: [
      {
        accountid: G(1),
        name: 'Contoso',
        revenue: 1234.5,
        employees: 12,
        industrycode: 1,
        statecode: 0,
        statuscode: 1,
        accountnumber: 'ACC-0001',
        versionnumber: 7,
        primarycontactid: { id: G(11), logical_name: 'contact', name: 'Ada Lovelace' },
        createdon: '2026-01-02T03:04:05Z',
      },
      {
        accountid: G(2),
        name: 'Fabrikam',
        revenue: 50,
        employees: 3,
        industrycode: 2,
        statecode: 0,
        statuscode: 1,
        accountnumber: 'ACC-0002',
      },
      { accountid: G(3), name: 'Northwind', employees: 30, statecode: 1, statuscode: 2, accountnumber: 'ACC-0003' },
    ],
    contact: [
      {
        contactid: G(11),
        fullname: 'Ada Lovelace',
        parentcustomerid: { id: G(1), logical_name: 'account', name: 'Contoso' },
        secretnote: 'hidden',
      },
      {
        contactid: G(12),
        fullname: 'Bob Stone',
        parentcustomerid: { id: G(1), logical_name: 'account', name: 'Contoso' },
      },
      { contactid: G(13), fullname: 'Cy Young' },
    ],
    tag: [
      { tagid: G(21), name: 'Gold' },
      { tagid: G(22), name: 'Silver' },
    ],
    account_tag: [{ account_tagid: G(31), accountid: G(1), tagid: G(21) }],
    validationconfiguration: [
      {
        validationconfigurationid: G(41),
        formname: 'Product-RW',
        processtype: 100000000,
        isenabled: true,
        statecode: 0,
      },
    ],
    adx_contentsnippet: [{ adx_contentsnippetid: G(51), adx_name: 'Snippet' }],
  },
  settings: { permissionMode: 'permissive' },
  // Requests use the configured persona; session mechanics aren't under test here.
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(11), roles: [] },
    live: {},
    endpoints: [],
  },
});

// A site with the wildcard exemption: the portal has no column list to append to /$count.
const EVERY_COLUMN = {
  settings: { ...SETTINGS, 'Webapi/account/fields': '*', 'Webapi/tag/fields': '*' },
  observed: { webApiWildcard: 'exempt', evidence: 'Invented wildcard exemption' },
};

// The error object of a refusal while Webapi/error/innererror is true, as SETTINGS has it: innererror repeats the refusal
// with its type.
const refusal = (code, message, type) => ({ code, message, innererror: { code, message, type } });
const UNEXPECTED = refusal('9004010A', 'An unexpected error occurred while processing the request', 'UnexpectedError');
const columnRefusal = (column, table) =>
  refusal(
    '90040101',
    `Attribute ${column} in table ${table} is not enabled for Web Api.`,
    'AttributePermissionIsMissing',
  );
const readRefusal = (table) =>
  refusal('90040120', `You don't have permission to read the ${table} table.`, 'EntityPermissionReadIsMissing');

// The answers of a Dataverse Web API without the portal's gateway, for the tests about them.
const LOCAL_READS = { webApiReadResponse: 'local' };
const LOCAL_WRITE_HEADERS = { webApiWriteHeaders: 'local' };
async function start(t, { settings = SETTINGS, state = fixture(), observed = null } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-odata-parity-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: OData parity\n');
  await fs.writeFile(path.join(directory, 'sitesetting.yml'), settingsYaml(settings));
  const app = await createSimulator({ sourceDir: directory, initial: state, watch: false, observed });
  ownedFixture(t).add(() => app.close());
  const call = (route, { method = 'GET', body, headers = {}, token = true } = {}) =>
    fetch(app.url + route, {
      method,
      headers: {
        ...(token ? { __RequestVerificationToken: app.csrf } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (route, options) => {
    const response = await call(route, options);
    return {
      status: response.status,
      headers: response.headers,
      body: response.status === 204 ? null : await response.json(),
      url: app.url,
    };
  };
  return { app, call, json };
}

// Read-only tests of the default settings and state share one runtime; tests that write, or need other settings,
// state or observations, start their own.
let shared;
const cleanup = [];
before(async () => {
  shared = await start({ after: (fn) => cleanup.push(fn) });
});
after(async () => {
  for (const fn of cleanup) await fn();
});

test('route, Prefer and annotation helpers follow the OData conventions', () => {
  assert.deepEqual(parseWebApiRoute('/_api/accounts'), { kind: 'collection', set: 'accounts' });
  assert.deepEqual(parseWebApiRoute('/_api/accounts()'), { kind: 'collection', set: 'accounts' });
  assert.deepEqual(parseWebApiRoute('/_api/accounts/$count'), { kind: 'count', set: 'accounts' });
  assert.deepEqual(parseWebApiRoute(`/_api/accounts(${G(1)})/name/$value`), {
    kind: 'value',
    set: 'accounts',
    key: G(1),
    segment: 'name',
  });
  assert.deepEqual(parseWebApiRoute("/_api/accounts(accountnumber='A(1)')"), {
    kind: 'entity',
    set: 'accounts',
    key: "accountnumber='A(1)'",
  });
  assert.deepEqual(parseWebApiRoute(`/_api/accounts(${G(1)})/account_tags(${G(21)})/$ref`), {
    kind: 'ref',
    set: 'accounts',
    key: G(1),
    segment: 'account_tags',
    targetKey: G(21),
  });
  assert.equal(parseWebApiRoute('/_api/cloudflow/v1.0/trigger/abc').kind, 'cloudflow');
  assert.throws(
    () => parseWebApiRoute('/_api/accounts/name'),
    (error) => error.status === 404,
  );
  assert.deepEqual(
    parsePrefer(
      'odata.maxpagesize=5, odata.include-annotations="OData.Community.Display.V1.FormattedValue",return=representation',
    ),
    {
      annotations: 'OData.Community.Display.V1.FormattedValue',
      representation: true,
    },
  );
  const include = annotationMatcher('Microsoft.Dynamics.CRM.*,-Microsoft.Dynamics.CRM.lookuplogicalname');
  assert.equal(include('Microsoft.Dynamics.CRM.associatednavigationproperty'), true);
  assert.equal(include('Microsoft.Dynamics.CRM.lookuplogicalname'), false);
  assert.equal(include('OData.Community.Display.V1.FormattedValue'), false);
  assert.equal(annotationMatcher('*')('anything'), true);
});

// @test-kind contract+observation: the module's own error envelope rules: every envelope carries a non-empty code; the token failures answer 401 "Request validation failed : …" as hosted session F4 did (paqvilo-developer hosted-f4 swap runs a and b)
test('error envelope uses the local Power Pages error-code contract and optional innererror', () => {
  const cds = webApiErrorResponse(new DataError('Too long', 400, 'StringLengthExceeded', { innerCode: '0x80044331' }), {
    innerError: true,
  });
  // The default text and cdscode follow the hosted captures (hosted session F1 summary-F1 API-02c).
  assert.deepEqual(cds.body, {
    error: {
      code: '9004010D',
      message: 'Common Data Service error occurred.',
      cdscode: '0x80044331',
      innererror: { code: '0x80044331', message: 'Too long' },
    },
  });
  assert.equal(cds.headers['X-Sim-Error-Code'], 'StringLengthExceeded');
  const hidden = webApiErrorResponse(
    new DataError('Too long', 400, 'StringLengthExceeded', { innerCode: '0x80044331' }),
    { innerError: false },
  );
  assert.equal(hidden.body.error.innererror, undefined);
  const cases = [
    [
      new DataError('x', 404, 'WebApiTableNotEnabled', { segment: 'sample_devices', table: 'sample_device' }),
      404,
      '9004010C',
      'Resource not found for the segment sample_device.',
    ],
    [
      new DataError('x', 404, 'WebApiConfigurationTable', { table: 'adx_webpage' }),
      404,
      '9004010E',
      'Configuration table adx_webpage is not supported.',
    ],
    [
      new DataError('x', 400, 'InvalidAttribute', { attribute: 'foo', table: 'account' }),
      400,
      '90040100',
      'Attribute foo cannot be found for table account.',
    ],
    [
      new DataError('x', 400, 'InvalidAttribute', { attribute: 'foo', table: 'account', phase: 'query' }),
      400,
      '9004010A',
      'An unexpected error occurred while processing the request',
    ],
    [
      new DataError('x', 400, 'UnsupportedQuery', { phase: 'query' }),
      400,
      '9004010A',
      'An unexpected error occurred while processing the request',
    ],
    [
      new DataError('x', 403, 'PermissionDenied', { operation: 'read', table: 'contact' }),
      403,
      '90040120',
      "You don't have permission to read the contact table.",
    ],
    [
      new DataError('x', 403, 'WebApiFieldNotEnabled', { attribute: 'foo', table: 'account' }),
      403,
      '90040101',
      'Attribute foo in table account is not enabled for Web Api.',
    ],
    [
      new DataError('x', 403, 'PermissionDenied', { operation: 'update', table: 'account' }),
      403,
      '90040102',
      'You don’t have permission to update account table.',
    ],
    [
      new DataError('x', 403, 'PermissionDenied', { operation: 'create', table: 'account' }),
      403,
      '90040103',
      'You don’t have permission to create records for account table.',
    ],
    [
      new DataError('x', 403, 'PermissionDenied', { operation: 'delete', table: 'account' }),
      403,
      '90040104',
      'You don’t have permission to delete account table.',
    ],
    [
      new DataError('x', 403, 'PermissionDenied', { operation: 'append', table: 'account', related: 'tag' }),
      403,
      '90040105',
      "You don't have permission to associate or disassociate table account with tag.",
    ],
    // Token failures: 401 with the validation text (docs: "Token failures").
    [
      new DataError('token', 401, 'MissingPortalRequestVerificationToken'),
      401,
      '90040107',
      'Request validation failed : token',
    ],
    [
      new DataError('token', 403, 'HttpAntiForgeryException', { antiForgery: 'mismatch' }),
      401,
      '90040107',
      'Request validation failed : The anti-forgery cookie token and form field token do not match.',
    ],
    [
      new DataError('x', 401, 'MissingPortalSessionCookie'),
      401,
      '90040109',
      'An Invalid session token was passed into the throwing method.',
    ],
    [
      new DataError('x', 400, 'UndeclaredNavigationProperty', { phase: 'payload' }),
      400,
      '9004010A',
      'An unexpected error occurred while processing the request',
    ],
    [new DataError('x', 400, 'NoAttributesForTableCreate'), 400, '900400FF', 'No attributes for Create Table action.'],
    [new Error('boom'), 500, '9004010A', 'An unexpected error occurred while processing the request.'],
  ];
  for (const [error, status, code, message] of cases) {
    const response = webApiErrorResponse(error);
    assert.equal(response.status, status, code);
    assert.equal(response.body.error.code, code);
    assert.equal(response.body.error.message, message);
  }
});

test('collection reads return row versions, primary keys, lookup properties and formatted values', async () => {
  const { json } = shared;
  const { status, body, headers, url } = await json(
    '/_api/accounts?$select=name,revenue,industrycode,_primarycontactid_value,statecode,createdon&$filter=accountid eq ' +
      G(1),
  );
  assert.equal(status, 200);
  assert.equal(headers.get('odata-version'), null);
  assert.equal(headers.get('cache-control'), 'no-cache');
  assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
  // No X-Content-Type-Options without the site setting: no answer of the three dec17-portal sites carries one
  // (paqvilo-developer webapi-contract-parity dec17-portal, 74 runs, e.g. r12-spare-query-forms-a-1797704164279).
  assert.equal(headers.get('x-content-type-options'), null);
  assert.equal(headers.get('content-security-policy'), null, 'no site policy, no header');
  assert.equal(
    body['@odata.context'],
    `${url}/_api/$metadata#accounts(name,revenue,industrycode,_primarycontactid_value,statecode,createdon)`,
  );
  assert.equal(body['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(body['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  assert.match(body['@Microsoft.Dynamics.CRM.globalmetadataversion'], /^\d+$/);
  assert.deepEqual(body.value, [
    {
      '@odata.etag': 'W/"7"',
      name: 'Contoso',
      [`revenue${FORMATTED}`]: '1,234.50',
      revenue: 1234.5,
      [`industrycode${FORMATTED}`]: 'Accounting',
      industrycode: 1,
      [`_primarycontactid_value${FORMATTED}`]: 'Ada Lovelace',
      '_primarycontactid_value@Microsoft.Dynamics.CRM.associatednavigationproperty': 'primarycontactid',
      '_primarycontactid_value@Microsoft.Dynamics.CRM.lookuplogicalname': 'contact',
      _primarycontactid_value: G(11),
      [`statecode${FORMATTED}`]: 'Active',
      statecode: 0,
      [`createdon${FORMATTED}`]: '1/2/2026 3:04 AM',
      createdon: '2026-01-02T03:04:05Z',
      accountid: G(1),
    },
  ]);
  const filtered = await json(
    '/_api/accounts?$select=name&$filter=Microsoft.Dynamics.CRM.In(PropertyName=@p,PropertyValues=["Contoso","Northwind"])&@p=\'name\'&$orderby=name desc',
    { headers: { Prefer: 'odata.include-annotations="Microsoft.Dynamics.CRM.*"' } },
  );
  assert.deepEqual(
    filtered.body.value.map((row) => row.name),
    ['Northwind', 'Contoso'],
  );
  assert.equal(filtered.headers.get('preference-applied'), null);
  assert.equal(
    filtered.body['@Microsoft.Dynamics.CRM.totalrecordcount'],
    -1,
    'an explicit Prefer filter keeps the requested CRM annotations',
  );
});

// @test-kind unproven+observation: local model of the listed-column projection; the context URLs restate hosted Power Pages captures (2026-12-05, three sites, signed in and anonymous, each read captured two or more times) that answered a select-less collection read with #<set>(<listed columns>) and a select-less keyed read with #<set>(<listed columns>)/$entity
test('select-less collection and record reads return the allow-listed columns', async () => {
  const { json } = shared;
  // Live sites answer a select-less collection read with the listed columns (three hosted sites, signed in and
  // anonymous, two runs each), although Microsoft Learn (power-pages/configure/read-operations) documents an error.
  const collection = await json('/_api/contacts');
  assert.equal(collection.status, 200);
  assert.match(
    collection.body['@odata.context'],
    /#contacts\(fullname,_parentcustomerid_value,birthdate,emailaddress1\)$/,
  );
  assert.ok(collection.body.value.length > 0);
  for (const row of collection.body.value)
    assert.deepEqual(
      Object.keys(row)
        .filter((key) => !key.includes('@'))
        .sort(),
      ['_parentcustomerid_value', 'birthdate', 'contactid', 'emailaddress1', 'fullname'],
      'columns outside Webapi/<table>/fields never leave the server',
    );
  const { body, url } = await json(`/_api/contacts(${G(13)})`);
  assert.deepEqual(body, {
    '@odata.context': `${url}/_api/$metadata#contacts(fullname,_parentcustomerid_value,birthdate,emailaddress1)/$entity`,
    '@odata.etag': body['@odata.etag'],
    contactid: G(13),
    fullname: 'Cy Young',
    _parentcustomerid_value: null,
    birthdate: null,
    emailaddress1: null,
  });
  assert.equal(
    Object.hasOwn(body, 'secretnote'),
    false,
    'columns outside Webapi/<table>/fields never leave the server',
  );
});

test('$filter grammar: logical, string, lambda and Dataverse functions; unknown identifiers are 400 and disallowed columns 403', async () => {
  const { json } = shared;
  const names = async (filter) =>
    (await json(`/_api/accounts?$select=name&$orderby=name&$filter=${encodeURIComponent(filter)}`)).body.value.map(
      (row) => row.name,
    );
  assert.deepEqual(await names('revenue gt 100 or employees ge 30'), ['Contoso', 'Northwind']);
  assert.deepEqual(await names("not contains(name,'o')"), ['Fabrikam']);
  assert.deepEqual(await names("startswith(name,'fab') and endswith(name,'KAM')"), ['Fabrikam']);
  assert.deepEqual(await names("contains(name,'%wind')"), ['Northwind'], 'contains supports SQL wildcards');
  assert.deepEqual(await names("account_tags/any(t:t/name eq 'Gold')"), ['Contoso']);
  // The portal's all is false over no related rows (hosted session F1 summary-F1 API-02b, two runs).
  assert.deepEqual(
    await names("contact_customer_accounts/all(c:startswith(c/fullname,'A') or startswith(c/fullname,'B'))"),
    ['Contoso'],
  );
  assert.deepEqual(await names("Microsoft.Dynamics.CRM.Between(PropertyName='employees',PropertyValues=['3','12'])"), [
    'Contoso',
    'Fabrikam',
  ]);
  assert.deepEqual(await names('statecode eq 0 and industrycode ne null'), ['Contoso', 'Fabrikam']);
  const configurations = await json(
    `/_api/validationconfigurations?$select=formname&$filter=${encodeURIComponent("formname eq 'Product-RW' and statecode eq 0 and isenabled eq true and processtype eq 100000000")}`,
  );
  assert.deepEqual(
    configurations.body.value.map((row) => row.formname),
    ['Product-RW'],
  );
  const malformed = [
    `/_api/validationconfigurations?$select=formname&$filter=${encodeURIComponent('processtype eq undefined')}`,
    '/_api/accounts?$select=nosuchcolumn',
    '/_api/accounts?$select=name&$orderby=nosuchcolumn',
    '/_api/accounts?$select=name&$filter=nosuchcolumn%20eq%201',
    '/_api/accounts?$select=name&$expand=accountnumber($select=name)',
    `/_api/accounts?$select=name&$filter=${encodeURIComponent("accountnumber/name eq 'x'")}`,
    `/_api/accounts?$select=name&$filter=${encodeURIComponent('name eq')}`,
  ];
  for (const route of malformed) {
    const response = await json(route);
    assert.equal(response.status, 400, route);
    assert.deepEqual(response.body.error, UNEXPECTED, route);
  }
  // A lookup's logical name in $select is dropped; alone it reads as All Columns (observation restated in
  // query-engine-regressions.test.mjs).
  const lookupOnly = await json('/_api/accounts?$select=primarycontactid');
  assert.deepEqual(lookupOnly.body.error, columnRefusal('All Columns', 'account'));
  const lookupBeside = await json('/_api/accounts?$select=name,primarycontactid&$orderby=name');
  assert.equal(lookupBeside.status, 200);
  assert.ok(lookupBeside.body.value.every((row) => !('_primarycontactid_value' in row)));
  const disallowed = await json(
    `/_api/contacts?$select=fullname&$filter=${encodeURIComponent("secretnote eq 'hidden'")}`,
  );
  assert.equal(disallowed.status, 403);
  assert.deepEqual(disallowed.body.error, columnRefusal('secretnote', 'contact'));
  const expanded = await json(`/_api/accounts(${G(1)})?$select=name&$expand=primarycontactid($select=fullname)`);
  assert.equal(expanded.status, 200, 'an expandable navigation property still expands');
});

// @test-kind observation: hosted portal Web API reads, 2026-12-15, invalid-filter, invalid-top, top0, top1.5 and topword.
test('a malformed $top fails at the portal and a zero $top or incompatible comparison fails in Dataverse', async (t) => {
  const { json } = await start(t, { observed: { webApiInnerError: 'all-errors', evidence: 'Invented read profile' } });
  const read = (params) => json('/_api/accounts?' + new URLSearchParams(params));
  for (const $top of ['-1', '1.5', 'bad']) {
    const { status, body } = await read({ $top });
    assert.equal(status, 400);
    const message = 'An unexpected error occurred while processing the request';
    assert.deepEqual(body.error, {
      code: '9004010A',
      message,
      innererror: { code: '9004010A', message, type: 'UnexpectedError' },
    });
  }
  for (const [params, message] of [
    [{ $top: '0' }, 'Invalid value for $top query option.'],
    [
      { $filter: `accountid eq ${G(999)} and name eq 12` },
      "A binary operator with incompatible types was detected. Found operand types 'Edm.String' and 'Edm.Int32' for operator kind 'Equal'.",
    ],
  ]) {
    const { status, body } = await read(params);
    assert.equal(status, 400);
    assert.deepEqual(body.error, {
      code: '9004010D',
      message: 'Common Data Service error occurred.',
      cdscode: '0x80060888',
      innererror: { code: '0x80060888', message },
    });
  }
  const matched = await read({ $filter: "name eq 'Contoso'", $top: '1' });
  assert.equal(matched.status, 200);
  assert.equal(matched.body.value.length, 1);
});

// @test-kind security: filter type errors must not disclose the type of a column the caller cannot read.
test('field permission refusals take precedence over comparison types', async () => {
  const { status, body } = await shared.json('/_api/contacts?$filter=secretnote eq 12');
  assert.equal(status, 403);
  assert.equal(body.error.code, '90040101');
});

// @test-kind observation: hosted portal Web API collection count, 2026-12-15, count, count-all and count-select.
test('a site projecting its configured fields onto /$count refuses the scalar query only', async (t) => {
  const { json } = shared;
  for (const suffix of ['', '?$select=name', "?$filter=name eq 'Contoso'"]) {
    const { status, body } = await json('/_api/accounts/$count' + suffix);
    assert.equal(status, 400);
    assert.equal(body.error.code, '9004010D');
    assert.equal(body.error.cdscode, '0x80060888');
    assert.equal(body.error.innererror.code, '0x80060888');
    assert.match(body.error.innererror.message, /The type 'Edm.Int32' is not a structured type/);
  }
  const counted = await json('/_api/accounts?$select=name&$count=true');
  assert.equal(counted.status, 200);
  assert.equal(counted.body['@odata.count'], 3);
  // Only a table without a list, on a site with the wildcard exemption, has nothing to append. The former setting value
  // is accepted and changes nothing.
  const former = await start(t, { observed: { webApiCountSegment: 'count', evidence: 'Invented count' } });
  assert.equal((await former.call('/_api/accounts/$count')).status, 400);
  const plain = await (await start(t, EVERY_COLUMN)).call('/_api/accounts/$count');
  assert.deepEqual([plain.status, await plain.text()], [200, '3']);
});

// @test-kind observation: hosted portal Web API raw property reads, 2026-12-15, primitive, state and bool wire bytes.
test('raw properties use text/plain with a UTF-8 byte order mark', async (t) => {
  const state = fixture();
  state.tables.validationconfiguration.push({ validationconfigurationid: G(42), isenabled: false });
  const { call } = await start(t, { state });
  for (const [path, text] of [
    [`accounts(${G(1)})/name`, 'Contoso'],
    [`accounts(${G(1)})/statecode`, '0'],
    [`validationconfigurations(${G(41)})/isenabled`, 'True'],
    [`validationconfigurations(${G(42)})/isenabled`, 'False'],
  ]) {
    const response = await call(`/_api/${path}/$value`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain');
    assert.deepEqual(await response.bytes(), new Uint8Array(Buffer.from('\uFEFF' + text)));
  }
});

// @test-kind observation+contract: hosted primitive, state and bool reads on 2026-12-15 used no-cache. The fixture checks the override's scope.
test('primitive header overrides apply only to successful text $value reads and inherit other Web API headers', async (t) => {
  const general = 'no-cache, no-store, must-revalidate';
  for (const override of [false, true]) {
    const headers = { webApi: { 'cache-control': general, 'x-example': 'inherited' } };
    if (override) headers.webApiValue = { 'cache-control': 'no-cache' };
    // A successful /$count is one of the answers the override leaves alone.
    const { call } = await start(t, { ...EVERY_COLUMN, observed: { ...EVERY_COLUMN.observed, headers } });
    for (const [path, status, expected] of [
      [`accounts(${G(1)})/name/$value`, 200, override ? 'no-cache' : general],
      [`accounts(${G(3)})/revenue/$value`, 204, general],
      [`accounts(${G(9)})/name/$value`, 404, general],
      ['accounts/$count', 200, general],
      ['accounts?$select=name', 200, general],
    ]) {
      const response = await call('/_api/' + path);
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cache-control'), expected, path);
      assert.equal(response.headers.get('x-example'), 'inherited', path);
      await response.arrayBuffer();
    }
  }
});

test('$top, $count (capped at 5000), odata.maxpagesize paging and the $skip restriction', async (t) => {
  const state = fixture();
  state.tables.tag = Array.from({ length: 5002 }, (_, index) => ({ tagid: G(1000 + index), name: `Tag ${index}` }));
  // The cap of the plain /$count needs a table without a column list.
  const { json } = await start(t, { ...EVERY_COLUMN, state });
  // odata.maxpagesize pages only a query with $top (see the observation test below).
  const counted = await json('/_api/tags?$select=name&$count=true&$top=10', {
    headers: { Prefer: 'odata.maxpagesize=2' },
  });
  assert.equal(counted.body['@odata.count'], 5000);
  assert.equal(counted.body.value.length, 2);
  assert.equal(counted.headers.get('preference-applied'), null, 'the local response omits Preference-Applied');
  assert.match(counted.body['@odata.nextLink'], /\$skiptoken=/);
  const annotated = await json('/_api/tags?$select=name&$count=true&$top=1', {
    headers: {
      Prefer:
        'odata.include-annotations="Microsoft.Dynamics.CRM.totalrecordcount,Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded"',
    },
  });
  assert.equal(annotated.body['@Microsoft.Dynamics.CRM.totalrecordcount'], 5000);
  assert.equal(annotated.body['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], true);
  const next = await json(
    new URL(counted.body['@odata.nextLink']).pathname + new URL(counted.body['@odata.nextLink']).search,
  );
  assert.equal(next.body.value.length, 2);
  const skip = await json('/_api/tags?$skip=1');
  assert.equal(skip.status, 400);
  // 400 9004010B, whose innererror names no Dataverse failure (hosted session F1 summary-F1 API-02c, two runs).
  assert.deepEqual(
    skip.body.error,
    refusal('9004010B', 'The $skip query parameter is not supported', 'QueryParamNotSupported'),
  );
  const top = await json('/_api/tags?$select=name&$top=3');
  assert.equal(top.body.value.length, 3);
  assert.equal(top.body['@odata.nextLink'], undefined);
  const count = await (
    await fetch(counted.body['@odata.nextLink'].replace(/\/_api\/tags\?.*/, '/_api/tags/$count'))
  ).text();
  assert.equal(count, '5000');
});

const nineTags = async (t) => {
  const state = fixture();
  state.tables.tag = Array.from({ length: 9 }, (_, index) => ({ tagid: G(2000 + index), name: `Tag ${index}` }));
  return start(t, { state });
};

// @test-kind observation: live captures paqvilo-developer pcf-parity summary-F section 1 (runs fa and fb, wa-field-ny and wa-dataset-ny direct reads set.list.maxpagesize, set.list.maxpagesize.top, set.list.count and logical.pcfheader.maxpagesize over nine rows, paqvilo3 2026-11-26), replayed on an invented loopback portal
test('odata.maxpagesize pages only a query with $top; the absolute next link keeps $top', async (t) => {
  const { json } = await nineTags(t);
  const prefer = { Prefer: 'odata.maxpagesize=2' };
  const ignored = await json('/_api/tags?$select=name&$orderby=name', { headers: prefer });
  assert.equal(ignored.status, 200);
  assert.equal(ignored.body.value.length, 9);
  assert.equal(ignored.body['@odata.nextLink'], undefined);
  const logical = await json('/_api/tag?$select=name&$orderby=name', {
    headers: { ...prefer, 'pcf-entity-logical-name': 'tag', 'X-Requested-With': 'XMLHttpRequest' },
  });
  assert.equal(logical.status, 200);
  assert.equal(logical.body.value.length, 9);
  assert.equal(logical.body['@odata.nextLink'], undefined);
  const paged = await json('/_api/tags?$select=name&$orderby=name&$top=5', { headers: prefer });
  assert.equal(paged.status, 200);
  assert.deepEqual(
    paged.body.value.map((row) => row.name),
    ['Tag 0', 'Tag 1'],
  );
  const link = paged.body['@odata.nextLink'];
  assert.ok(link.startsWith(`${paged.url}/_api/tags?$select=name&$orderby=name&$top=5&$skiptoken=`), link);
  const counted = await json('/_api/tags?$select=name&$count=true&$top=2');
  assert.equal(counted.body.value.length, 2);
  assert.equal(counted.body['@odata.count'], 9);
  assert.equal(counted.body['@odata.nextLink'], undefined);
});

// @test-kind unproven: OData model of the pages after the first under $top and odata.maxpagesize; the live captures (summary-F section 1) record the first page and its next link only
test('next links under $top and odata.maxpagesize stop at $top over all pages', async (t) => {
  const { json } = await nineTags(t);
  const prefer = { Prefer: 'odata.maxpagesize=2' };
  const pages = [];
  let route = '/_api/tags?$select=name&$orderby=name&$top=5';
  while (route) {
    const page = await json(route, { headers: prefer });
    assert.equal(page.status, 200);
    pages.push(page.body.value.map((row) => row.name));
    const link = page.body['@odata.nextLink'];
    if (link) assert.match(link, /&\$top=5&\$skiptoken=/);
    route = link ? new URL(link).pathname + new URL(link).search : null;
  }
  assert.deepEqual(pages, [['Tag 0', 'Tag 1'], ['Tag 2', 'Tag 3'], ['Tag 4']]);
});

test('$expand of single- and collection-valued navigation properties with nested options', async () => {
  const { json } = shared;
  const { body } = await json(
    `/_api/accounts(${G(1)})?$select=name&$expand=primarycontactid($select=fullname),contact_customer_accounts($select=fullname;$orderby=fullname desc;$top=1)`,
  );
  assert.equal(body.name, 'Contoso');
  const { '@odata.etag': version, ...contact } = body.primarycontactid;
  assert.deepEqual(contact, { fullname: 'Ada Lovelace', contactid: G(11) });
  assert.match(version, /^W\/"\d+"$/);
  assert.equal(body.contact_customer_accounts.length, 1);
  assert.equal(body.contact_customer_accounts[0].fullname, 'Bob Stone');
  assert.match(body.contact_customer_accounts[0]['@odata.etag'], /^W\/"\d+"$/);
});

// @test-kind observation: 2026-12-15 linked portal expansion capture, deep-both, ordered-top and paired keyed/list controls.
test('observed portal expansion errors distinguish keyed reads and nested collections', async (t) => {
  const { call } = await start(t, {
    observed: {
      webApiReadResponse: 'jsonnet-indented',
      webApiCdsErrorCode: 'cdscode',
      evidence: 'Linked expansion fixture',
    },
  });
  const account = `/_api/accounts(${G(1)})?$select=name&$expand=`;
  const list = `/_api/accounts?$filter=accountid eq ${G(1)}&$select=name&$expand=`;
  const primary = 'primarycontactid($select=fullname)';
  const children = 'contact_customer_accounts($select=fullname)';
  const parent = 'parentcustomerid($select=name)';
  const parallel = `primarycontactid($select=fullname;$expand=${parent}),`;
  const page = `contact_customer_accounts($select=fullname;$orderby=fullname desc;$top=1;$expand=${parent})`;
  const invalid = async (route, message) => {
    const response = await call(route);
    assert.equal(response.status, 400);
    assert.equal(
      await response.text(),
      JSON.stringify({
        error: {
          code: '9004010D',
          message: 'Common Data Service error occurred.',
          cdscode: '0x80060888',
          innererror: { code: '0x80060888', message },
        },
      }),
    );
  };
  const nested = `contact_customer_accounts($select=fullname;$expand=parentcustomerid($select=name;$expand=${children}))`;
  const deep = `primarycontactid($select=fullname;$expand=parentcustomerid($select=name;$expand=${primary},${children}))`;
  const pagingError =
    'Only $select and $filter clause can be provided while doing $expand on many-to-one relationship or nested one-to-many relationship.';
  const nestedError =
    "The navigation property 'contact_customer_accounts' can't be expanded. Only many-to-one relationships are supported for nested expansion.";
  await invalid(account + deep + `,contact_customer_accounts($select=fullname;$expand=${parent})`, nestedError);
  for (const expansion of [nested, deep]) {
    await invalid(account + expansion, nestedError);
    assert.equal((await call(list + expansion)).status, 200);
  }
  for (const option of ['$top=1', '$orderby=fullname desc']) {
    const lookup = `primarycontactid($select=fullname;${option})`;
    const many = `contact_customer_accounts($select=fullname;${option})`;
    const manyWithLookup = `contact_customer_accounts($select=fullname;${option};$expand=${parent})`;
    await invalid(list + lookup, pagingError);
    await invalid(list + manyWithLookup, pagingError);
    assert.equal((await call(list + many)).status, 200);
    assert.equal((await call(account + lookup)).status, 200);
    assert.equal((await call(account + manyWithLookup)).status, 200);
  }
  const count = `contact_customer_accounts($select=fullname;$expand=${parent})&$count=true`;
  await invalid(
    list + count,
    'Only $select, $filter and $orderby clauses can be provided at top level while doing $expand on nested one-to-many relationship.',
  );
  assert.equal((await call(account + count)).status, 200);
  await invalid(list + parallel + page, pagingError);
  assert.equal((await call(account + parallel + page)).status, 200);
  assert.equal(
    (await call(list + parallel + `contact_customer_accounts($select=fullname;$expand=${parent})`)).status,
    200,
  );
  const contact = `/_api/contacts(${G(11)})?$select=fullname&$expand=`;
  assert.equal((await call(contact + `parentcustomerid($select=name;$expand=${primary},${children})`)).status, 200);
});

// @test-kind security: expansion errors must not reveal relationship details before the related table is authorized.
test('observed expansion validation preserves the related table permission refusal', async (t) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = [{ id: 'accounts', entity: 'account', scope: 'global', roles: ['Reader'], operations: ['read'] }];
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  const { json } = await start(t, {
    state,
    observed: { webApiReadResponse: 'jsonnet-indented', evidence: 'Related table permission fixture' },
  });
  const response = await json(
    '/_api/accounts?$select=name&$expand=contact_customer_accounts($select=fullname;$top=1;$expand=parentcustomerid($select=name))',
  );
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, '90040120');
});

// @test-kind observation: 2026-12-15 linked portal account and contact reads, expand-parent, expand-primary, expand-recursive and expand-list-parent; the same on another site 2026-12-22, two runs (replay suite upstream-parent-without-read, line-L1-expand).
test('keyed reads add the related ETag only to the first lookup level, whatever the JSON format', async (t) => {
  const indented = { webApiReadResponse: 'jsonnet-indented', evidence: 'Linked lookup fixture' };
  const { json } = await start(t, { observed: indented });
  const account = `/_api/accounts(${G(1)})`;
  const contact = `/_api/contacts(${G(11)})`;
  const expand = '?$select=name&$expand=primarycontactid($select=fullname;$expand=parentcustomerid($select=name))';
  const first = await json(account + expand);
  assert.equal(first.status, 200);
  const related = await json(contact + '?$select=fullname');
  assert.equal(related.status, 200);
  const lookup = first.body.primarycontactid;
  assert.deepEqual(Object.keys(lookup), ['@odata.etag', 'contactid', 'fullname', 'parentcustomerid']);
  assert.equal(lookup['@odata.etag'], related.body['@odata.etag']);
  assert.equal(lookup.parentcustomerid.name, 'Contoso');
  assert.equal(Object.hasOwn(lookup.parentcustomerid, '@odata.etag'), false);
  const inverse = await json(contact + '?$select=fullname&$expand=parentcustomerid($select=name)');
  assert.equal(inverse.body.parentcustomerid['@odata.etag'], first.body['@odata.etag']);
  const list = await json('/_api/accounts' + expand + '&$filter=accountid eq ' + G(1));
  assert.equal(list.status, 200);
  assert.equal(list.body.value[0].primarycontactid.contactid, G(11));
  assert.equal(Object.hasOwn(list.body.value[0].primarycontactid, '@odata.etag'), false);
  const plain = await start(t);
  const { primarycontactid } = (await plain.json(account + expand)).body;
  assert.equal(primarycontactid['@odata.etag'], (await plain.json(contact + '?$select=fullname')).body['@odata.etag']);
  assert.equal(Object.hasOwn(primarycontactid.parentcustomerid, '@odata.etag'), false);
  const rows = (await plain.json('/_api/accounts' + expand)).body.value;
  assert.ok(rows.every((row) => !Object.hasOwn(row.primarycontactid ?? {}, '@odata.etag')));
});

// @test-kind observation: 2026-12-15 linked portal expand-list-children and expand-children, inverse lookup annotation order.
test('observed collection expansions rank the added parent lookup using the child metadata', async (t) => {
  const state = fixture();
  state.mappings.contact.odataPropertyOrder = ['fullname', '_parentcustomerid_value', 'contactid'];
  const { json } = await start(t, {
    state,
    observed: { webApiReadResponse: 'jsonnet-indented', evidence: 'Linked collection fixture' },
  });
  const expand = '?$select=name&$expand=contact_customer_accounts($select=fullname)';
  const list = await json('/_api/accounts' + expand + '&$filter=accountid eq ' + G(1));
  assert.equal(list.status, 200);
  const children = list.body.value[0].contact_customer_accounts;
  assert.equal(children.length, 2);
  for (const child of children) {
    assert.deepEqual(Object.keys(child), [
      '@odata.etag',
      'fullname',
      '_parentcustomerid_value' + FORMATTED,
      '_parentcustomerid_value@Microsoft.Dynamics.CRM.associatednavigationproperty',
      '_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname',
      '_parentcustomerid_value',
      'contactid',
    ]);
    assert.equal(child._parentcustomerid_value, G(1));
  }
  const keyed = await json(`/_api/accounts(${G(1)})` + expand);
  assert.deepEqual(Object.keys(keyed.body.contact_customer_accounts[0]), ['@odata.etag', 'fullname', 'contactid']);
});

// @test-kind observation: 2026-12-15 linked portal reads of two groups of six children, unbounded, top, list and explicitly ordered expansions.
test('observed collection expansions use SQL GUID order before applying $top', async (t) => {
  const state = fixture();
  const ids = [
    '30000000-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000002',
    '40000000-0000-4000-8000-000000000001',
    '20000000-0000-4000-8000-000000000004',
  ];
  const names = ['Zoe', 'Bill', 'Clare', 'Ada'];
  state.tables.contact = ids.map((contactid, i) => ({
    contactid,
    fullname: names[i],
    parentcustomerid: { id: G(1), logical_name: 'account', name: 'Contoso' },
  }));
  const observed = await start(t, {
    settings: KEYED_CONTACTS,
    state: structuredClone(state),
    observed: { webApiReadResponse: 'jsonnet-indented', evidence: 'Linked child order fixture' },
  });
  const standard = await start(t, {
    settings: KEYED_CONTACTS,
    state: structuredClone(state),
    observed: LOCAL_READS,
  });
  async function children(server, options = '', list = false) {
    const account = list ? '/_api/accounts' : `/_api/accounts(${G(1)})`;
    const filter = list ? '&$filter=accountid eq ' + G(1) : '';
    const expand = '?$select=name&$expand=contact_customer_accounts($select=fullname' + options + ')';
    const { status, body } = await server.json(account + expand + filter);
    assert.equal(status, 200);
    return (list ? body.value[0] : body).contact_customer_accounts.map((row) => row.contactid);
  }
  const expected = [ids[2], ids[1], ids[0], ids[3]];
  for (const list of [false, true]) {
    assert.deepEqual(await children(observed, '', list), expected);
    assert.deepEqual(await children(observed, ';$top=1', list), [ids[2]]);
    assert.deepEqual(await children(standard, '', list), ids);
  }
  assert.deepEqual(await children(observed, ';$top=2'), expected.slice(0, 2));
  assert.deepEqual(await children(observed, ';$orderby=fullname'), [ids[3], ids[1], ids[2], ids[0]]);
  assert.deepEqual(await children(observed, ';$orderby=fullname desc;$top=1'), [ids[0]]);
  assert.deepEqual(await children(observed, ';$orderby=contactid desc'), expected.toReversed());
});

// @test-kind observation: Power Pages 2026-12-15 keyed child controls, two owned linked rows with top 0–3, sibling, sort and filter variants.
test('keyed nested collection links require a visible child beyond the requested page', async (t) => {
  const observed = {
    webApiReadResponse: 'jsonnet-indented',
    webApiCdsErrorCode: 'cdscode',
    webApiInnerError: 'all-errors',
    evidence: 'Child paging controls',
  };
  const settings = {
    ...KEYED_CONTACTS,
    'Webapi/account/fields': SETTINGS['Webapi/account/fields'].replace(',contact_customer_accounts', ''),
  };
  const { json } = await start(t, { observed, settings });
  const root = `/_api/accounts(${G(1)})`;
  const key = 'contact_customer_accounts@odata.nextLink';
  const nested = ';$expand=parentcustomerid($select=name)';
  const route = (options, inner = nested, prefix = '') =>
    root +
    '?$select=name&$expand=' +
    prefix +
    'contact_customer_accounts($select=contactid,fullname;' +
    options +
    inner +
    ')';
  for (const prefix of ['', 'primarycontactid($select=fullname),']) {
    const result = await json(route('$top=1', nested, prefix));
    assert.equal(result.status, 200);
    const link = new URL(result.body[key]);
    assert.equal(link.origin, result.url);
    assert.equal(link.pathname, root + '/contact_customer_accounts');
    assert.deepEqual([...link.searchParams.keys()], ['$select', '$top', '$expand', '$skiptoken']);
    assert.equal(link.searchParams.get('$select'), 'contactid,fullname');
    assert.equal(link.searchParams.get('$top'), '1');
    assert.equal(link.searchParams.get('$expand'), 'parentcustomerid($select=name)');
    assert.ok(link.searchParams.get('$skiptoken'));
    const denied = await json(link.pathname + link.search);
    assert.equal(denied.status, 403);
    const message = 'Attribute contact_customer_accounts in table account is not enabled for Web Api.';
    assert.deepEqual(denied.body.error, {
      code: '90040101',
      message,
      innererror: { code: '90040101', message, type: 'AttributePermissionIsMissing' },
    });
  }
  const sorted = await json(route('$orderby=fullname desc;$top=1'));
  assert.equal(new URL(sorted.body[key]).searchParams.get('$orderby'), 'fullname desc');
  for (const url of [
    route('$top=1', ''),
    route('$top=1', '', 'primarycontactid($select=fullname' + nested + '),'),
    route('$top=2'),
    route('$top=3'),
    route("$filter=fullname eq 'Ada Lovelace';$top=1"),
  ]) {
    const response = await json(url);
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body, key), false);
  }
  for (const inner of ['', nested]) {
    const invalid = await json(route('$top=0', inner));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.cdscode, '0x80060888');
    assert.equal(invalid.body.error.innererror.message, 'Invalid value for $top query option.');
  }
});

// @test-kind contract: long order values must not make the portal issue a continuation larger than it accepts.
test('a keyset site pages rows ordered by long Unicode text without losing rows', async (t) => {
  const observed = { webApiPagingCursor: 'keyset', evidence: 'Long order column fixture' };
  const state = fixture();
  state.mappings.account.fields.name.maxLength = 1000;
  for (const row of state.tables.account) row.name += '名'.repeat(500);
  const { json } = await start(t, { observed, state });
  const options = { headers: { Prefer: 'odata.maxpagesize=1' } };
  let page = await json('/_api/accounts?$select=name&$orderby=name desc&$top=3', options);
  for (const id of [G(3), G(2), G(1)]) {
    assert.equal(page.status, 200);
    assert.deepEqual(
      page.body.value.map((row) => row.accountid),
      [id],
    );
    if (id === G(1)) break;
    const url = new URL(page.body['@odata.nextLink']);
    assert.ok(url.searchParams.get('$skiptoken').length <= 2048);
    page = await json(url.pathname + url.search, options);
  }
  assert.equal(page.body['@odata.nextLink'], undefined);
});

// @test-kind contract: a site using keyset collection paging must also accept its own signed expansion links.
test('a keyset site follows every signed page of a nested child collection', async (t) => {
  const observed = {
    webApiReadResponse: 'jsonnet-indented',
    webApiMemberReads: 'served',
    webApiPagingCursor: 'keyset',
    evidence: 'Keyset collection and signed child continuation fixture',
  };
  const state = fixture();
  state.tables.contact[2].parentcustomerid = state.tables.contact[0].parentcustomerid;
  const { json } = await start(t, { settings: KEYED_CONTACTS, observed, state });
  const expand = 'contact_customer_accounts($select=contactid,fullname;$top=1;$expand=parentcustomerid($select=name))';
  const first = await json(`/_api/accounts(${G(1)})?$select=name&$expand=${expand}`);
  assert.equal(first.status, 200);
  assert.deepEqual(
    first.body.contact_customer_accounts.map((row) => row.contactid),
    [G(11)],
  );
  let link = first.body['contact_customer_accounts@odata.nextLink'];
  for (const id of [G(12), G(13)]) {
    const url = new URL(link);
    const page = await json(url.pathname + url.search);
    assert.equal(page.status, 200);
    assert.deepEqual(
      page.body.value.map((row) => row.contactid),
      [id],
    );
    link = page.body['@odata.nextLink'];
  }
  assert.equal(link, undefined);
});

// @test-kind observation: r15-spare-child-paging-a-1797787983313 child-paging:default-p1 and selected-p1 describe an empty expanded collection.
test('the context for nested children includes the configured fields when $select is omitted', async (t) => {
  const observed = { webApiReadResponse: 'jsonnet-indented', evidence: 'Nested child collection context' };
  const settings = { ...SETTINGS, 'Webapi/contact/fields': 'fullname,birthdate' };
  const state = fixture();
  state.tables.contact = [];
  const { json } = await start(t, { observed, settings, state });
  const base = `/_api/accounts(${G(1)})?$select=name&$expand=contact_customer_accounts`;
  for (const select of ['', '$select=fullname,birthdate;']) {
    const page = await json(`${base}(${select}$orderby=birthdate;$top=1;$expand=parentcustomerid($select=name))`);
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.contact_customer_accounts, []);
    assert.equal(
      page.body['@odata.context'].split('#')[1],
      'accounts(name,contact_customer_accounts(fullname,birthdate,parentcustomerid(name)))/$entity',
    );
  }
});

// @test-kind contract: a child continuation without an authored $select must bind the configured child columns.
test('a select-less child page follows its own link under an explicit child field list', async (t) => {
  const observed = {
    webApiReadResponse: 'jsonnet-indented',
    webApiMemberReads: 'served',
    webApiPagingCursor: 'keyset',
    evidence: 'Child continuation with configured columns',
  };
  const { json } = await start(t, { observed });
  const expand = 'contact_customer_accounts($top=1;$expand=parentcustomerid($select=name))';
  const first = await json(`/_api/accounts(${G(1)})?$select=name&$expand=${expand}`);
  assert.equal(first.status, 200);
  const link = new URL(first.body['contact_customer_accounts@odata.nextLink']);
  const next = await json(link.pathname + link.search);
  assert.equal(next.status, 200);
  assert.deepEqual(
    next.body.value.map((row) => row.contactid),
    [G(12)],
  );
  assert.equal(next.body['@odata.nextLink'], undefined);
});

// @test-kind security: scoped child continuations may not leak unreadable records or be reused against another parent.
test('nested child cursors enforce page, query and read boundaries', async (t) => {
  const observed = {
    webApiReadResponse: 'jsonnet-indented',
    webApiMemberReads: 'served',
    evidence: 'Signed child continuation fixture',
  };
  const three = fixture();
  three.tables.contact[2].parentcustomerid = three.tables.contact[0].parentcustomerid;
  const { json } = await start(t, { settings: KEYED_CONTACTS, observed, state: three });
  const url = `/_api/accounts(${G(1)})?$select=name&$expand=contact_customer_accounts($select=contactid,fullname;$top=1;$expand=parentcustomerid($select=name))`;
  const key = 'contact_customer_accounts@odata.nextLink';
  const first = await json(url);
  const link = new URL(first.body[key]),
    path = link.pathname + link.search;
  const next = await json(path);
  assert.equal(next.status, 200);
  assert.equal(next.body.value.length, 1);
  assert.deepEqual([first.body.contact_customer_accounts[0].contactid, next.body.value[0].contactid], [G(11), G(12)]);
  const lastLink = new URL(next.body['@odata.nextLink']);
  const last = await json(lastLink.pathname + lastLink.search);
  assert.equal(last.status, 200);
  assert.deepEqual(
    last.body.value.map((v) => v.contactid),
    [G(13)],
  );
  assert.equal(last.body['@odata.nextLink'], undefined);
  const preferred = { headers: { Prefer: 'odata.maxpagesize=1' } };
  const initial = await json(url, preferred);
  const child = new URL(initial.body[key]);
  const continuation = child.pathname + child.search;
  for (const options of [preferred, {}]) {
    const page = await json(continuation, options);
    assert.equal(page.status, 200);
    assert.deepEqual(
      page.body.value.map((v) => v.contactid),
      [G(12)],
    );
    const final = new URL(page.body['@odata.nextLink']);
    const end = await json(final.pathname + final.search, preferred);
    assert.equal(end.status, 200);
    assert.deepEqual(
      end.body.value.map((v) => v.contactid),
      [G(13)],
    );
    assert.equal(end.body['@odata.nextLink'], undefined);
  }
  assert.equal((await json(continuation, { headers: { Prefer: 'odata.maxpagesize=2' } })).status, 400);
  for (const invalid of [
    path.replace(G(1), G(2)),
    path.replace('$top=1', '$top=2'),
    path + 'x',
    path + '.',
    path + '..',
  ])
    assert.equal((await json(invalid)).status, 400);
  const updated = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { name: 'Changed' } });
  assert.equal(updated.status, 204);
  assert.equal((await json(path)).status, 400);
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  state.permissions = [
    { id: 'accounts', entity: 'account', scope: 'global', roles: ['Reader'], operations: ['read'] },
    { id: 'own', entity: 'contact', scope: 'self', roles: ['Reader'], operations: ['read'] },
  ];
  const scoped = await start(t, { settings: KEYED_CONTACTS, observed, state });
  const visible = await scoped.json(url);
  assert.equal(visible.status, 200);
  assert.deepEqual(
    visible.body.contact_customer_accounts.map((v) => v.contactid),
    [G(11)],
  );
  assert.equal(Object.hasOwn(visible.body, key), false);
  const single = await start(t, { settings: KEYED_CONTACTS, observed: LOCAL_READS });
  assert.equal(Object.hasOwn((await single.json(url)).body, key), false);
});

// @test-kind observation: Linked Power Pages 2026-12-15, parallel-list and list-children with inverse lookups, keyed controls and plain list expansions.
test('observed list expansions back to the parent suppress synthetic link metadata', async (t) => {
  const observed = { webApiReadResponse: 'jsonnet-indented', evidence: 'Nested collection fixture' };
  const { json } = await start(t, { observed });
  const standard = await start(t);
  const path = '/_api/accounts';
  const key = path + '(' + G(1) + ')';
  const list = path + '?$filter=accountid eq ' + G(1) + '&$select=name';
  const nested = 'contact_customer_accounts($select=fullname;$expand=parentcustomerid($select=name))';
  const option = '&$expand=' + nested;
  const sibling = 'primarycontactid($select=fullname;$expand=parentcustomerid($select=name)),';
  for (const prefix of ['', sibling]) {
    const result = await json(list + '&$expand=' + prefix + nested);
    assert.equal(result.status, 200);
    assert.equal(result.body['@Microsoft.Dynamics.CRM.totalrecordcount'], 0);
    const [account] = result.body.value;
    assert.equal(Object.hasOwn(account, 'contact_customer_accounts@odata.nextLink'), false);
    assert.equal(account.contact_customer_accounts.length, 2);
    if (prefix) assert.equal(account.primarycontactid.parentcustomerid.accountid, G(1));
    for (const child of account.contact_customer_accounts) {
      assert.deepEqual(Object.keys(child), ['contactid', 'fullname', 'parentcustomerid']);
      assert.equal(child.parentcustomerid.accountid, G(1));
    }
  }
  const keyed = await json(key + '?$select=name' + option);
  assert.equal(keyed.status, 200);
  assert.ok(keyed.body.contact_customer_accounts[0]['@odata.etag']);
  const plain = await json(list + '&$expand=contact_customer_accounts($select=fullname)');
  assert.equal(plain.status, 200);
  assert.equal(plain.body['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  const [account] = plain.body.value;
  assert.ok(account['contact_customer_accounts@odata.nextLink']);
  assert.ok(account.contact_customer_accounts[0]['@odata.etag']);
  assert.equal(account.contact_customer_accounts[0]._parentcustomerid_value, G(1));
  // The same without the setting of the JSON format (recorded live 2026-12-24, two runs).
  const compact = await standard.json(list + option);
  assert.equal(compact.status, 200);
  assert.equal(compact.body['@Microsoft.Dynamics.CRM.totalrecordcount'], 0);
  assert.equal(Object.hasOwn(compact.body.value[0], 'contact_customer_accounts@odata.nextLink'), false);
  assert.deepEqual(
    compact.body.value[0].contact_customer_accounts.map((child) => Object.hasOwn(child, '@odata.etag')),
    [false, false],
  );
});

// @test-kind observation: Linked Power Pages 2026-12-15, parent-children and parent-both, keyed lookups with nested inverse collections.
test('observed keyed lookups keep sibling fields but return an empty expanded inverse collection', async (t) => {
  const { json } = await start(t, {
    settings: KEYED_CONTACTS,
    observed: { webApiReadResponse: 'jsonnet-indented', evidence: 'Nested lookup fixture' },
  });
  const standard = await start(t, { settings: KEYED_CONTACTS });
  const lookup = '/_api/contacts(' + G(11) + ')?$select=fullname&$expand=parentcustomerid($select=name;$expand=';
  const suffix = 'contact_customer_accounts($select=fullname))';
  for (const prefix of ['', 'primarycontactid($select=fullname),']) {
    const path = lookup + prefix + suffix;
    const result = await json(path);
    assert.equal(result.status, 200);
    const account = result.body.parentcustomerid;
    assert.deepEqual(account.contact_customer_accounts, []);
    assert.equal(account.name, 'Contoso');
    if (prefix) assert.equal(account.primarycontactid.contactid, G(11));
    const list = await json('/_api/contacts?$filter=contactid eq ' + G(11) + '&' + path.split('?')[1]);
    assert.equal(list.status, 200);
    const parent = list.body.value[0].parentcustomerid;
    assert.equal(list.body['@Microsoft.Dynamics.CRM.totalrecordcount'], 0);
    assert.equal(parent.contact_customer_accounts.length, 2);
    for (const child of parent.contact_customer_accounts) assert.equal(Object.hasOwn(child, '@odata.etag'), false);
    // The same without the setting of the JSON format (recorded live 2026-12-24, two runs).
    const compact = await standard.json(path);
    assert.equal(compact.status, 200);
    assert.deepEqual(compact.body.parentcustomerid.contact_customer_accounts, []);
  }
});

// @test-kind observation: Power Pages nested read controls 2026-12-15, key-many-many, list-many-many, list-one-one-many-root-sibling and list-one-one-one.
test('observed nested collection metadata depends on the root and the full expansion tree', async (t) => {
  const state = fixture();
  state.mappings.contact.relationships.account_primary_contact = {
    entity: 'account',
    from: 'contactid',
    to: 'primarycontactid',
    many: true,
  };
  const { json } = await start(t, {
    state,
    observed: { webApiReadResponse: 'jsonnet-indented', evidence: 'Nested collection controls' },
  });
  const keyed = '/_api/accounts(' + G(1) + ')?$select=name&$expand=';
  const list = '/_api/accounts?$filter=accountid eq ' + G(1) + '&$select=name&$expand=';
  const many = 'contact_customer_accounts($select=fullname;$expand=account_primary_contact($select=name))';
  const row = await json(keyed + many);
  assert.equal(row.status, 200);
  for (const child of row.body.contact_customer_accounts) assert.deepEqual(child.account_primary_contact, []);
  const collection = await json(list + many);
  assert.equal(collection.status, 200);
  const account = collection.body.value[0];
  const contact = account.contact_customer_accounts.find((v) => v.contactid === G(11));
  assert.deepEqual(contact.account_primary_contact, [{ accountid: G(1), name: 'Contoso' }]);
  assert.equal(Object.hasOwn(contact, '@odata.etag'), false);
  const chain = 'primarycontactid($select=fullname;$expand=parentcustomerid($select=name;$expand=';
  const sibling = 'contact_customer_accounts($select=fullname)';
  const third = await json(list + chain + sibling + ')),' + sibling);
  assert.equal(third.status, 200);
  const result = third.body.value[0];
  assert.equal(Object.hasOwn(result, 'contact_customer_accounts@odata.nextLink'), false);
  assert.equal(Object.hasOwn(result.contact_customer_accounts[0], '@odata.etag'), false);
  const inner = result.primarycontactid.parentcustomerid.contact_customer_accounts;
  assert.equal(inner.length, 2);
  assert.equal(Object.hasOwn(inner[0], '@odata.etag'), false);
  const lookups = await json(list + chain + 'primarycontactid($select=fullname)))');
  assert.equal(lookups.status, 200);
  assert.equal(lookups.body['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
});

test('$apply groupby and aggregate on a site that answers the values', async (t) => {
  const { json } = await start(t, {
    observed: { webApiApply: 'local' },
  });
  const { status, body } = await json(
    '/_api/accounts?$apply=groupby((statecode),aggregate(employees with sum as total))',
  );
  assert.equal(status, 200);
  assert.deepEqual(body.value.map((row) => [row.statecode, row.total]).sort(), [
    [0, 15],
    [1, 30],
  ]);
});

// @test-kind observation+unproven: the column and navigation route answers are hosted session F1 captures (paqvilo-developer hosted-f1 summary-F1 API-02c, runs/a and runs/b odata-shapes property, property-value, navigation-contact, navigation-collection); the navigation $count answer is the follow-up capture (summary-F1 Follow-up 2026-11-27, runs/a and runs/b nav-followup navcount-*); the table /$count refusal is the capture of 2026-12-15 and upstream-fields-star; the alternate key and ETag reads stay local models
test('single property, $value, navigation and $count routes', async () => {
  const { json, call } = shared;
  const allColumns = (table) => columnRefusal('All Columns', table);
  assert.deepEqual((await json(`/_api/accounts(${G(1)})/name`)).body.error, allColumns('account'));
  assert.equal(await (await call(`/_api/accounts(${G(1)})/name/$value`)).text(), 'Contoso');
  assert.equal((await call(`/_api/accounts(${G(3)})/revenue/$value`)).status, 204, 'a null value answers 204');
  const related = await json(`/_api/accounts(${G(1)})/contact_customer_accounts?$select=fullname&$orderby=fullname`);
  assert.deepEqual(related.body.error, allColumns('account'));
  const single = await json(`/_api/contacts(${G(11)})/parentcustomerid?$select=name`);
  assert.deepEqual(single.body.error, allColumns('contact'));
  // A navigation $count answers 400 9004010A (hosted session F1 follow-up 2026-11-27, runs/a and runs/b nav-followup).
  assert.equal((await call(`/_api/accounts(${G(1)})/contact_customer_accounts/$count`)).status, 400);
  // The column list goes to the scalar route too, which Dataverse refuses (three hosted sites).
  const counted = await json('/_api/accounts/$count');
  assert.deepEqual([counted.status, counted.body.error.cdscode], [400, '0x80060888']);
  const alternate = await json("/_api/accounts(accountnumber='ACC-0002')?$select=name");
  assert.equal(alternate.body.name, 'Fabrikam');
  const missing = await json(`/_api/accounts(${G(9)})`);
  assert.equal(missing.status, 404);
  // No cdscode and no inner error, also with Webapi/error/innererror (hosted session F1 summary-F1 API-02c).
  assert.deepEqual(missing.body.error, { code: '9004010D', message: 'Common Data Service error occurred.' });
  const etag = (await json(`/_api/accounts(${G(1)})?$select=name`)).body['@odata.etag'];
  assert.equal(
    (await call(`/_api/accounts(${G(1)})?$select=name`, { headers: { 'If-None-Match': etag } })).status,
    200,
    'the portal ignores If-None-Match',
  );
});

test('writes: create, representation, update, upsert, preconditions, property PUT/DELETE and delete', async (t) => {
  const { json, call, app } = await start(t, { observed: LOCAL_WRITE_HEADERS });
  const created = await call('/_api/accounts', {
    method: 'POST',
    body: { name: 'Litware', revenue: 10.555, industrycode: 2 },
  });
  assert.equal(created.status, 204);
  const id = created.headers.get('entityid');
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(created.headers.get('odata-entityid'), `${app.url}/api/data/v9.1/accounts(${id})`);
  const row = app.store.snapshot().tables.account.find((item) => item.accountid === id);
  assert.equal(row.revenue, 10.56, 'money values round to the column precision');
  assert.equal(row.statecode, 0);
  assert.equal(row.statuscode, 1, 'statuscode defaults from statecode');
  assert.match(row.createdon, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(row.accountnumber, 'ACC-1000', 'autonumber columns follow AutoNumberFormat from seed 1000');
  const represented = await json('/_api/accounts?$select=name', {
    method: 'POST',
    body: { name: 'Adatum' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(represented.status, 201);
  assert.equal(represented.body.name, 'Adatum');
  assert.equal(represented.headers.get('preference-applied'), null);
  const etag = (await json(`/_api/accounts(${G(1)})?$select=name`)).body['@odata.etag'];
  const stale = await json(`/_api/accounts(${G(1)})`, {
    method: 'PATCH',
    body: { name: 'Contoso 2' },
    headers: { 'If-Match': 'W/"1"' },
  });
  assert.equal(stale.status, 412);
  assert.equal(stale.body.error.innererror.code, '0x80060882');
  assert.equal(
    (
      await call(`/_api/accounts(${G(1)})`, {
        method: 'PATCH',
        body: { name: 'Contoso 2' },
        headers: { 'If-Match': etag },
      })
    ).status,
    204,
  );
  assert.notEqual(
    (await json(`/_api/accounts(${G(1)})?$select=name`)).body['@odata.etag'],
    etag,
    'updates change the row version',
  );
  const upsertId = G(77);
  const upserted = await json(`/_api/accounts(${upsertId})?$select=name`, {
    method: 'PATCH',
    body: { name: 'Upserted' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(upserted.status, 201);
  assert.equal(upserted.body.accountid, upsertId);
  const noCreate = await json(`/_api/accounts(${G(78)})`, {
    method: 'PATCH',
    body: { name: 'Never' },
    headers: { 'If-Match': '*' },
  });
  assert.equal(noCreate.status, 404);
  const noUpdate = await json(`/_api/accounts(${upsertId})`, {
    method: 'PATCH',
    body: { name: 'Never' },
    headers: { 'If-None-Match': '*' },
  });
  assert.equal(noUpdate.status, 412);
  const byKey = await call("/_api/accounts(accountnumber='ACC-0002')", {
    method: 'PATCH',
    body: { name: 'Fabrikam 2' },
  });
  assert.equal(byKey.status, 204);
  assert.equal(app.store.snapshot().tables.account.find((item) => item.accountid === G(2)).name, 'Fabrikam 2');
  assert.equal(
    (await call(`/_api/accounts(${G(2)})/description`, { method: 'PUT', body: { value: 'Described' } })).status,
    204,
  );
  assert.equal(app.store.snapshot().tables.account.find((item) => item.accountid === G(2)).description, 'Described');
  assert.equal((await call(`/_api/accounts(${G(2)})/description`, { method: 'DELETE' })).status, 204);
  assert.equal(app.store.snapshot().tables.account.find((item) => item.accountid === G(2)).description, null);
  assert.equal((await call(`/_api/accounts(${G(2)})`, { method: 'DELETE' })).status, 204);
  assert.equal(
    app.store.snapshot().tables.account.some((item) => item.accountid === G(2)),
    false,
  );
  // An empty object creates a row with the table's defaults (dec17-portal spare-more create-empty-body, runs a and b: 204
  // and a row the following DELETE removed).
  const before = app.store.snapshot().tables.account.length;
  const empty = await call('/_api/accounts', { method: 'POST', body: {} });
  assert.equal(empty.status, 204);
  assert.equal(app.store.snapshot().tables.account.length, before + 1);
  const collection = await json('/_api/accounts', { method: 'PATCH', body: { name: 'x' } });
  assert.equal(collection.status, 405);
});

test('write validation follows Dataverse types inside the CDSError envelope', async (t) => {
  const { json } = await start(t, { observed: { ...LOCAL_WRITE_HEADERS, webApiErrorDetails: 'diagnostic' } });
  const cases = [
    [{ name: 5 }, '0x80048d19', "Cannot convert the literal '5' to the expected type 'Edm.String'."],
    [
      { employees: 'not-integer' },
      '0x80048d19',
      "Cannot convert the literal 'not-integer' to the expected type 'Edm.Int32'.",
    ],
    [
      { name: 'x'.repeat(41) },
      '0x80044331',
      "A validation error occurred.  The length of the 'name' attribute of the 'account' entity exceeded the maximum allowed length of '40'.",
    ],
    [{ openedon: '2026-02-30' }, '0x80048d19', null],
  ];
  for (const [body, innerCode, message] of cases) {
    const response = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.error.code, '9004010D');
    assert.equal(response.body.error.message, 'Common Data Service error occurred.');
    assert.equal(response.body.error.innererror.code, innerCode);
    if (message) assert.equal(response.body.error.innererror.message, message);
  }
  const dateOnly = await json(`/_api/accounts(${G(1)})?$select=openedon`, {
    method: 'PATCH',
    body: { openedon: '2026-02-03T22:00:00Z' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(dateOnly.status, 400, 'true DateOnly uses the Edm.Date reader, not timestamp truncation');
  assert.equal(dateOnly.body.error.innererror.code, '0x80048d19');
  const calendar = await json(`/_api/accounts(${G(1)})?$select=openedon`, {
    method: 'PATCH',
    body: { openedon: '2026-02-03' },
    headers: { Prefer: 'return=representation' },
  });
  assert.equal(calendar.body.openedon, '2026-02-03');
  const bad = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { name: '' } });
  assert.equal(bad.status, 204, 'empty text is stored as null');
});

test('innererror is omitted unless Webapi/error/innererror is true', async (t) => {
  const { json } = await start(t, { settings: { ...SETTINGS, 'Webapi/error/innererror': 'false' } });
  const response = await json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { name: 5 } });
  assert.equal(response.status, 400);
  // cdscode is sent without the inner error setting (hosted session F1 summary-F1 API-02c, two runs).
  assert.deepEqual(Object.keys(response.body.error).sort(), ['cdscode', 'code', 'message']);
});

const ALL_ERRORS = { webApiInnerError: 'all-errors', webApiErrorDetails: 'diagnostic' };
const DATAVERSE_ERRORS = { webApiInnerError: 'dataverse-errors', evidence: 'synthetic: Dataverse failures only' };

test('Webapi/error/innererror true adds innererror to every error envelope, without an observed setting', async (t) => {
  const { json } = await start(t);
  const unexpected = 'An unexpected error occurred while processing the request';
  assert.deepEqual((await json('/_api/ppsimparitymissings?$top=1')).body.error, {
    code: '9004010A',
    message: unexpected,
    innererror: { code: '9004010A', message: unexpected, type: 'UnexpectedError' },
  });
  const configuration = 'Configuration table adx_webpage is not supported.';
  assert.deepEqual((await json('/_api/adx_webpages?$top=1')).body.error, {
    code: '9004010E',
    message: configuration,
    innererror: { code: '9004010E', message: configuration, type: 'ConfigurationResourceNotSupported' },
  });
  const notEnabled = 'Resource not found for the segment mspp_webpage.';
  assert.deepEqual((await json('/_api/mspp_webpages')).body.error, {
    code: '9004010C',
    message: notEnabled,
    innererror: { code: '9004010C', message: notEnabled, type: 'ResourceDoesNotExists' },
  });
  const column = 'Attribute secretnote in table contact is not enabled for Web Api.';
  assert.deepEqual((await json('/_api/contacts?$select=secretnote&$top=1')).body.error, {
    code: '90040101',
    message: column,
    innererror: { code: '90040101', message: column, type: 'AttributePermissionIsMissing' },
  });
  // Dataverse failures keep their code and message without a portal exception type; here with the text of Mirage.
  const detailed = await start(t, { observed: { webApiErrorDetails: 'diagnostic' } });
  const cds = await detailed.json(`/_api/accounts(${G(1)})`, { method: 'PATCH', body: { name: 5 } });
  assert.deepEqual(cds.body.error, {
    code: '9004010D',
    message: 'Common Data Service error occurred.',
    cdscode: '0x80048d19',
    innererror: {
      code: '0x80048d19',
      message: "Cannot convert the literal '5' to the expected type 'Edm.String'.",
    },
  });
});

// @test-kind contract: the module's own innererror scoping over its non-empty error codes
test('innererror scopes: Webapi/error/innererror false wins, dataverse-errors keeps it to Dataverse failures', async (t) => {
  const hidden = await start(t, {
    observed: ALL_ERRORS,
    settings: { ...SETTINGS, 'Webapi/error/innererror': 'false' },
  });
  assert.deepEqual(Object.keys((await hidden.json('/_api/ppsimparitymissings')).body.error).sort(), [
    'code',
    'message',
  ]);
  const plain = await start(t, { observed: DATAVERSE_ERRORS });
  assert.deepEqual(Object.keys((await plain.json('/_api/ppsimparitymissings')).body.error).sort(), ['code', 'message']);
  const read = new DataError('x', 403, 'PermissionDenied', { operation: 'read', table: 'account' });
  assert.deepEqual(
    webApiErrorResponse(read, { innerError: true, innerErrorScope: 'all-errors' }).body.error.innererror,
    {
      code: '90040120',
      message: "You don't have permission to read the account table.",
      type: 'EntityPermissionReadIsMissing',
    },
  );
  const unhandled = webApiErrorResponse(new Error('boom'), { innerError: true, innerErrorScope: 'all-errors' });
  assert.deepEqual(
    unhandled.body.error.innererror,
    {
      code: '9004010A',
      message: 'An unexpected error occurred while processing the request.',
      type: 'UnexpectedError',
    },
    'an unhandled failure is the generic 9004010A',
  );
  assert.equal(
    webApiErrorResponse(read, { innerError: true, innerErrorScope: 'dataverse-errors' }).body.error.innererror,
    undefined,
  );
  assert.equal(webApiErrorResponse(read).body.error.innererror, undefined, 'no site setting, no innererror');
  const token = new DataError('x', 403, 'HttpAntiForgeryException');
  assert.equal(
    webApiErrorResponse(token, { innerError: true, innerErrorScope: 'all-errors' }).body.error.innererror.type,
    'HttpAntiForgeryException',
  );
  const session = new DataError('x', 401, 'MissingPortalSessionCookie');
  assert.equal(
    webApiErrorResponse(session, { innerError: true, innerErrorScope: 'all-errors' }).body.error.innererror.type,
    'MissingPortalSessionCookie',
  );
});

const anonymousState = (permissions) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = permissions;
  state.simulator.identity = { id: null, roles: [] };
  return state;
};

test('the table permission check precedes the select-less projection of a collection read', async (t) => {
  const denied = await start(t, { state: anonymousState([]) });
  const select = await denied.json('/_api/contacts?$top=1');
  assert.equal(select.status, 403);
  assert.deepEqual(select.body.error, readRefusal('contact'));
  const granted = await start(t, {
    state: anonymousState([
      { id: 'public-contacts', entity: 'contact', scope: 'global', roles: ['Anonymous Users'], operations: ['read'] },
    ]),
  });
  assert.deepEqual(
    (await granted.json('/_api/contacts?$select=secretnote&$top=1')).body.error,
    columnRefusal('secretnote', 'contact'),
  );
  // Live sites answer a select-less collection read with the listed columns (three hosted sites, signed in and
  // anonymous, two runs each), although Microsoft Learn (power-pages/configure/read-operations) documents an error.
  const selectLess = await granted.json('/_api/contacts?$top=1');
  assert.equal(selectLess.status, 200);
  for (const row of selectLess.body.value) assert.equal(Object.hasOwn(row, 'secretnote'), false);
});

test("Web API responses carry the site's HTTP/* headers and no X-Content-Type-Options of their own", async (t) => {
  const policy = "default-src 'self'; object-src 'none'; connect-src 'self' https://*.example.org";
  const { call } = await start(t, {
    settings: {
      ...SETTINGS,
      'HTTP/Content-Security-Policy': policy,
      'HTTP/Content-Security-Policy/InjectHeader': 'true',
      'HTTP/X-Frame-Options': 'DENY',
      'HTTP/Referrer-Policy': 'strict-origin-when-cross-origin',
      ...EVERY_COLUMN.settings,
    },
    observed: EVERY_COLUMN.observed,
  });
  // A collection, an error and the plain-text $count.
  for (const route of ['/_api/accounts?$select=name', '/_api/ppsimparitymissings', '/_api/accounts/$count']) {
    const { headers } = await call(route);
    assert.equal(headers.get('content-security-policy'), policy, route);
    assert.equal(headers.get('x-frame-options'), 'DENY', route);
    // None without HTTP/X-Content-Type-Options (dec17-portal, three sites, 74 runs).
    assert.equal(headers.get('x-content-type-options'), null, route);
    assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin', route);
    assert.equal(headers.get('cache-control'), 'no-cache', route);
  }
  const off = await start(t, {
    settings: {
      ...SETTINGS,
      'HTTP/Content-Security-Policy': policy,
      'HTTP/Content-Security-Policy/InjectHeader': 'false',
    },
  });
  assert.equal((await off.json('/_api/accounts?$select=name')).headers.get('content-security-policy'), null);
});

test('Self, Contact and Account grants give anonymous visitors no row', async (t) => {
  for (const scope of ['self', 'contact', 'account']) {
    const { json } = await start(t, {
      state: anonymousState([
        { id: `anonymous-${scope}`, entity: 'contact', scope, roles: ['Anonymous Users'], operations: ['read'] },
      ]),
    });
    const read = await json('/_api/contacts?$select=fullname');
    // The site compares with the empty id: a list without rows (recorded 2026-12-24, two runs).
    assert.deepEqual([read.status, read.body.value], [200, []], scope);
  }
  // A parent chain that ends in a global grant shows its rows, one that ends in Self shows none.
  const chain = (rootScope) =>
    anonymousState([
      { id: 'root', entity: 'account', scope: rootScope, roles: ['Anonymous Users'], operations: ['read'] },
      {
        id: 'child',
        entity: 'contact',
        scope: 'parent',
        parentPermissionId: 'root',
        roles: ['Anonymous Users'],
        operations: ['read'],
        relationship: { entity: 'account', from: 'parentcustomerid', to: 'accountid' },
      },
    ]);
  const viaGlobal = await (await start(t, { state: chain('global') })).json('/_api/contacts?$select=fullname');
  assert.equal(viaGlobal.status, 200);
  assert.deepEqual(viaGlobal.body.value.map((row) => row.fullname).sort(), ['Ada Lovelace', 'Bob Stone']);
  const viaSelf = await (await start(t, { state: chain('self') })).json('/_api/contacts?$select=fullname');
  assert.deepEqual([viaSelf.status, viaSelf.body.value], [200, []]);
  // A signed-in contact keeps its Self grant.
  const signedIn = anonymousState([
    { id: 'own', entity: 'contact', scope: 'self', roles: ['Authenticated Users'], operations: ['read'] },
  ]);
  signedIn.simulator.identity = { id: G(12), roles: [] };
  const own = await (await start(t, { state: signedIn })).json('/_api/contacts?$select=fullname');
  assert.equal(own.status, 200);
  assert.deepEqual(
    own.body.value.map((row) => row.fullname),
    ['Bob Stone'],
  );
});

test("the OData v3 key form guid'…' is rejected while parsing the URL, before any permission check", async (t) => {
  assert.throws(
    () => parseWebApiRoute(`/_api/contacts(guid'${G(11)}')`),
    (error) => error.status === 400 && error.code === 'UnsupportedKeySyntax',
  );
  assert.throws(
    () => parseWebApiRoute(`/_api/accounts(${G(1)})/account_tags(guid'${G(21)}')/$ref`),
    (error) => error.status === 400,
  );
  const { json } = await start(t, { state: anonymousState([]), observed: ALL_ERRORS });
  const unexpected = 'An unexpected error occurred while processing the request';
  const v3 = await json(`/_api/contacts(guid'${G(11)}')?$select=contactid`);
  assert.equal(v3.status, 400);
  assert.deepEqual(v3.body.error, {
    code: '9004010A',
    message: unexpected,
    innererror: { code: '9004010A', message: unexpected, type: 'UnexpectedError' },
  });
  assert.equal(v3.headers.get('x-sim-error-code'), 'UnsupportedKeySyntax');
  const denied = "You don't have permission to read the contact table.";
  const v4 = await json(`/_api/contacts(${G(11)})?$select=contactid`);
  assert.equal(v4.status, 403);
  assert.deepEqual(v4.body.error, {
    code: '90040120',
    message: denied,
    innererror: { code: '90040120', message: denied, type: 'EntityPermissionReadIsMissing' },
  });
});

test('observed anonymousDataAccess blocked denies anonymous reads that an Anonymous Users grant allows', async (t) => {
  const permissions = [
    { id: 'public-accounts', entity: 'account', scope: 'global', roles: ['Anonymous Users'], operations: ['read'] },
    { id: 'public-tags', entity: 'tag', scope: 'global', roles: ['Anonymous Users'], operations: ['create'] },
    { id: 'members', entity: 'account', scope: 'global', roles: ['Authenticated Users'], operations: ['read'] },
  ];
  const open = await start(t, { state: anonymousState(permissions) });
  assert.equal(
    (await open.json('/_api/accounts?$select=name&$top=1')).status,
    200,
    "the export's grant applies by default",
  );
  const blocked = { anonymousDataAccess: 'blocked', evidence: 'synthetic: Disable anonymous access' };
  const anonymous = await start(t, { state: anonymousState(permissions), observed: blocked });
  const read = await anonymous.json('/_api/accounts?$select=name&$top=1');
  assert.equal(read.status, 403);
  assert.deepEqual(read.body.error, readRefusal('account'));
  assert.equal(
    (await anonymous.json('/_api/accounts?$top=1')).body.error.code,
    '90040120',
    'permission before the select requirement',
  );
  const fetchXml = encodeURIComponent('<fetch><entity name="account"><attribute name="name"/></entity></fetch>');
  assert.equal((await anonymous.json(`/_api/accounts?fetchXml=${fetchXml}`)).body.error.code, '90040120');
  const created = await anonymous.json('/_api/tags', { method: 'POST', body: { name: 'Bronze' } });
  assert.equal(created.status, 204, 'anonymous visitors can still write data');
  const signedIn = anonymousState(permissions);
  signedIn.simulator.identity = { id: G(11), roles: [] };
  const member = await start(t, { state: signedIn, observed: blocked });
  assert.equal((await member.json('/_api/accounts?$select=name&$top=1')).status, 200, 'signed-in users are unaffected');
});

test('deep insert, @odata.bind and $ref associate/disassociate', async (t) => {
  const { json, call, app } = await start(t);
  const created = await call('/_api/accounts', {
    method: 'POST',
    body: {
      name: 'Deep',
      primarycontactid: { fullname: 'Deep Contact' },
      contact_customer_accounts: [{ fullname: 'Child One' }],
      'account_tags@odata.bind': [`/tags(${G(22)})`],
    },
  });
  assert.equal(created.status, 204);
  const id = created.headers.get('entityid');
  const tables = app.store.snapshot().tables;
  const deepContact = tables.contact.find((row) => row.fullname === 'Deep Contact');
  assert.equal(tables.account.find((row) => row.accountid === id).primarycontactid.id, deepContact.contactid);
  assert.equal(tables.contact.find((row) => row.fullname === 'Child One').parentcustomerid.id, id);
  assert.ok(tables.account_tag.some((edge) => edge.accountid === id && edge.tagid === G(22)));
  const bound = await call(`/_api/contacts(${G(13)})`, {
    method: 'PATCH',
    body: { 'parentcustomerid@odata.bind': `${app.url}/_api/accounts(${G(3)})` },
  });
  assert.equal(bound.status, 204);
  assert.equal(app.store.snapshot().tables.contact.find((row) => row.contactid === G(13)).parentcustomerid.id, G(3));
  const foreign = await json(`/_api/contacts(${G(13)})`, {
    method: 'PATCH',
    body: { 'parentcustomerid@odata.bind': `https://other.example/_api/accounts(${G(3)})` },
  });
  assert.equal(foreign.status, 400);
  assert.equal(
    (
      await call(`/_api/accounts(${G(1)})/account_tags/$ref`, {
        method: 'POST',
        body: { '@odata.id': `${app.url}/_api/tags(${G(22)})` },
      })
    ).status,
    204,
  );
  assert.equal(app.store.snapshot().tables.account_tag.filter((edge) => edge.accountid === G(1)).length, 2);
  assert.equal(
    (
      await call(
        `/_api/accounts(${G(1)})/account_tags/$ref?$id=${encodeURIComponent(`${app.url}/_api/tags(${G(21)})`)}`,
        { method: 'DELETE' },
      )
    ).status,
    204,
  );
  assert.equal((await call(`/_api/accounts(${G(1)})/account_tags(${G(22)})/$ref`, { method: 'DELETE' })).status, 204);
  assert.equal(
    app.store.snapshot().tables.account_tag.some((edge) => edge.accountid === G(1)),
    false,
  );
  assert.equal(
    (
      await call(`/_api/contacts(${G(13)})/parentcustomerid/$ref`, {
        method: 'PUT',
        body: { '@odata.id': `${app.url}/_api/accounts(${G(1)})` },
      })
    ).status,
    204,
  );
  assert.equal(app.store.snapshot().tables.contact.find((row) => row.contactid === G(13)).parentcustomerid.id, G(1));
  assert.equal((await call(`/_api/contacts(${G(13)})/parentcustomerid/$ref`, { method: 'DELETE' })).status, 204);
  assert.equal(app.store.snapshot().tables.contact.find((row) => row.contactid === G(13)).parentcustomerid, null);
  const wrongTarget = await json(`/_api/accounts(${G(1)})/account_tags/$ref`, {
    method: 'POST',
    body: { '@odata.id': `${app.url}/_api/contacts(${G(11)})` },
  });
  assert.equal(wrongTarget.status, 400);
});

test('alternate keys are unique and duplicate primary keys are rejected', async (t) => {
  // Writing the primary key itself requires it in the Web API column list.
  const { json } = await start(t, {
    settings: { ...SETTINGS, 'Webapi/account/fields': `accountid,${SETTINGS['Webapi/account/fields']}` },
  });
  const duplicateKey = await json('/_api/accounts', {
    method: 'POST',
    body: { name: 'Copy', accountnumber: 'ACC-0001' },
  });
  assert.equal(duplicateKey.status, 412);
  // 0x80060892 DuplicateRecordEntityKey; 0x80040237 stays for If-None-Match: * and a duplicate primary key. The portal
  // /_api inner code for a duplicate alternate key is not observed natively, so it is a guess.
  assert.equal(duplicateKey.body.error.innererror.code, '0x80060892');
  const duplicateId = await json('/_api/accounts', { method: 'POST', body: { name: 'Copy', accountid: G(1) } });
  assert.equal(duplicateId.status, 412);
});

// @test-kind unproven+observation+security: local model of the portal Web API refusals (file kind), which refuse writes without the anti-forgery token; the token refusals are hosted session F4's 401 90040107 (paqvilo-developer hosted-f4 swap runs a and b); the cloud-flow answer for an id no consumer has is hosted session F8's 404 IncorrectFlowId (roles group, paqvilo-developer hosted-f8 summary-F8.md)
test('anti-forgery tokens, disabled tables, configuration tables, entity set names and cloud flows', async (t) => {
  const { json, call } = shared;
  const missing = await json('/_api/accounts', { method: 'POST', body: { name: 'No token' }, token: false });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, '90040107');
  const mismatch = await json('/_api/accounts', {
    method: 'POST',
    body: { name: 'Bad token' },
    token: false,
    headers: { __RequestVerificationToken: 'wrong' },
  });
  // A token the runtime did not issue is 401 90040107.
  assert.equal(mismatch.status, 401);
  assert.equal(mismatch.body.error.code, '90040107');
  assert.match(
    mismatch.body.error.message,
    /^Request validation failed : The anti-forgery token could not be decrypted\./,
  );
  assert.equal((await call('/_api/accounts?$select=name')).status, 200, 'reads need no token');
  const snippet = await json('/_api/adx_contentsnippets');
  assert.equal(snippet.status, 404);
  assert.deepEqual(
    snippet.body.error,
    refusal(
      '9004010E',
      'Configuration table adx_contentsnippet is not supported.',
      'ConfigurationResourceNotSupported',
    ),
  );
  // Segments are entity set names: an unknown set, a logical name or a function names no
  // entity set and answers 400 9004010A on a site without the JSON.NET gateway.
  const plain = await start(t, { observed: LOCAL_READS });
  for (const route of ['/_api/ppsimparitymissings?$top=1', '/_api/account', '/_api/WhoAmI']) {
    const unknown = await plain.json(route);
    assert.equal(unknown.status, 400, route);
    assert.deepEqual(unknown.body.error, UNEXPECTED, route);
    assert.equal(unknown.headers.get('x-sim-error-code'), 'UnknownEntitySet', route);
  }
  const virtualTable = await json('/_api/mspp_webpages');
  assert.equal(virtualTable.status, 404);
  assert.deepEqual(
    virtualTable.body.error,
    refusal('9004010C', 'Resource not found for the segment mspp_webpage.', 'ResourceDoesNotExists'),
  );
  assert.equal(
    (await json('/_api/mspp_websiteaccesses')).body.error.message,
    'Resource not found for the segment mspp_websiteaccess.',
  );
  assert.equal(
    (await json('/_api/powerpagecomponents')).body.error.message,
    'Resource not found for the segment powerpagecomponent.',
  );
  const flow = await json('/_api/cloudflow/v1.0/trigger/7f2a2b2c-1111-2222-3333-444455556666', {
    method: 'POST',
    body: { eventData: '{}' },
    headers: { 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(flow.status, 404);
  assert.deepEqual(flow.body, { ErrorCode: '00000005', Message: 'IncorrectFlowId' });
  const duplicate = await json('/_api/accounts?$select=name&$select=revenue');
  assert.equal(duplicate.status, 400);
});

test('FetchXML through the Web API: aliases carry AttributeName, nulls are omitted and $count counts matches', async () => {
  const { json } = shared;
  const xml = `<fetch><entity name="account"><attribute name="name" alias="title"/><attribute name="revenue"/><attribute name="primarycontactid"/><order attribute="name"/><link-entity name="contact" from="contactid" to="primarycontactid" link-type="outer" alias="pc"><attribute name="fullname"/></link-entity></entity></fetch>`;
  const { status, body } = await json(`/_api/accounts?fetchXml=${encodeURIComponent(xml)}&$count=true`);
  assert.equal(status, 200);
  assert.equal(body['@odata.count'], 3);
  const contoso = body.value.find((row) => row.title === 'Contoso');
  assert.equal(contoso['title@OData.Community.Display.V1.AttributeName'], 'name');
  assert.equal(contoso['pc.fullname'], 'Ada Lovelace');
  assert.equal(contoso['pc.fullname@OData.Community.Display.V1.AttributeName'], 'fullname');
  assert.equal(contoso._primarycontactid_value, G(11));
  assert.equal(contoso[`_primarycontactid_value${FORMATTED}`], 'Ada Lovelace');
  assert.equal(contoso['@odata.etag'], 'W/"7"');
  const northwind = body.value.find((row) => row.title === 'Northwind');
  assert.equal(Object.hasOwn(northwind, 'revenue'), false, 'FetchXML Web API results omit null values');
  const mismatch = await json(`/_api/contacts?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(mismatch.status, 400);
});

test('table permission denials map to 90040120 (read) and the documented write codes', async (t) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = [{ id: 'tags', entity: 'tag', scope: 'global', roles: ['Reader'], operations: ['read'] }];
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  const { json } = await start(t, { state });
  const denied = await json('/_api/accounts?$select=name');
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body.error, readRefusal('account'));
  assert.equal(denied.headers.get('x-sim-error-code'), 'PermissionDenied');
  const create = await json('/_api/tags', { method: 'POST', body: { name: 'Bronze' } });
  assert.deepEqual(
    create.body.error,
    refusal(
      '90040103',
      'You don’t have permission to create records for tag table.',
      'EntityPermissionCreateIsMissing',
    ),
  );
  const update = await json(`/_api/tags(${G(21)})`, { method: 'PATCH', body: { name: 'Platinum' } });
  assert.deepEqual(
    update.body.error,
    refusal('90040102', 'You don’t have permission to update tag table.', 'TablePermissionWriteIsMissingDuringUpdate'),
  );
  const remove = await json(`/_api/tags(${G(21)})`, { method: 'DELETE' });
  assert.deepEqual(
    remove.body.error,
    refusal('90040104', 'You don’t have permission to delete tag table.', 'TablePermissionDeleteIsMissing'),
  );
});

test("FetchXML link-entity tables need read permission; lookup names don't depend on the related table", async (t) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = [{ id: 'accounts', entity: 'account', scope: 'global', roles: ['Reader'], operations: ['read'] }];
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  const { json } = await start(t, { state });
  const named = await json(`/_api/accounts?$select=name,_primarycontactid_value&$filter=accountid eq ${G(1)}`);
  assert.equal(named.status, 200);
  assert.equal(named.body.value[0][`_primarycontactid_value${FORMATTED}`], 'Ada Lovelace');
  const xml =
    '<fetch><entity name="account"><attribute name="name"/><link-entity name="contact" from="contactid" to="primarycontactid" alias="c"><attribute name="fullname"/></link-entity></entity></fetch>';
  const joined = await json(`/_api/accounts?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(joined.status, 403);
  assert.deepEqual(joined.body.error, readRefusal('contact'));
  const own = await json(
    `/_api/accounts?fetchXml=${encodeURIComponent('<fetch><entity name="account"><attribute name="name"/></entity></fetch>')}`,
  );
  assert.equal(own.status, 200);
});

// @test-kind observation+unproven: the navigation-route refusal of an unreadable related table is hosted session F1 AUTH-03c (summary-F1, runs/a and runs/b refs read-contact-roles-nav, replayed by portal-webrole-refs/hosted-f1-without-settings); the $expand refusals and the readable expansion stay local models
test('$expand and navigation reads need read permission on the related table', async (t) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = [{ id: 'accounts', entity: 'account', scope: 'global', roles: ['Reader'], operations: ['read'] }];
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  const { json } = await start(t, { state });
  const denied = readRefusal('contact');
  for (const route of [
    '/_api/accounts?$select=name&$expand=primarycontactid($select=fullname)',
    '/_api/accounts?$select=name&$expand=contact_customer_accounts($select=fullname)',
    `/_api/accounts(${G(1)})?$select=name&$expand=primarycontactid($select=fullname)`,
    // A navigation route to an unreadable table names that table first (hosted session F1 AUTH-03c,
    // portal-webrole-refs/hosted-f1-without-settings#read-contact-roles-nav); to a readable one it answers All Columns.
    `/_api/accounts(${G(1)})/primarycontactid?$select=fullname`,
    `/_api/accounts(${G(1)})/contact_customer_accounts?$select=fullname`,
  ]) {
    const response = await json(route);
    assert.equal(response.status, 403, route);
    assert.deepEqual(response.body.error, denied, route);
  }
  // Without $expand the lookup's own columns stay readable.
  assert.equal((await json(`/_api/accounts?$select=name,_primarycontactid_value`)).status, 200);
  const readable = fixture();
  readable.settings = { permissionMode: 'enforce' };
  readable.permissions = [
    ...state.permissions,
    { id: 'contacts', entity: 'contact', scope: 'global', roles: ['Reader'], operations: ['read'] },
  ];
  readable.simulator.identity = { id: G(11), roles: ['Reader'] };
  const expanded = await (
    await start(t, { state: readable })
  ).json(`/_api/accounts?$select=name&$expand=primarycontactid($select=fullname)&$filter=accountid eq ${G(1)}`);
  assert.equal(expanded.status, 200);
  assert.equal(expanded.body.value[0].primarycontactid.fullname, 'Ada Lovelace');
});

test('FetchXML many-to-many traversals need read permission on both tables, not on the intersect', async (t) => {
  const state = fixture();
  state.settings = { permissionMode: 'enforce' };
  state.permissions = [
    { id: 'accounts', entity: 'account', scope: 'global', roles: ['Reader'], operations: ['read'] },
    { id: 'tags', entity: 'tag', scope: 'global', roles: ['Reader'], operations: ['read'] },
  ];
  state.simulator.identity = { id: G(11), roles: ['Reader'] };
  const { json } = await start(t, { state });
  // The N:N pattern portal scripts use: an intersect='true' link that selects nothing
  // and leads to the relationship's other table (no table permission targets an intersect).
  const xml =
    '<fetch><entity name="account"><attribute name="name"/>' +
    '<link-entity name="account_tag" from="accountid" to="accountid" visible="false" intersect="true">' +
    '<link-entity name="tag" from="tagid" to="tagid" alias="t"><attribute name="name"/></link-entity>' +
    '</link-entity></entity></fetch>';
  const joined = await json(`/_api/accounts?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(joined.status, 200);
  assert.deepEqual(
    joined.body.value.map((row) => [row.name, row['t.name']]),
    [['Contoso', 'Gold']],
  );
  // The tables on both sides still need read permission.
  const accountsOnly = fixture();
  accountsOnly.settings = { permissionMode: 'enforce' };
  accountsOnly.permissions = [state.permissions[0]];
  accountsOnly.simulator.identity = { id: G(11), roles: ['Reader'] };
  const denied = await (
    await start(t, { state: accountsOnly })
  ).json(`/_api/accounts?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body.error, readRefusal('tag'));
});

test("lookup names use the related table's primary name column, not a publisher default", async () => {
  const { DataStore } = await import('../lib/data.mjs');
  const { createWebApiFormatter } = await import('../lib/webapi-format.mjs');
  const store = await new DataStore({
    state: {
      mappings: {
        abc_order: {
          entitySet: 'abc_orders',
          idColumn: 'abc_orderid',
          relationships: {
            abc_Customer: { entity: 'abc_customer', from: 'abc_customerid', to: 'abc_customerid', many: false },
          },
        },
        abc_customer: { entitySet: 'abc_customers', idColumn: 'abc_customerid' },
        account: { entitySet: 'accounts', idColumn: 'accountid' },
      },
      tables: {
        abc_order: [{ abc_orderid: 'o1', abc_customerid: 'c1', parentid: { id: 'a1', logical_name: 'account' } }],
        abc_customer: [{ abc_customerid: 'c1', abc_name: 'Custom name' }],
        account: [{ accountid: 'a1', name: 'Account name' }],
      },
      settings: { permissionMode: 'permissive' },
    },
  }).init();
  const formatted = createWebApiFormatter({ store }).formatEntity(
    store.state.tables.abc_order[0],
    store.resolveMapping('abc_order'),
  );
  assert.equal(formatted[`_abc_customerid_value${FORMATTED}`], 'Custom name', 'custom tables use <prefix>_name');
  assert.equal(formatted[`_parentid_value${FORMATTED}`], 'Account name', 'standard tables use name');
});

test('$filter follows three-valued logic: not and and/or over null are unknown, and a negated text function takes a null', async (t) => {
  const state = fixture();
  state.tables.account.push({
    accountid: G(4),
    name: 'Litware',
    statecode: 0,
    statuscode: 1,
    accountnumber: 'ACC-0004',
  });
  state.tables.validationconfiguration.push(
    { validationconfigurationid: G(42), formname: 'Off', processtype: 100000000, isenabled: false, statecode: 0 },
    { validationconfigurationid: G(43), formname: 'Unset', processtype: 100000000, statecode: 0 },
  );
  const { json } = await start(t, { state });
  const names = async (route, column = 'name') => (await json(route)).body.value.map((row) => row[column]).sort();
  // not null is null: the row without a value matches neither isenabled nor not isenabled.
  assert.deepEqual(await names('/_api/validationconfigurations?$select=formname&$filter=not isenabled', 'formname'), [
    'Off',
  ]);
  assert.deepEqual(await names('/_api/validationconfigurations?$select=formname&$filter=isenabled', 'formname'), [
    'Product-RW',
  ]);
  // A comparison with a null operand is unknown, and so is its negation.
  assert.deepEqual(await names('/_api/accounts?$select=name&$filter=not (employees gt 10)'), ['Fabrikam']);
  assert.deepEqual(await names('/_api/accounts?$select=name&$filter=employees gt 10 or not (employees gt 10)'), [
    'Contoso',
    'Fabrikam',
    'Northwind',
  ]);
  // Kleene logic: false and unknown is false, true or unknown is true.
  assert.deepEqual(await names("/_api/accounts?$select=name&$filter=(employees gt 10) or name eq 'Litware'"), [
    'Contoso',
    'Litware',
    'Northwind',
  ]);
  // Recorded 2026-12-22, two runs: a negated text function returns every other row, those without a value included.
  assert.deepEqual(await names("/_api/accounts?$select=name&$filter=not (contains(description,'x'))"), [
    'Contoso',
    'Fabrikam',
    'Litware',
    'Northwind',
  ]);
  // eq null and ne null are definite.
  assert.deepEqual(await names('/_api/accounts?$select=name&$filter=not (employees eq null)'), [
    'Contoso',
    'Fabrikam',
    'Northwind',
  ]);
});

// @test-kind observation: dec17-portal route-function-whoami (demo runs a and b of two sessions): a function answers 404 9004010C naming its segment, an unknown set 400 9004010A
test('without an observed value a function is a segment the portal does not serve', async (t) => {
  const { json } = await start(t, { settings: { ...SETTINGS, 'Webapi/error/innererror': 'false' } });
  const operation = await json('/_api/WhoAmI');
  assert.equal(operation.status, 404);
  assert.deepEqual(operation.body.error, { code: '9004010C', message: 'Resource not found for the segment WhoAmI.' });
  for (const route of ['/_api/ppsimparitymissings?$top=1', '/_api/account']) {
    const unknown = await json(route);
    assert.deepEqual([unknown.status, unknown.body.error.code], [400, '9004010A'], route);
  }
});

test("paging links bind to the store's data revision, not a digest of the state", async (t) => {
  const { prepareODataPage } = await import('../lib/odata-paging.mjs');
  const url = new URL('http://127.0.0.1/_api/accounts?$select=name&$top=10');
  assert.throws(() => prepareODataPage({ url, identity: {}, secret: 's' }), /data revision/);
  const first = prepareODataPage({ url, prefer: 'odata.maxpagesize=1', identity: {}, revision: '4.1', secret: 's' });
  const next = new URL(first.nextLink(1));
  assert.equal(
    prepareODataPage({ url: next, prefer: 'odata.maxpagesize=1', identity: {}, revision: '4.1', secret: 's' }).offset,
    1,
  );
  assert.throws(
    () => prepareODataPage({ url: next, prefer: 'odata.maxpagesize=1', identity: {}, revision: '5.1', secret: 's' }),
    /restart the query/,
  );
  // Over HTTP: a committed change invalidates an outstanding link.
  const { json, app } = await start(t);
  const revision = app.store.dataRevision();
  const page = await json('/_api/accounts?$select=name&$top=10', { headers: { Prefer: 'odata.maxpagesize=1' } });
  const link = new URL(page.body['@odata.nextLink']);
  assert.equal((await json(link.pathname + link.search, { headers: { Prefer: 'odata.maxpagesize=1' } })).status, 200);
  await json(`/_api/accounts(${G(2)})`, { method: 'PATCH', body: { name: 'Fabrikam 2' } });
  assert.notEqual(app.store.dataRevision(), revision);
  assert.equal((await json(link.pathname + link.search, { headers: { Prefer: 'odata.maxpagesize=1' } })).status, 400);
});

test('wildcard field lists fail by default; an observed exemption keeps every column', async (t) => {
  const settings = { ...SETTINGS, 'Webapi/tag/fields': '*' };
  const enforced = await start(t, { settings });
  const denied = await enforced.json('/_api/tags?$select=name');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('x-sim-error-code'), 'WebApiWildcardDeprecated');
  const exempt = await start(t, { settings, observed: { webApiWildcard: 'exempt', evidence: 'synthetic exemption' } });
  assert.equal((await exempt.json('/_api/tags?$select=name')).status, 200);
});

test('an entity set name wins over a table whose logical name equals it', async (t) => {
  const state = fixture();
  // A table literally named "tags" must not shadow the tags set of the tag table.
  state.mappings.tags = { entitySet: 'tagses', idColumn: 'tagsid' };
  state.tables.tags = [];
  const { json } = await start(t, { state });
  const response = await json('/_api/tags?$select=name');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.value.map((row) => row.name).sort(), ['Gold', 'Silver']);
});
