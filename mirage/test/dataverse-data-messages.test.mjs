// Recycle bin (delete hook, Restore, EmptyRecycleBin), the classic import job (ParseImport, TransformImport, ImportRecordsImport)
// and the annotation and attachment block messages, over HTTP through the full extension list.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { test, describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { parseCsv } from '../lib/dataverse-data-messages.mjs';
import { workflowExtension, workflowHandlers } from '../lib/dataverse-workflows.mjs';
// @test-kind contract: the file exercises the designed Dataverse data-message behaviour over HTTP; security cases are tagged per test.

const APP_ID = '55555555-5555-5555-5555-555555555555';
const SECRET_VAR = 'PAQVILO_DATA_MESSAGES_TEST_SECRET';
const WIDGET = 'aaaaaaaa-0000-0000-0000-0000000000b1';
const GONE = 'aaaaaaaa-0000-0000-0000-0000000000b2';
const IMPORT = 'bbbbbbbb-0000-0000-0000-0000000000c1';
const IMPORT_FILE = 'bbbbbbbb-0000-0000-0000-0000000000c2';
const ORG = 'dddddddd-0000-0000-0000-000000000001';
const CRM = 'Microsoft.Dynamics.CRM.';
const API = '/api/data/v9.2';

function fixtureState() {
  const state = emptyState();
  state.mappings.contoso_widget = {
    logicalName: 'contoso_widget',
    entitySet: 'contoso_widgets',
    idColumn: 'contoso_widgetid',
    nameColumn: 'name',
    userConfigured: true,
    fields: { name: { dataverseType: 'nvarchar' }, status: { dataverseType: 'int' } },
    relationships: {},
  };
  state.tables.contoso_widget = [{ contoso_widgetid: WIDGET, name: 'alpha', status: 1 }];
  return state;
}

// The applications read their secret from this variable; it is set for the file and removed after it.
process.env[SECRET_VAR] = 'data-messages-secret';
after(() => {
  delete process.env[SECRET_VAR];
});

async function startServer({ extendState = () => {}, extraExtensions = [], roles = ['System Administrator'] } = {}) {
  const initial = fixtureState();
  extendState(initial);
  const store = await new DataStore({ state: initial }).init();
  const settings = dataverseSettings({
    enabled: true,
    applications: [
      { appId: APP_ID, displayName: 'Data messages test app', secretEnvironmentVariable: SECRET_VAR, roles },
    ],
  });
  const server = await startDataverseApi({
    store,
    settings,
    extensions: [...EXTENSIONS, ...extraExtensions],
    log: () => {},
  });
  const token = await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
      scope: `${server.origin}/.default`,
    }),
  });
  const authorization = `Bearer ${(await token.json()).access_token}`;
  return {
    server,
    store,
    origin: server.origin,
    get: (path) => fetch(`${server.origin}${API}${path}`, { headers: { authorization } }),
    send: (method, path, body) =>
      fetch(`${server.origin}${API}${path}`, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    close: () => server.close(),
  };
}

// The default organization for the cases that replace only their own tables (importfile, annotation, the retained
// store) and leave contoso_widget at its single fixture row: each server is a whole Dataverse API, so they share one.
// A case that adds rows or mappings, or needs other settings, starts its own. node:test runs these cases one at a time.
let shared = null;
const sharedServer = () => (shared ??= startServer());
after(async () => (await shared)?.close());

const target = (logical, key, id) => ({ '@odata.type': `${CRM}${logical}`, [key]: id });
const b64 = (text) => Buffer.from(text).toString('base64');
const mapXml = `<Map Name="Invented map" Source="CSV"><Description>Offline map</Description><EntitiesPerFile>1</EntitiesPerFile><EntityMaps><EntityMap SourceEntityName="Widgets" TargetEntityName="contoso_widget" ProcessCode="Process"><AttributeMaps><AttributeMap><SourceAttributeName>Title</SourceAttributeName><TargetAttributeName>name</TargetAttributeName><ProcessCode>Process</ProcessCode></AttributeMap><AttributeMap><SourceAttributeName>Stage</SourceAttributeName><TargetAttributeName>status</TargetAttributeName><ProcessCode>Process</ProcessCode><PicklistMaps><PicklistMap><SourceValue>Ready</SourceValue><TargetValue>7</TargetValue><ProcessCode>Process</ProcessCode></PicklistMap></PicklistMaps></AttributeMap></AttributeMaps></EntityMap></EntityMaps></Map>`;

test('import maps round-trip their column/picklist metadata and drive persisted CSV writes', async (t) => {
  const h = await startServer();
  ownedFixture(t).add(() => h.close());
  const imported = await h.send('POST', '/ImportMappingsImportMap', { MappingsXml: mapXml, ReplaceIds: true });
  assert.equal(imported.status, 200, JSON.stringify(await imported.clone().json()));
  const map = await imported.json();
  assert.equal(h.store.state.tables.columnmapping.filter((row) => row.importmapid === map.importmapid).length, 2);
  const exported = await h.send('POST', `/importmaps(${map.importmapid})/${CRM}ExportMappingsImportMap`, {
    ExportIds: true,
  });
  const xml = (await exported.json()).MappingsXml;
  assert.match(xml, /SourceAttributeName>Title/);
  assert.match(xml, /TargetValue>7/);
  assert.match(xml, new RegExp(map.importmapid));
  const copy = await h.send('POST', '/ImportMappingsImportMap', { MappingsXml: xml, ReplaceIds: true });
  assert.equal(copy.status, 200);
  assert.notEqual((await copy.json()).importmapid, map.importmapid);
  const conflicting = await h.send('POST', '/ImportMappingsImportMap', { MappingsXml: xml, ReplaceIds: false });
  assert.equal(conflicting.status, 400);
  assert.equal(h.store.state.tables.importmap.length, 2, 'a key conflict rolls the import back');
  h.store.state.tables.import = [{ importid: IMPORT, name: 'Mapped CSV' }];
  h.store.state.tables.importfile = [
    {
      importfileid: IMPORT_FILE,
      importid: IMPORT,
      importmapid: map.importmapid,
      sourceentityname: 'Widgets',
      targetentityname: 'contoso_widget',
      content: 'Title;Stage\nMapped;Ready\nRejected;Unknown\n',
      fielddelimitercode: 4,
      processingstatus: 1,
      isfirstrowheader: true,
    },
  ];
  await h.send('POST', `/imports(${IMPORT})/${CRM}ParseImport`, {});
  await waitForStatus(h.store, 3);
  await h.send('POST', '/TransformImport', { ImportId: IMPORT });
  await waitForStatus(h.store, 8);
  await h.send('POST', `/imports(${IMPORT})/${CRM}ImportRecordsImport`, {});
  await waitForStatus(h.store, 11);
  const row = h.store.state.tables.contoso_widget.find((row) => row.name === 'Mapped');
  assert.equal(row.status, 7);
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.name === 'Rejected'),
    false,
  );
  assert.equal(h.store.state.tables.importfile[0].successcount, 1);
  assert.equal(h.store.state.tables.importfile[0].failurecount, 1);
  assert.match(h.store.state.tables.importlog.at(-1).errordescription, /No picklist mapping/);
});

test('imported rows use typed record writes, caller stamps and atomic real-time workflow failures', async (t) => {
  const id = 'cccccccc-1111-0000-0000-000000000001';
  const workflow = workflowExtension({
    facts: [
      {
        id,
        name: 'Validate imported widget',
        uniquename: 'ValidateImportedWidget',
        category: 0,
        type: 1,
        mode: 1,
        scope: 4,
        state: 1,
        ondemand: true,
        primaryentity: 'contoso_widget',
        triggeroncreate: true,
        istransacted: true,
        xaml: '<Activity />',
      },
    ],
    handlers: workflowHandlers([
      {
        id: 'invented-validation',
        workflows: {
          ValidateImportedWidget: async ({ target }) => {
            if (target.row.name === 'Rejected by workflow')
              throw new Error('Imported widget failed real-time validation');
          },
        },
      },
    ]),
  });
  const h = await startServer({ extraExtensions: [workflow] });
  ownedFixture(t).add(() => h.close());
  h.store.state.tables.import = [{ importid: IMPORT, name: 'Workflow import' }];
  h.store.state.tables.importfile = [
    {
      importfileid: IMPORT_FILE,
      importid: { id: IMPORT, logical_name: 'import' },
      targetentityname: 'contoso_widget',
      processingstatus: 8,
      content: 'name,status\nAccepted,7\nRejected by workflow,8\n',
      isfirstrowheader: true,
    },
  ];
  const submitted = await h.send('POST', `/imports(${IMPORT})/${CRM}ImportRecordsImport`, {});
  assert.equal(submitted.status, 200, JSON.stringify(await submitted.clone().json()));
  await waitForStatus(h.store, 11);
  const row = h.store.state.tables.contoso_widget.find((row) => row.name === 'Accepted');
  assert.equal(row.status, 7, 'CSV integers are transformed before strict record validation');
  const user = (await (await h.get('/WhoAmI')).json()).UserId;
  assert.equal(row.createdby?.id ?? row.createdby, user);
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.name === 'Rejected by workflow'),
    false,
  );
  assert.equal(h.store.state.tables.importfile[0].successcount, 1);
  assert.equal(h.store.state.tables.importfile[0].failurecount, 1);
  assert.match(h.store.state.tables.importlog[0].errordescription, /real-time validation/);
});

// @test-kind security: an import cannot write a secured column the caller lacks create permission on
test('CSV imports enforce secured-column create permissions for a customizer', async (t) => {
  const h = await startServer({
    roles: ['System Customizer'],
    extendState: (state) => {
      state.mappings.contoso_widget.fields.secret = { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } };
    },
  });
  ownedFixture(t).add(() => h.close());
  h.store.state.tables.import = [{ importid: IMPORT, name: 'Secured import' }];
  h.store.state.tables.importfile = [
    {
      importfileid: IMPORT_FILE,
      importid: IMPORT,
      targetentityname: 'contoso_widget',
      processingstatus: 8,
      content: 'name,secret\nRefused,private\n',
      isfirstrowheader: true,
    },
  ];
  assert.equal((await h.send('POST', `/imports(${IMPORT})/${CRM}ImportRecordsImport`, {})).status, 200);
  await waitForStatus(h.store, 11);
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.name === 'Refused'),
    false,
  );
  assert.equal(h.store.state.tables.importfile[0].failurecount, 1);
  assert.match(
    h.store.state.tables.importlog[0].errordescription,
    /does not have create permissions to a secret secured field on entity contoso_widget/,
  );
});

test('mapped lookup imports enforce AppendTo access instead of assigning inaccessible records directly', async (t) => {
  const h = await startServer({
    roles: ['System Customizer'],
    extendState: (state) => {
      state.mappings.contoso_widget.fields.accountref = { dataverseType: 'lookup', targets: ['account'] };
      state.mappings.contoso_widget.relationships.accountref = {
        entity: 'account',
        from: 'accountref',
        to: 'accountid',
        many: false,
      };
    },
  });
  ownedFixture(t).add(() => h.close());
  h.store.state.tables.account = [{ accountid: GONE, name: "Other owner's account", ownerid: IMPORT }];
  h.store.state.tables.importmap = [{ importmapid: IMPORT, name: 'Lookup map' }];
  h.store.state.tables.columnmapping = [
    {
      columnmappingid: IMPORT_FILE,
      importmapid: IMPORT,
      sourceattributename: 'Account',
      targetattributename: 'accountref',
      targetentityname: 'contoso_widget',
      processcode: 1,
    },
  ];
  h.store.state.tables.lookupmapping = [
    {
      lookupmappingid: WIDGET,
      columnmappingid: IMPORT_FILE,
      lookupsourcecode: 1,
      lookupentityname: 'account',
      lookupattributename: 'name',
      processcode: 1,
    },
  ];
  h.store.state.tables.import = [{ importid: IMPORT, name: 'Lookup import' }];
  h.store.state.tables.importfile = [
    {
      importfileid: IMPORT_FILE,
      importid: IMPORT,
      importmapid: IMPORT,
      targetentityname: 'contoso_widget',
      processingstatus: 8,
      content: "Account\nOther owner's account\n",
      isfirstrowheader: true,
    },
  ];
  assert.equal((await h.send('POST', `/imports(${IMPORT})/${CRM}ImportRecordsImport`, {})).status, 200);
  await waitForStatus(h.store, 11);
  assert.equal(h.store.state.tables.contoso_widget.length, 1, 'the refused lookup creates no partial record');
  assert.equal(h.store.state.tables.importfile[0].failurecount, 1);
  assert.match(
    h.store.state.tables.importlog[0].errordescription,
    /does not have AppendToAccess right\(s\) for record with id aaaaaaaa-0000-0000-0000-0000000000b2 of entity Account\./,
  );
});

test('parsed-file functions return headings, distinct pages and row collections, then refuse disposed parse data', async () => {
  const h = await sharedServer();
  h.store.state.tables.importfile = [
    {
      importfileid: IMPORT_FILE,
      processingstatus: 3,
      isfirstrowheader: true,
      content: 'Name\tStage\nFirst\tReady\nSecond\tReady\nThird\tDone\n',
      fielddelimitercode: 3,
    },
  ];
  const base = `/importfiles(${IMPORT_FILE})/${CRM}`;
  assert.deepEqual((await (await h.get(base + 'GetHeaderColumnsImportFile()')).json()).Columns, ['Name', 'Stage']);
  assert.deepEqual(
    (await (await h.get(base + 'GetDistinctValuesImportFile(columnNumber=2,pageNumber=2,recordsPerPage=1)')).json())
      .Values,
    ['Done'],
  );
  const paging = encodeURIComponent(JSON.stringify({ PageNumber: 2, Count: 1 }));
  const parsed = await h.get(`/RetrieveParsedDataImportFile(ImportFileId=${IMPORT_FILE},PagingInfo=@p)?@p=${paging}`);
  assert.equal(parsed.status, 200, JSON.stringify(await parsed.clone().json()));
  assert.deepEqual((await parsed.json()).Values, [{ Items: ['Second', 'Ready'] }]);
  h.store.state.tables.importfile[0].processingstatus = 11;
  assert.equal((await h.get(base + 'GetHeaderColumnsImportFile()')).status, 400);
  assert.deepEqual(parseCsv("'a;b';c\n", { delimiter: ';', quote: "'" }), [['a;b', 'c']]);
});

test('AutoMapEntity replaces stale mappings with matching names and types, and refuses an unknown map', async (t) => {
  const h = await startServer();
  ownedFixture(t).add(() => h.close());
  h.store.state.mappings.contoso_other = {
    logicalName: 'contoso_other',
    entitySet: 'contoso_others',
    idColumn: 'contoso_otherid',
    fields: { name: { dataverseType: 'nvarchar' }, status: { dataverseType: 'nvarchar' } },
  };
  h.store.state.tables.entitymap = [
    { entitymapid: IMPORT, sourceentityname: 'contoso_widget', targetentityname: 'contoso_other' },
  ];
  h.store.state.tables.attributemap = [
    { attributemapid: IMPORT_FILE, entitymapid: IMPORT, sourceattributename: 'stale' },
  ];
  assert.equal((await h.send('POST', '/AutoMapEntity', { EntityMapId: GONE })).status, 404);
  const mapped = await h.send('POST', '/AutoMapEntity', { EntityMapId: IMPORT });
  assert.equal(mapped.status, 204, JSON.stringify(await mapped.clone().text()));
  assert.deepEqual(
    h.store.state.tables.attributemap.map((row) => [row.sourceattributename, row.targetattributename]),
    [['name', 'name']],
  );
  const basic = await startServer({ roles: ['Basic User'] });
  ownedFixture(t).add(() => basic.close());
  assert.equal((await basic.send('POST', '/AutoMapEntity', { EntityMapId: IMPORT })).status, 403);
  const customizer = await startServer({ roles: ['System Customizer'] });
  ownedFixture(t).add(() => customizer.close());
  customizer.store.state.tables.entitymap = [
    { entitymapid: IMPORT, sourceentityname: 'contoso_widget', targetentityname: 'contoso_widget' },
  ];
  assert.equal((await customizer.send('POST', '/AutoMapEntity', { EntityMapId: IMPORT })).status, 204);
});

test('signed note download works without an API bearer but minting and nonempty FileAttributeName are checked', async () => {
  const h = await sharedServer();
  h.store.state.tables.annotation = [
    {
      annotationid: IMPORT_FILE,
      filename: 'note.txt',
      mimetype: 'text/plain',
      documentbody: b64('anonymous download'),
    },
  ];
  const args = encodeURIComponent(JSON.stringify({ '@odata.id': `annotations(${IMPORT_FILE})` }));
  const mint = await h.get(`/GetFileSasUrl(Target=@t,FileAttributeName='')?@t=${args}`);
  assert.equal(mint.status, 200, JSON.stringify(await mint.clone().json()));
  const result = (await mint.json()).Result;
  const download = await fetch(result.SasUrl);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'anonymous download');
  assert.equal((await h.get(`/GetFileSasUrl(Target=@t,FileAttributeName='documentbody')?@t=${args}`)).status, 400);
  const unauthenticated = await fetch(`${h.origin}${API}/GetFileSasUrl(Target=@t,FileAttributeName='')?@t=${args}`, {});
  assert.equal(unauthenticated.status, 401);
});

test('a signed upload PUT reads its bounded anonymous request stream and commits to the target column', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_widget.fields.attachment = { dataverseType: 'file', MaxSizeInKB: 1 };
    },
  });
  ownedFixture(t).add(() => h.close());
  const args = encodeURIComponent(JSON.stringify({ '@odata.id': `contoso_widgets(${WIDGET})` }));
  const minted = await h.get(
    `/GetFileSasUrlForUpload(Target=@t,FileAttributeName='attachment',FileName='stream.txt')?@t=${args}`,
  );
  assert.equal(minted.status, 200, JSON.stringify(await minted.clone().json()));
  const { SasUrl, FileContinuationToken } = (await minted.json()).Result;
  const oversized = await fetch(SasUrl, { method: 'PUT', body: Buffer.alloc(1025) });
  assert.equal(oversized.status, 400);
  const uploaded = await fetch(SasUrl, {
    method: 'PUT',
    body: Buffer.from('stream body'),
  });
  assert.equal(uploaded.status, 201);
  const commit = await h.send('POST', '/CommitFileBlocksUpload', {
    FileName: 'stream.txt',
    MimeType: 'text/plain',
    FileContinuationToken,
    BlockList: [b64('sas')],
  });
  assert.equal(commit.status, 200, JSON.stringify(await commit.clone().json()));
  const stored = await h.get(`/contoso_widgets(${WIDGET})/attachment/$value`);
  assert.equal(stored.status, 200);
  assert.equal(await stored.text(), 'stream body');
});

test('AutoMapEntity maps the columns a Solution source defines', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_other = {
        logicalName: 'contoso_other',
        entitySet: 'contoso_others',
        idColumn: 'contoso_otherid',
        fieldMetadata: { name: { dataverseType: 'nvarchar' }, status: { dataverseType: 'int' } },
      };
      state.tables.entitymap = [
        { entitymapid: IMPORT, sourceentityname: 'contoso_widget', targetentityname: 'contoso_other' },
      ];
    },
  });
  ownedFixture(t).add(() => h.close());
  assert.equal((await h.send('POST', '/AutoMapEntity', { EntityMapId: IMPORT })).status, 204);
  assert.deepEqual(
    h.store.state.tables.attributemap
      .map((row) => row.targetattributename)
      .filter((name) => /^(?:name|status)$/.test(name)),
    ['name', 'status'],
  );
});

test('a cascade creates one bin snapshot, restores through the root Target, and preserves rows on a key conflict', async (t) => {
  const child = 'eeeeeeee-0000-0000-0000-000000000001';
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_widget.relationships.children = {
        entity: 'contoso_part',
        from: 'contoso_widgetid',
        to: 'widgetid',
        many: true,
        cascade: { delete: 'Cascade' },
      };
      state.mappings.contoso_part = {
        logicalName: 'contoso_part',
        entitySet: 'contoso_parts',
        idColumn: 'contoso_partid',
        nameColumn: 'name',
        fields: {
          name: { dataverseType: 'nvarchar' },
          widgetid: { dataverseType: 'lookup', targets: ['contoso_widget'] },
        },
      };
      state.tables.contoso_part = [{ contoso_partid: child, name: 'Part', widgetid: WIDGET }];
    },
  });
  ownedFixture(t).add(() => h.close());
  h.store.state.tables.recyclebinconfig = [{ name: 'contoso_widget', statecode: 0, isreadyforrecyclebin: true }];
  assert.equal((await h.send('DELETE', `/contoso_widgets(${WIDGET})`)).status, 204);
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
  assert.equal(h.store.state.tables.deleteditemreference[0].totalrecords, 2);
  assert.equal(h.store.state.tables.contoso_part.length, 0);
  const query = '<fetch datasource="bin"><entity name="contoso_widget"><attribute name="name"/></entity></fetch>';
  const bin = await h.get(`/contoso_widgets?fetchXml=${encodeURIComponent(query)}`);
  assert.equal(bin.status, 200, JSON.stringify(await bin.clone().json()));
  assert.equal((await bin.json()).value[0].name, 'alpha');
  assert.throws(() => h.store.fetchXml(query, { admin: true }), {
    code: 'UnsupportedQuery',
    message: /Unsupported FetchXML datasource bin/,
  });
  h.store.state.tables.contoso_widget.push({ contoso_widgetid: WIDGET, name: 'Conflict' });
  const conflict = await h.send('POST', '/Restore', { Target: target('contoso_widget', 'contoso_widgetid', WIDGET) });
  assert.equal((await conflict.json()).error.code, '0x80049939');
  assert.equal(h.store.state.tables.contoso_part.length, 0);
  h.store.state.tables.contoso_widget = [];
  const restored = await h.send('POST', '/Restore', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.contoso_widget', contoso_widgetid: WIDGET, name: 'Restored' },
  });
  assert.equal(restored.status, 200, JSON.stringify(await restored.clone().json()));
  assert.equal(h.store.state.tables.contoso_widget[0].name, 'Restored');
  assert.equal(h.store.state.tables.contoso_part[0].contoso_partid, child);
  assert.equal(h.store.state.tables.deleteditemreference.length, 0);
});

test('retained export reads the separate datasource and internal retention events require an explicit pack', async (t) => {
  const h = await sharedServer();
  h.store.state.dataverse.retained = { contoso_widget: [{ contoso_widgetid: GONE, name: 'Archived' }] };
  const response = await h.send('POST', '/ExportRetainedData', {
    FetchXml: '<fetch datasource="retained"><entity name="contoso_widget"><attribute name="name"/></entity></fetch>',
    LayoutXml: '',
  });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const id = (await response.json()).ExportedExcelId;
  const download = await h.get(`/retaineddataexcels(${id})/excelcontent/$value`);
  assert.equal(download.status, 200);
  const workbook = await download.text();
  assert.match(workbook, /Archived/);
  assert.doesNotMatch(workbook, /alpha/);
  // Each body names the parameters the message declares Nullable="false": the service refuses a body without them
  // (operations-actions/1797468488595 BulkRetain.empty, Retain.empty, PurgeRetainedContent.empty, RollbackRetain.empty:
  // 0x80048d19, the missing parameters listed).
  const retainTarget = target('contoso_widget', 'contoso_widgetid', WIDGET);
  const internal = {
    BulkRetain: { FetchXml: '<fetch><entity name="contoso_widget"/></fetch>' },
    Retain: { Target: retainTarget },
    PurgeRetainedContent: { MaxVersionToPurge: 1 },
    RollbackRetain: { Target: retainTarget },
  };
  for (const [name, body] of Object.entries(internal)) {
    const unsupported = await h.send('POST', `/${name}`, body);
    assert.equal(unsupported.status, 501, name);
    assert.equal((await unsupported.json()).error.code, '0x80040216');
  }
  // ValidateRetentionConfig is no internal event: operations-actions/1797468488595 ValidateRetentionConfig.success answers
  // 200 with a successful validation for FetchXml over a table, and .absent refuses a call that names no table with 0x80040800.
  const validated = await h.send('POST', '/ValidateRetentionConfig', {
    FetchXml: '<fetch><entity name="contoso_widget"/></fetch>',
  });
  assert.equal(validated.status, 200, JSON.stringify(await validated.clone().json()));
  const validation = await validated.json();
  assert.deepEqual([validation.IsValidationSuccessful, validation.ErrorMessage], [true, null]);
  const packed = await startServer({
    extraExtensions: [
      {
        name: 'test-retention-pack',
        install: (api) => {
          api.addonHandlers = new Map([['Retain', { handler: () => ({ EntityCountCollection: { Count: 1 } }) }]]);
        },
      },
    ],
  });
  ownedFixture(t).add(() => packed.close());
  assert.equal(
    (await packed.send('POST', '/Retain', { Target: target('contoso_widget', 'contoso_widgetid', WIDGET) })).status,
    200,
  );
});

test('Restore distinguishes alternate-key, removed-choice and missing-lookup conflicts without consuming its snapshot', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_widget.alternateKeys = [{ name: 'widget_name', attributes: ['name'] }];
      state.mappings.contoso_widget.fields.status = {
        dataverseType: 'picklist',
        options: [{ value: 1, label: 'Ready' }],
      };
      state.mappings.contoso_widget.fields.parentid = { dataverseType: 'lookup', targets: ['contoso_parent'] };
      state.mappings.contoso_parent = {
        logicalName: 'contoso_parent',
        entitySet: 'contoso_parents',
        idColumn: 'contoso_parentid',
        fields: { name: { dataverseType: 'nvarchar' } },
      };
      state.tables.contoso_parent = [{ contoso_parentid: IMPORT, name: 'Parent' }];
      state.tables.contoso_widget[0].parentid = IMPORT;
      state.tables.recyclebinconfig = [{ name: 'contoso_widget', statecode: 0, isreadyforrecyclebin: true }];
    },
  });
  ownedFixture(t).add(() => h.close());
  await h.send('DELETE', `/contoso_widgets(${WIDGET})`);
  const restore = async () =>
    (await (await h.send('POST', '/Restore', { Target: target('contoso_widget', 'contoso_widgetid', WIDGET) })).json())
      .error?.code;
  h.store.state.tables.contoso_widget.push({ contoso_widgetid: GONE, name: 'alpha' });
  assert.equal(await restore(), '0x80049929');
  h.store.state.tables.contoso_widget = [];
  h.store.state.mappings.contoso_widget.fields.status.options = [{ value: 2, label: 'Other' }];
  assert.equal(await restore(), '0x80049949');
  h.store.state.mappings.contoso_widget.fields.status.options = [{ value: 1, label: 'Ready' }];
  h.store.state.tables.contoso_parent = [];
  assert.equal(await restore(), '0x80049959');
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
  assert.equal(h.store.state.tables.contoso_widget.length, 0);
  h.store.state.tables.contoso_parent = [{ contoso_parentid: IMPORT, name: 'Parent' }];
  assert.equal(await restore(), undefined);
  assert.equal(h.store.state.tables.contoso_widget[0].parentid, IMPORT);
  assert.equal(h.store.state.tables.deleteditemreference.length, 0);
});

// A recycle bin snapshot written the way a delete writes it: the store's delete collector takes the cascade entries, root last.
const OTHER_OWNER = 'ffffffff-0000-0000-0000-000000000002';
const BOUND = 'aaaaaaaa-0000-0000-0000-0000000000b4';
const PARENT = 'cccccccc-0000-0000-0000-0000000000d1';
function seedSnapshot(h, row) {
  h.store.state.tables.recyclebinconfig = [{ name: 'contoso_widget', statecode: 0, isreadyforrecyclebin: true }];
  h.store.recycleDeleted([{ logicalName: 'contoso_widget', row }], {});
}
const restoreGone = (h, extra = {}) =>
  h.send('POST', '/Restore', { Target: { ...target('contoso_widget', 'contoso_widgetid', GONE), ...extra } });

// @test-kind security: a Basic User cannot restore a record it could not read, and the bin entry stays restorable.
test('Restore refuses a Basic User a snapshot row it cannot read and keeps the bin entry', async (t) => {
  const h = await startServer({
    roles: ['Basic User'],
    extendState: (state) => {
      state.mappings.contoso_widget.ownership = 'UserOwned';
    },
  });
  ownedFixture(t).add(() => h.close());
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived', ownerid: OTHER_OWNER });
  const denied = await restoreGone(h);
  assert.equal(denied.status, 403, JSON.stringify(await denied.clone().json()));
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.contoso_widgetid === GONE),
    false,
  );
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
});

// @test-kind security: the owner of a snapshot row restores it, so the refusal above is the row check and not a blanket one.
test('Restore lets a Basic User restore a snapshot row it owns', async (t) => {
  const h = await startServer({
    roles: ['Basic User'],
    extendState: (state) => {
      state.mappings.contoso_widget.ownership = 'UserOwned';
    },
  });
  ownedFixture(t).add(() => h.close());
  const user = (await (await h.get('/WhoAmI')).json()).UserId;
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Own archived', ownerid: user });
  const restored = await restoreGone(h);
  assert.equal(restored.status, 200, JSON.stringify(await restored.clone().json()));
  const row = h.store.state.tables.contoso_widget.find((item) => item.contoso_widgetid === GONE);
  assert.equal(row.name, 'Own archived');
  assert.equal(h.store.state.tables.deleteditemreference.length, 0);
});

// @test-kind security: Target overrides pass the create reader: unknown columns, mistyped values and undeclared binds are
// refused with the entry kept; valid overrides are stored, and a valid bind is stored as the resolved lookup.
test('Restore validates Target overrides through the create reader and keeps the bin entry on refusal', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_widget.fields.parentid = { dataverseType: 'lookup', targets: ['contoso_parent'] };
      state.mappings.contoso_parent = {
        logicalName: 'contoso_parent',
        entitySet: 'contoso_parents',
        idColumn: 'contoso_parentid',
        fields: { name: { dataverseType: 'nvarchar' } },
      };
      state.tables.contoso_parent = [{ contoso_parentid: PARENT, name: 'Parent' }];
    },
  });
  ownedFixture(t).add(() => h.close());
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived', status: 1 });
  for (const extra of [
    { bogus_column: 'x' },
    { status: 'not-a-number' },
    { 'nothing@odata.bind': `/contoso_parents(${PARENT})` },
  ]) {
    const refused = await restoreGone(h, extra);
    assert.equal(refused.status, 400, JSON.stringify(extra));
    assert.equal(h.store.state.tables.deleteditemreference.length, 1);
    assert.equal(
      h.store.state.tables.contoso_widget.some((row) => row.contoso_widgetid === GONE),
      false,
    );
  }
  const named = await restoreGone(h, { name: 'Restored' });
  assert.equal(named.status, 200, JSON.stringify(await named.clone().json()));
  assert.equal(h.store.state.tables.contoso_widget.find((row) => row.contoso_widgetid === GONE).name, 'Restored');

  seedSnapshot(h, { contoso_widgetid: BOUND, name: 'Bound' });
  const bound = await h.send('POST', '/Restore', {
    Target: {
      ...target('contoso_widget', 'contoso_widgetid', BOUND),
      'parentid@odata.bind': `/contoso_parents(${PARENT})`,
    },
  });
  assert.equal(bound.status, 200, JSON.stringify(await bound.clone().json()));
  const row = h.store.state.tables.contoso_widget.find((item) => item.contoso_widgetid === BOUND);
  assert.equal(row['parentid@odata.bind'], undefined);
  assert.equal(String(row.parentid?.id ?? row.parentid).toLowerCase(), PARENT);
});

// The Target of a Restore is written as a create: a secured column needs the create permission on that column, and a bind
// needs append on the table and appendto on the bound row, as a create checks them.
const accountBindFixture = (state) => {
  state.mappings.contoso_widget.fields.secret = { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } };
  state.mappings.contoso_widget.fields.accountref = { dataverseType: 'lookup', targets: ['account'] };
  state.mappings.contoso_widget.relationships.accountref = {
    entity: 'account',
    from: 'accountref',
    to: 'accountid',
    many: false,
  };
  state.tables.account = [{ accountid: PARENT, name: "Other owner's account", ownerid: IMPORT }];
};

// @test-kind security: a Target override of a secured column needs that column's create permission; a refusal keeps the bin.
test('Restore refuses a System Customizer a Target override of a secured column and keeps the bin entry', async (t) => {
  const h = await startServer({
    roles: ['System Customizer'],
    extendState: (state) => {
      state.mappings.contoso_widget.fields.secret = { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } };
    },
  });
  ownedFixture(t).add(() => h.close());
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived' });
  const denied = await restoreGone(h, { secret: 'injected' });
  assert.equal(denied.status, 403, JSON.stringify(await denied.clone().json()));
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.contoso_widgetid === GONE),
    false,
  );
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
});

// @test-kind security: a Target bind to a record the caller cannot append to is refused as a create refuses it.
test('Restore refuses a System Customizer a Target bind to a record it cannot append to', async (t) => {
  const h = await startServer({ roles: ['System Customizer'], extendState: accountBindFixture });
  ownedFixture(t).add(() => h.close());
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived' });
  const denied = await restoreGone(h, { 'accountref@odata.bind': `/accounts(${PARENT})` });
  assert.equal(denied.status, 403, JSON.stringify(await denied.clone().json()));
  assert.match((await denied.json()).error.message, /AppendToAccess/);
  assert.equal(
    h.store.state.tables.contoso_widget.some((row) => row.contoso_widgetid === GONE),
    false,
  );
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
});

// @test-kind security: a System Administrator passes both the secured-column and the bind checks.
test('Restore lets a System Administrator set a secured column and bind a record it does not own', async (t) => {
  const h = await startServer({ extendState: accountBindFixture });
  ownedFixture(t).add(() => h.close());
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived' });
  const restored = await restoreGone(h, { secret: 'injected', 'accountref@odata.bind': `/accounts(${PARENT})` });
  assert.equal(restored.status, 200, JSON.stringify(await restored.clone().json()));
  const row = h.store.state.tables.contoso_widget.find((item) => item.contoso_widgetid === GONE);
  assert.equal(row.secret, 'injected');
  assert.equal(String(row.accountref?.id ?? row.accountref).toLowerCase(), PARENT);
  assert.equal(h.store.state.tables.deleteditemreference.length, 0);
});

// The role holds no assign privilege on contoso_widget: the grant rows of that privilege are removed from the role.
async function withoutAssignOnWidget(h, roleName) {
  await h.store.transact(() => {
    const role = h.store.tableRows('role').find((r) => r.name === roleName);
    const assign = new Set(
      h.store
        .tableRows('privilege')
        .filter((p) => /^prvassign.*contoso_widget$/i.test(p.name))
        .map((p) => String(p.privilegeid).toLowerCase()),
    );
    assert.ok(assign.size > 0, 'the fixture has an assign privilege on contoso_widget');
    const grants = h.store.tableRows('roleprivileges');
    for (const grant of grants.filter(
      (g) =>
        String(g.roleid?.id ?? g.roleid).toLowerCase() === String(role.roleid).toLowerCase() &&
        assign.has(String(g.privilegeid?.id ?? g.privilegeid).toLowerCase()),
    ))
      h.store.removeRow('roleprivileges', grants, grants.indexOf(grant));
  });
}
const otherOwnerState = (state) => {
  state.mappings.contoso_widget.ownership = 'UserOwned';
  state.tables.systemuser = [
    ...(state.tables.systemuser ?? []),
    { systemuserid: OTHER_OWNER, fullname: 'Other owner' },
  ];
};

// @test-kind security: an override that assigns the restored row to another user needs the assign right.
test('Restore refuses a Target override that assigns the row to another user without the assign right', async (t) => {
  const h = await startServer({ roles: ['System Customizer'], extendState: otherOwnerState });
  ownedFixture(t).add(() => h.close());
  await withoutAssignOnWidget(h, 'System Customizer');
  const user = (await (await h.get('/WhoAmI')).json()).UserId;
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived', ownerid: user });
  const bind = { 'ownerid@odata.bind': `/systemusers(${OTHER_OWNER})` };
  const denied = await restoreGone(h, bind);
  const deniedError = (await denied.clone().json()).error;
  assert.equal(denied.status, 403, JSON.stringify(deniedError));
  assert.equal(deniedError.code, '0x80040220');
  assert.match(deniedError.message, /is missing prvAssignContoso_widget privilege/);
  assert.equal(h.store.state.tables.deleteditemreference.length, 1);
});

// @test-kind security: the assign right lets a Restore override assign the restored row to another user.
test('Restore lets a caller with the assign right assign the restored row to another user', async (t) => {
  const h = await startServer({ roles: ['System Customizer'], extendState: otherOwnerState });
  ownedFixture(t).add(() => h.close());
  const user = (await (await h.get('/WhoAmI')).json()).UserId;
  seedSnapshot(h, { contoso_widgetid: GONE, name: 'Archived', ownerid: user });
  const restored = await restoreGone(h, { 'ownerid@odata.bind': `/systemusers(${OTHER_OWNER})` });
  assert.equal(restored.status, 200, JSON.stringify(await restored.clone().json()));
  const row = h.store.state.tables.contoso_widget.find((item) => item.contoso_widgetid === GONE);
  assert.equal(String(row.ownerid?.id ?? row.ownerid).toLowerCase(), OTHER_OWNER);
});

// @test-kind observation: recorded 2026-12-23, two runs, administrator and reader alike, in an organization without a retention store.
test('without a retention store a retained read and export are refused, and an export needs the retained datasource', async (t) => {
  const h = await startServer();
  ownedFixture(t).add(() => h.close());
  const xml = (attribute) =>
    `<fetch${attribute}><entity name="contoso_widget"><attribute name="name"/></entity></fetch>`;
  const NO_STORE = 'Insights store database is not provisioned for this organization.';
  const refusal = async (response) => {
    const { code, message } = (await response.json()).error;
    return [response.status, code, message];
  };
  const retained = xml(' datasource="retained"');
  assert.deepEqual(await refusal(await h.get(`/contoso_widgets?fetchXml=${encodeURIComponent(retained)}`)), [
    400,
    '0x80097528',
    NO_STORE,
  ]);
  const exported = async (body) => refusal(await h.send('POST', '/ExportRetainedData', body));
  assert.deepEqual(await exported({ FetchXml: retained }), [400, '0x80040265', NO_STORE]);
  assert.deepEqual(await exported({ FetchXml: xml('') }), [
    400,
    '0x80040265',
    'Only FetchXml with datasource retained, i.e retained data is allowed for export.',
  ]);
  const [status, code, message] = await exported({});
  assert.deepEqual([status, code], [400, '0x80048d19']);
  assert.match(message, /FetchXml/);
  assert.doesNotMatch(message, /LayoutXml/);
});

// @test-kind security: the fetch element of a retained export is read in linear time, also with very long whitespace.
test('a retained export reads long whitespace in the fetch element without rescanning', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      (state.dataverse ??= {}).retained = {};
    },
  });
  ownedFixture(t).add(() => h.close());
  const spaces = ' '.repeat(100_000);
  const exported = async (opening) => {
    const FetchXml = `${opening}<entity name="contoso_widget"><attribute name="name"/></entity></fetch>`;
    const started = performance.now();
    const response = await h.send('POST', '/ExportRetainedData', { FetchXml });
    // Reading the whitespace again from each of its characters takes far longer than this.
    assert.ok(performance.now() - started < 3000, `answered after ${Math.round(performance.now() - started)} ms`);
    return [response.status, (await response.json()).error?.code];
  };
  assert.deepEqual(await exported(`<fetch${spaces}datasource="retained">`), [200, undefined]);
  assert.deepEqual(await exported(`<fetch${spaces}>`), [400, '0x80040265']);
  assert.equal((await exported(`<fetch${spaces}x>`))[0], 400);
});

test("retained FetchXML applies the caller's record ownership filter", async (t) => {
  const h = await startServer({
    roles: ['Basic User'],
    extendState: (state) => {
      state.mappings.contoso_widget.ownership = 'UserOwned';
    },
  });
  ownedFixture(t).add(() => h.close());
  const user = (await (await h.get('/WhoAmI')).json()).UserId;
  h.store.state.dataverse.retained = {
    contoso_widget: [
      { contoso_widgetid: WIDGET, name: 'Own retained', ownerid: user },
      { contoso_widgetid: GONE, name: 'Other retained', ownerid: IMPORT },
    ],
  };
  const xml = '<fetch datasource="retained"><entity name="contoso_widget"><attribute name="name"/></entity></fetch>';
  const result = await h.get(`/contoso_widgets?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
  assert.deepEqual(
    (await result.json()).value.map((row) => row.name),
    ['Own retained'],
  );
});

test('retained FetchXML refuses joins and aggregates while the ordinary portal query remains valid', async () => {
  const h = await sharedServer();
  h.store.state.dataverse.retained = { contoso_widget: [{ contoso_widgetid: WIDGET, name: 'Archived' }] };
  const joined =
    '<fetch datasource="retained"><entity name="contoso_widget"><attribute name="name"/><link-entity name="contoso_widget" from="contoso_widgetid" to="contoso_widgetid" alias="peer"><attribute name="name"/></link-entity></entity></fetch>';
  const aggregate =
    '<fetch datasource="retained" aggregate="true"><entity name="contoso_widget"><attribute name="contoso_widgetid" aggregate="count" alias="count"/></entity></fetch>';
  // The join is refused by the FetchXML reader as live answers it (q17 p.fetch.77 and p.fetch.153: 0x80097526
  // 'link-entity is not supported.'); the aggregate is the retained-query refusal of the local model.
  for (const [xml, message] of [
    [joined, /^link-entity is not supported\.$/],
    [aggregate, /one table only/],
  ]) {
    const result = await h.get(`/contoso_widgets?fetchXml=${encodeURIComponent(xml)}`);
    assert.equal(result.status, 400);
    assert.match((await result.json()).error.message, message);
    assert.equal((await h.send('POST', '/ExportRetainedData', { FetchXml: xml })).status, 400);
  }
  const portal = h.store.fetchXml(joined.replace(' datasource="retained"', ''), { admin: true });
  assert.equal(portal.entities.length, 1);
  assert.equal(
    h.store.fetchXml(joined, { admin: true }).entities.length,
    0,
    'portal retained continues to return an empty collection',
  );
});

// The import messages answer with an asyncoperation and run their work as a system job on the organization's scheduler
// (dataverse-async.mjs, the store's scheduler): drain() returns once that job settled, so the file's status is final.
async function waitForStatus(store, status) {
  await store.scheduler.drain();
  assert.equal(store.state.tables.importfile?.[0]?.processingstatus, status);
}

test('recycle eligibility excludes exact elastic and virtual table types', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      for (const [name, tableType] of Object.entries({
        x_standard: 'Standard',
        x_elastic: 'Elastic',
        x_virtual: 'Virtual',
        x_elasticity: 'Elasticity',
        x_nonvirtual: 'Nonvirtual',
      })) {
        state.mappings[name] = {
          ...state.mappings.contoso_widget,
          logicalName: name,
          entitySet: `${name}s`,
          tableType,
        };
        state.tables[name] = [];
      }
      state.tables.recyclebinconfig = [{ name: 'organization', statecode: 0, isreadyforrecyclebin: true }];
    },
  });
  ownedFixture(t).add(() => h.close());
  const response = await h.send('POST', '/GetEntitiesEligibleForRecycleBin', {});
  assert.equal(response.status, 200);
  const names = JSON.parse((await response.json()).Result);
  for (const name of ['x_standard', 'x_elasticity', 'x_nonvirtual']) assert.ok(names.includes(name), name);
  for (const name of ['x_elastic', 'x_virtual']) assert.equal(names.includes(name), false, name);
});

// @test-kind observation: recorded native GetDistinctValuesImportFile.importfile.absent: page arguments below 1 are refused as
// an invalid argument before the import file is read
test('GetDistinctValuesImportFile refuses page arguments below 1 before it reads the import file', async () => {
  const h = await sharedServer();
  const response = await h.get(
    `/importfiles(cccccccc-0000-0000-0000-0000000000ab)/${CRM}GetDistinctValuesImportFile(columnNumber=@p0,pageNumber=@p1,recordsPerPage=@p2)?@p0=0&@p1=0&@p2=0`,
  );
  const body = await response.json();
  assert.equal(response.status, 400, JSON.stringify(body));
  assert.equal(body.error.message, 'Invalid argument.');
});

// @test-kind observation: recorded native GetEntitiesEligibleForRecycleBin.empty and gaps ops.restore-recycle-bin: without an
// active recycle bin the organization refuses the list, and Restore has no processor for a table the bin does not keep
test('without an active recycle bin, eligibility is refused and Restore has no processor for the table', async (t) => {
  const h = await startServer({});
  ownedFixture(t).add(() => h.close());
  const eligible = await h.send('POST', '/GetEntitiesEligibleForRecycleBin', {});
  assert.equal(eligible.status, 400);
  assert.equal(
    (await eligible.json()).error.message,
    "This operation couldn't be completed because this feature isn't enabled for your organization.",
  );
  const restored = await h.send('POST', '/Restore', {
    Target: {
      '@odata.type': 'Microsoft.Dynamics.CRM.contoso_widget',
      contoso_widgetid: 'cccccccc-0000-0000-0000-0000000000aa',
    },
  });
  assert.equal(restored.status, 400);
  assert.equal(
    (await restored.json()).error.message,
    "The 'Restore' method does not support entities of type 'contoso_widget'. MessageProcessorCache returned MessageProcessor.Empty. ",
  );
});

describe('recycle bin: delete hook, Restore and EmptyRecycleBin', () => {
  let h;
  before(async () => {
    h = await startServer();
    h.store.state.tables.recyclebinconfig = [
      {
        recyclebinconfigid: 'cccccccc-0000-0000-0000-000000000001',
        name: 'contoso_widget',
        statecode: 0,
        isreadyforrecyclebin: true,
      },
    ];
  });
  after(async () => h?.close());

  it('a delete of an enabled table writes a deleteditemreference that Restore turns back into the row under its original id', async () => {
    const deleted = await h.send('DELETE', `/contoso_widgets(${WIDGET})`);
    assert.equal(deleted.status, 204);
    const refs = h.store.state.tables.deleteditemreference;
    assert.equal(refs.length, 1);
    assert.equal(refs[0].deletedobject, WIDGET);
    assert.equal(refs[0].deletedobjectidtype, 'contoso_widget');
    assert.equal(refs[0].validforrestore, true);
    const snapshot = JSON.parse(
      Buffer.from(h.store.state.dataverse.files[refs[0].deletedrecords].data, 'base64').toString('utf8'),
    );
    assert.equal(snapshot[0].row.name, 'alpha');
    assert.equal(h.store.state.tables.contoso_widget.length, 0);

    const ref = refs[0].deleteditemreferenceid;
    const response = await h.send('POST', '/Restore', {
      Target: target('deleteditemreference', 'deleteditemreferenceid', ref),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, WIDGET);
    assert.equal(h.store.state.tables.contoso_widget[0].contoso_widgetid, WIDGET);
    assert.equal(h.store.state.tables.contoso_widget[0].name, 'alpha');
    assert.equal(h.store.state.tables.deleteditemreference.length, 0);
    assert.equal(Object.keys(h.store.state.dataverse.files).length, 0);
  });

  it('Restore answers 404 for an unknown reference and 400 when the reference is not restorable', async () => {
    const missing = await h.send('POST', '/Restore', {
      Target: target('deleteditemreference', 'deleteditemreferenceid', GONE),
    });
    assert.equal(missing.status, 404);
    h.store.state.tables.deleteditemreference = [
      {
        deleteditemreferenceid: GONE,
        deletedobject: WIDGET,
        deletedobjectidtype: 'contoso_widget',
        validforrestore: false,
      },
    ];
    const refused = await h.send('POST', '/Restore', {
      Target: target('deleteditemreference', 'deleteditemreferenceid', GONE),
    });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error.code, '0x80040203');
    h.store.state.tables.deleteditemreference = [];
  });

  it('a delete of a table that is not recycled writes no reference', async () => {
    h.store.state.tables.recyclebinconfig[0].statecode = 1;
    h.store.state.tables.contoso_widget.push({ contoso_widgetid: GONE, name: 'beta', status: 2 });
    const response = await h.send('DELETE', `/contoso_widgets(${GONE})`);
    assert.equal(response.status, 204);
    assert.equal(h.store.state.tables.deleteditemreference.length, 0);
    h.store.state.tables.recyclebinconfig[0].statecode = 0;
  });

  it('EmptyRecycleBin deletes every reference and answers the count', async () => {
    h.store.state.tables.contoso_widget.push({ contoso_widgetid: GONE, name: 'beta', status: 2 });
    assert.equal((await h.send('DELETE', `/contoso_widgets(${GONE})`)).status, 204);
    assert.equal(h.store.state.tables.deleteditemreference.length, 1);
    const response = await h.send('POST', '/EmptyRecycleBin', {});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).DeletedCount, 1);
    assert.equal(h.store.state.tables.deleteditemreference.length, 0);
    assert.equal(Object.keys(h.store.state.dataverse.files ?? {}).length, 0);
  });
});

describe('import: ParseImport, TransformImport and ImportRecordsImport', () => {
  let h;
  before(async () => {
    h = await startServer();
    h.store.state.tables.import = [{ importid: IMPORT, name: 'Invented import', modecode: 0 }];
    h.store.state.tables.importfile = [
      {
        importfileid: IMPORT_FILE,
        importid: IMPORT,
        name: 'widgets.csv',
        isfirstrowheader: true,
        processingstatus: 1,
        targetentityname: 'contoso_widget',
        content: 'name,status\nGamma,3\n"Delta, Inc",4\n',
      },
    ];
  });
  after(async () => h?.close());

  it('the CSV reader handles quotes, doubled quotes and CRLF line ends', () => {
    assert.deepEqual(parseCsv('a,"b, c"\r\n"x ""y""",2\n'), [
      ['a', 'b, c'],
      ['x "y"', '2'],
    ]);
  });

  it('parse, transform and import create the rows and finish the file as Import Complete', async () => {
    const parsed = await h.send('POST', `/imports(${IMPORT})/Microsoft.Dynamics.CRM.ParseImport`, {});
    assert.equal(parsed.status, 200);
    const job = (await parsed.json()).asyncoperationid;
    assert.equal(
      h.store.state.tables.asyncoperation.some((row) => row.asyncoperationid === job),
      true,
      'ParseImport answers the system job it queued',
    );
    await waitForStatus(h.store, 3);
    assert.equal(h.store.state.tables.importfile[0].totalcount, 2);
    assert.equal(h.store.state.tables.importfile[0].headerrow, 'name,status');

    assert.equal((await h.send('POST', '/TransformImport', { ImportId: IMPORT })).status, 200);
    await waitForStatus(h.store, 8);

    assert.equal(
      (await h.send('POST', `/imports(${IMPORT})/Microsoft.Dynamics.CRM.ImportRecordsImport`, {})).status,
      200,
    );
    await waitForStatus(h.store, 11);
    const file = h.store.state.tables.importfile[0];
    assert.equal(file.successcount, 2);
    assert.equal(file.failurecount, 0);
    const names = h.store.state.tables.contoso_widget.map((r) => r.name).sort();
    assert.deepEqual(names, ['Delta, Inc', 'Gamma', 'alpha']);
  });

  it('an import with no file is refused', async () => {
    const other = 'bbbbbbbb-0000-0000-0000-0000000000d1';
    h.store.state.tables.import.push({ importid: other, name: 'Empty import' });
    const none = await h.send('POST', `/imports(${other})/Microsoft.Dynamics.CRM.ParseImport`, {});
    assert.equal(none.status, 400);
  });
});

describe('annotation and attachment blocks: chunked upload and download', () => {
  let h;
  before(async () => {
    h = await startServer();
    h.store.state.tables.annotation = [];
    h.store.state.tables.activitymimeattachment = [];
  });
  after(async () => h?.close());

  async function uploadInBlocks(initialize, commit, regarding, chunks) {
    const init = await h.send('POST', `/${initialize}`, { Target: regarding });
    assert.equal(init.status, 200);
    const token = (await init.json()).FileContinuationToken;
    const ids = chunks.map((_, i) => b64(`block-${i}-id`));
    for (let i = 0; i < chunks.length; i++) {
      const block = await h.send('POST', '/UploadBlock', {
        BlockId: ids[i],
        BlockData: b64(chunks[i]),
        FileContinuationToken: token,
      });
      assert.equal(block.status, 204);
    }
    // Target is declared Nullable="false" and FileName is no parameter of the commit messages: the file name travels on the
    // Target row of the table the commit creates (Learn CommitAnnotationBlocksUpload / CommitAttachmentBlocksUpload).
    const created = commit === 'CommitAnnotationBlocksUpload' ? 'annotation' : 'activitymimeattachment';
    return h.send('POST', `/${commit}`, {
      Target: { '@odata.type': `${CRM}${created}`, filename: 'notes.txt' },
      BlockList: ids,
      FileContinuationToken: token,
    });
  }

  it('an attachment uploads in chunks, commits as a new row and downloads back in ranges', async () => {
    const regarding = target('contoso_widget', 'contoso_widgetid', WIDGET);
    const commit = await uploadInBlocks('InitializeAttachmentBlocksUpload', 'CommitAttachmentBlocksUpload', regarding, [
      'hello ',
      'world',
    ]);
    assert.equal(commit.status, 200);
    const answer = await commit.json();
    assert.equal(answer.FileSizeInBytes, 11);
    const row = h.store.state.tables.activitymimeattachment[0];
    assert.equal(row.activitymimeattachmentid, answer.ActivityMimeAttachmentId);
    assert.equal(row.body, b64('hello world'));
    assert.equal(row.objectid?.id ?? row.objectid, WIDGET);

    const init = await h.send('POST', '/InitializeAttachmentBlocksDownload', {
      Target: target('activitymimeattachment', 'activitymimeattachmentid', row.activitymimeattachmentid),
    });
    assert.equal(init.status, 200);
    const download = await init.json();
    assert.equal(download.FileSizeInBytes, 11);
    assert.equal(download.FileName, 'notes.txt');
    const block = await h.send('POST', '/DownloadBlock', {
      Offset: 6,
      BlockLength: 5,
      FileContinuationToken: download.FileContinuationToken,
    });
    assert.equal(Buffer.from((await block.json()).Data, 'base64').toString('utf8'), 'world');
  });

  it('an annotation uploads and commits as a new note, and its bytes download back', async () => {
    const regarding = target('contoso_widget', 'contoso_widgetid', WIDGET);
    const commit = await uploadInBlocks('InitializeAnnotationBlocksUpload', 'CommitAnnotationBlocksUpload', regarding, [
      'note body',
    ]);
    assert.equal(commit.status, 200);
    const { AnnotationId } = await commit.json();
    const row = h.store.state.tables.annotation.find((r) => r.annotationid === AnnotationId);
    assert.equal(row.documentbody, b64('note body'));
    const init = await h.send('POST', '/InitializeAnnotationBlocksDownload', {
      Target: target('annotation', 'annotationid', AnnotationId),
    });
    const download = await init.json();
    const block = await h.send('POST', '/DownloadBlock', {
      Offset: 0,
      BlockLength: 64,
      FileContinuationToken: download.FileContinuationToken,
    });
    assert.equal(Buffer.from((await block.json()).Data, 'base64').toString('utf8'), 'note body');
  });

  it('an upload over organization.maxuploadfilesize answers the attachment size error', async () => {
    const previous = h.store.state.tables.organization;
    h.store.state.tables.organization = [
      { organizationid: ORG, maxuploadfilesize: 1024 },
      { organizationid: h.store.state.dataverse.organizationId, maxuploadfilesize: 8 },
    ];
    const regarding = target('contoso_widget', 'contoso_widgetid', WIDGET);
    const init = await h.send('POST', '/InitializeAttachmentBlocksUpload', { Target: regarding });
    const token = (await init.json()).FileContinuationToken;
    const block = await h.send('POST', '/UploadBlock', {
      BlockId: b64('big-id'),
      BlockData: b64('0123456789'),
      FileContinuationToken: token,
    });
    assert.equal(block.status, 400);
    const error = (await block.json()).error;
    assert.equal(error.message, 'Attachment file size is too big.');
    assert.equal(error.code, '0x80044a02');
    h.store.state.tables.organization = previous;
  });
});

// Cascade deletes: a Dataverse delete hands the deleted rows to store.recycleDeleted (children first, root last); a portal delete never does.
describe('cascade delete: recycle hand-off is Dataverse-only', () => {
  const PARENT = 'aaaaaaaa-0000-0000-0000-0000000000d1';
  const CHILD = 'aaaaaaaa-0000-0000-0000-0000000000d2';
  const ADMIN = { admin: true };
  const DATAVERSE = { admin: true, dataverse: { callerId: 'aaaaaaaa-0000-0000-0000-0000000000d9' } };
  const CHILDREN = '<fetch><entity name="contoso_part"><attribute name="name"/></entity></fetch>';

  async function cascadeStore() {
    const state = emptyState();
    state.mappings.contoso_widget = {
      logicalName: 'contoso_widget',
      entitySet: 'contoso_widgets',
      idColumn: 'contoso_widgetid',
      fields: { name: { dataverseType: 'nvarchar' } },
      relationships: {
        contoso_part_widget: {
          entity: 'contoso_part',
          from: 'contoso_widgetid',
          to: 'contoso_widgetref',
          many: true,
          cascade: { delete: 'Cascade' },
        },
      },
    };
    state.mappings.contoso_part = {
      logicalName: 'contoso_part',
      entitySet: 'contoso_parts',
      idColumn: 'contoso_partid',
      fields: { name: { dataverseType: 'nvarchar' } },
    };
    state.tables.contoso_widget = [{ contoso_widgetid: PARENT, name: 'parent' }];
    state.tables.contoso_part = [{ contoso_partid: CHILD, name: 'child', contoso_widgetref: PARENT }];
    return new DataStore({ state }).init();
  }

  it('a Dataverse cascade delete hands the children, then the parent, to recycleDeleted', async () => {
    const s = await cascadeStore();
    const handed = [];
    s.recycleDeleted = (entries, identity) => handed.push({ entries, identity });
    const returned = await s.remove('contoso_widget', PARENT, DATAVERSE, {});
    assert.equal(returned.name, 'parent');
    assert.deepEqual(s.state.tables.contoso_part, []);
    assert.equal(handed.length, 1);
    assert.deepEqual(
      handed[0].entries.map((e) => e.logicalName),
      ['contoso_part', 'contoso_widget'],
    );
    assert.equal(handed[0].entries[0].row.name, 'child');
    assert.equal(handed[0].entries[1].row.name, 'parent');
    assert.equal(handed[0].identity, DATAVERSE);
  });

  it('a portal cascade delete returns and cascades, and never reaches recycleDeleted', async () => {
    const s = await cascadeStore();
    const handed = [];
    s.recycleDeleted = (entries) => handed.push(entries);
    assert.equal(s.fetchXml(CHILDREN, ADMIN).entities.length, 1, 'the child is readable before the delete');
    const returned = await s.remove('contoso_widget', PARENT, ADMIN, {});
    assert.equal(returned.name, 'parent');
    assert.deepEqual(s.state.tables.contoso_part, []);
    assert.deepEqual(s.state.tables.contoso_widget, []);
    assert.equal(
      s.fetchXml(CHILDREN, ADMIN).entities.length,
      0,
      'a portal FetchXML read after the cascade finds no child',
    );
    assert.deepEqual(handed, []);
  });
});

// @test-kind unproven: no recording sends a file column with Restore; Mirage ignores it as in every other write
test('Restore ignores a value for a file column', async (t) => {
  const h = await startServer({
    extendState: (state) => {
      state.mappings.contoso_widget.fields.attachment = { dataverseType: 'file' };
    },
  });
  ownedFixture(t).add(() => h.close());
  h.store.state.tables.recyclebinconfig = [{ name: 'contoso_widget', statecode: 0, isreadyforrecyclebin: true }];
  assert.equal((await h.send('DELETE', `/contoso_widgets(${WIDGET})`)).status, 204);
  const restored = await h.send('POST', '/Restore', {
    Target: {
      '@odata.type': 'Microsoft.Dynamics.CRM.contoso_widget',
      contoso_widgetid: WIDGET,
      name: 'Restored',
      attachment: '90000000-0000-4000-8000-000000000001',
    },
  });
  assert.equal(restored.status, 200, JSON.stringify(await restored.clone().json()));
  const row = h.store.state.tables.contoso_widget.find((item) => item.contoso_widgetid === WIDGET);
  assert.deepEqual([row.name, row.attachment ?? null], ['Restored', null]);
});
