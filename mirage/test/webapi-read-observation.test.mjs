// @test-kind unproven: local model of portal read observation, CDS error envelopes and native-adapter admission on invented fixtures; no recorded case is replayed
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { DataError } from '../lib/data-error.mjs';
import { handleWebApi, webApiErrorResponse } from '../lib/webapi-handler.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const recordId = '10000000-0000-0000-0000-000000000001';
function fixture() {
  const store = new DataStore({
    state: {
      mappings: { widget: { entitySet: 'widgets', idColumn: 'widgetid', fields: { title: { type: 'string' } } } },
      tables: { widget: [{ widgetid: recordId, title: 'Recorded', versionnumber: 1 }] },
      permissions: [{ entity: 'widget', scope: 'global', operations: ['read'], roles: ['Reader'] }],
      settings: { permissionMode: 'enforce' },
    },
  });
  return store;
}
async function request(store, path, headers = {}, observed, settings = {}) {
  const events = [],
    res = {
      headersSent: false,
      writeHead(status, headers) {
        this.headersSent = true;
        events.push({ status, headers });
      },
      end(body) {
        events.push({ body });
      },
    };
  const url = new URL(path, 'http://localhost');
  await handleWebApi({ method: 'GET', headers }, res, url, {
    store,
    identity: { contactId: recordId, roles: ['Reader'] },
    portal: { observed, settings: { 'Webapi/widget/enabled': 'true', 'Webapi/widget/fields': 'title', ...settings } },
    origin: url.origin,
    origins: [url.origin],
    json(out, status, body, headers) {
      out.writeHead(status, headers);
      out.end(body);
    },
  });
  return events;
}

// The list of a site whose pages name the primary key.
const KEYED_WIDGET = { 'Webapi/widget/fields': 'widgetid,title' };

const LOCAL_HEADERS = { webApiWriteHeaders: 'local' };

test('read responses wait for the SDK observation persistence boundary, including raw properties and 304', async () => {
  for (const [path, headers, expected] of [
    ['/_api/widgets?$select=title', {}, 200],
    [
      '/_api/widgets?fetchXml=' +
        encodeURIComponent('<fetch><entity name="widget"><attribute name="title"/></entity></fetch>'),
      {},
      200,
    ],
    [`/_api/widgets(${recordId})/title/$value`, {}, 200],
    [`/_api/widgets(${recordId})`, { 'if-none-match': 'W/"1"' }, 304],
  ]) {
    const store = fixture();
    let completed = false;
    store.readOperation = async (fn) => {
      await fn();
      completed = true;
    };
    const events = await request(store, path, headers, LOCAL_HEADERS);
    assert.equal(completed, true);
    assert.equal(events[0].status, expected);
    const failure = fixture();
    failure.readOperation = async (fn) => {
      await fn();
      throw new DataError('Invented persistence conflict', 409, 'StateConflict');
    };
    const rejected = await request(failure, path, headers, LOCAL_HEADERS);
    assert.equal(rejected.length, 2, 'No successful response escapes before commit');
    assert.equal(rejected[0].status, 409);
    assert.match(rejected[1].body.error.message, /persistence conflict/);
  }
});

test('API transport marks observer reads explicitly without making direct SDK reads portal calls', async () => {
  const store = fixture(),
    calls = [];
  const query = store.query.bind(store),
    fetchXml = store.fetchXml.bind(store),
    get = store.get.bind(store);
  store.readOperation = async (fn) => fn();
  store.query = (...args) => {
    calls.push(['query', args[4]]);
    return query(...args);
  };
  store.fetchXml = (...args) => {
    calls.push(['fetchXml', args[2]]);
    return fetchXml(...args);
  };
  store.get = (...args) => {
    calls.push(['get', args[3]]);
    return get(...args);
  };
  await request(store, '/_api/widgets?$select=title');
  await request(
    store,
    '/_api/widgets?fetchXml=' +
      encodeURIComponent('<fetch><entity name="widget"><attribute name="title"/></entity></fetch>'),
  );
  // A raw value read (/<column> answers 403 before any read: hosted session F1 summary-F1 API-02c).
  await request(store, `/_api/widgets(${recordId})/title/$value`);
  assert.deepEqual([...new Set(calls.map(([kind]) => kind))].sort(), ['fetchXml', 'get', 'query']);
  assert.ok(calls.every(([, options]) => options.portalRequest === true));
});

test('permission-generated Dataverse query limits retain a CDS execution error envelope', async () => {
  for (const innerCode of ['0x8004430c', '0x8004430d']) {
    const store = fixture();
    store.query = () => {
      throw new DataError('Invented Dataverse query budget exceeded', 400, 'UnsupportedQuery', { innerCode });
    };
    const events = await request(store, '/_api/widgets?$select=title');
    assert.equal(events[0].status, 400);
    assert.equal(events[1].body.error.code, '9004010D');
  }
});

// @test-kind observation: hosted session F1 (paqvilo-developer hosted-f1 summary-F1 API-02c, two runs) sent error.cdscode on a Dataverse failure without the inner error setting; the observed innererror shape is the former local model
test('evidenced CDS code shape preserves the platform code without enabling inner error details', () => {
  const failure = new DataError('Bounded query budget exceeded', 400, 'UnsupportedQuery', { innerCode: '0x8004430d' });
  const response = webApiErrorResponse(failure, {
    cdsErrorCode: 'cdscode',
    cdsErrorMessage: 'Common Data Service error occurred.',
  });
  assert.deepEqual(response.body, {
    error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x8004430d' },
  });
  assert.equal(response.status, 400);
  assert.equal(webApiErrorResponse(failure).body.error.cdscode, '0x8004430d');
  assert.equal(webApiErrorResponse(failure, { cdsErrorCode: 'innererror' }).body.error.cdscode, undefined);
  assert.doesNotThrow(() => observedConfig({ webApiCdsErrorCode: 'cdscode' }));
});

test('native API authored-budget admission keeps its separate unexpected-error envelope', () => {
  const failure = new DataError('Rejected authored query', 500, 'PortalQueryAdmissionFailure', {
    phase: 'native-api-admission',
  });
  assert.deepEqual(webApiErrorResponse(failure).body, {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
  assert.equal(webApiErrorResponse(failure).status, 500);
});

test('actual Web API policy preflight applies native authored-budget admission before table denial', async () => {
  const store = fixture();
  store.state.permissions = [];
  store.setObserved({ tablePermissionQueryPipeline: 'native-classic', evidence: 'Invented authored-budget admission' });
  const links = Array.from(
    { length: 16 },
    (_, index) => `<link-entity name="widget" from="widgetid" to="widgetid" alias="w${index}"/>`,
  ).join('');
  const source = `<fetch><entity name="widget"><attribute name="widgetid"/>${links}</entity></fetch>`;
  const response = await request(store, '/_api/widgets?fetchXml=' + encodeURIComponent(source));
  assert.equal(response[0].status, 500);
  assert.deepEqual(response[1].body, {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
});

test('an evidenced global metadata version is preserved as an opaque string in the API response', async () => {
  const store = fixture();
  store.setObserved(
    observedConfig({
      webApiGlobalMetadataVersion: '9007199254740993',
      evidence: 'Invented frozen organization metadata witness',
    }),
  );
  const source = '<fetch><entity name="widget"><attribute name="widgetid"/></entity></fetch>';
  const response = await request(store, '/_api/widgets?fetchXml=' + encodeURIComponent(source), {}, {}, KEYED_WIDGET);
  assert.equal(response[0].status, 200);
  assert.equal(response[1].body['@Microsoft.Dynamics.CRM.globalmetadataversion'], '9007199254740993');
  assert.doesNotThrow(() => observedConfig({ webApiGlobalMetadataVersion: '1' }));
  assert.throws(() => observedConfig({ webApiGlobalMetadataVersion: 1, evidence: 'Source' }), /numeric string/);
});

// @test-kind observation: Portal Web API FetchXML responses on 2026-12-15 for sibling and nested links, a grouped count and empty results.
test('portal FetchXML reports each root link alias and its current entity field before the rows', async () => {
  const store = fixture();
  store.state.mappings.widget.fields.parentid = { type: 'guid' };
  store.state.tables.widget[0].parentid = recordId;
  const annotation = (alias) => `@${alias}.OData.Community.Display.V1.CurrentEntityField`;
  const link = (alias, to, contents, type = 'inner') =>
    `<link-entity name="widget" from="widgetid" to="${to}" alias="${alias}" link-type="${type}">${contents}</link-entity>`;
  const title = '<attribute name="title"/>';
  const read = async (links, aggregate = false) => {
    const select = aggregate ? '<attribute name="title" alias="groupname" groupby="true"/>' : title;
    const xml = `<fetch aggregate="${aggregate}"><entity name="widget">${select}${links}</entity></fetch>`;
    const [response, { body }] = await request(store, '/_api/widgets?fetchXml=' + encodeURIComponent(xml));
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  const first = link('first', 'parentid', title + link('nested', 'widgetid', title), 'outer');
  const siblings = await read(first + link('second', 'widgetid', title));
  assert.deepEqual(Object.keys(siblings).slice(-3), [annotation('first'), annotation('second'), 'value']);
  assert.equal(siblings[annotation('first')], 'parentid');
  assert.equal(siblings[annotation('second')], 'widgetid');
  assert.equal(Object.hasOwn(siblings, annotation('nested')), false);
  assert.equal(siblings.value.length, 1);
  const counted = await read(
    link('related', 'parentid', '<attribute name="title" alias="n" aggregate="countcolumn"/>'),
    true,
  );
  assert.equal(counted[annotation('related')], 'parentid');
  const empty = await read(
    link('missing', 'parentid', '<filter><condition attribute="title" operator="null"/></filter>'),
  );
  assert.deepEqual(empty.value, []);
  assert.equal(empty[annotation('missing')], 'parentid');
});

// @test-kind observation: dec17-portal r2-probe-window-ab-1797640660728 fetchxml-nn-intersect-link:get and spare-more2-a-1797640261018/-b-1797640448536 fetchxml-link-type-in-filter:exists returned the generated root alias even with no matching rows
test('portal FetchXML annotates a root link with its generated alias and omits nested links', async () => {
  const store = fixture();
  const nested =
    '<link-entity name="widget" from="widgetid" to="widgetid" alias="innerrow"><attribute name="title"/></link-entity>';
  const filter = '<filter><condition attribute="title" operator="null"/></filter>';
  for (const [content, count] of [
    [nested, 1],
    [filter, 0],
  ]) {
    const link = `<link-entity name="widget" from="widgetid" to="widgetid">${content}</link-entity>`;
    const xml = `<fetch><entity name="widget"><attribute name="title"/>${link}</entity></fetch>`;
    const [response, { body }] = await request(store, '/_api/widgets?fetchXml=' + encodeURIComponent(xml));
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.value.length, count);
    const field = '@widget1.OData.Community.Display.V1.CurrentEntityField';
    assert.deepEqual(
      Object.keys(body).filter((key) => key.endsWith('.CurrentEntityField')),
      [field],
    );
    assert.equal(body[field], 'widgetid');
  }
});

test('native API permits structural join keys while retaining their projection, filter and order policies', async () => {
  const store = fixture();
  store.state.mappings.detail = {
    entitySet: 'details',
    idColumn: 'detailid',
    fields: { widgetid: { type: 'guid' }, detailid: { type: 'guid' } },
  };
  store.state.tables.detail = [{ detailid: '30000000-0000-0000-0000-000000000003', widgetid: recordId }];
  store.state.permissions.push({ entity: 'detail', scope: 'global', operations: ['read'], roles: ['Reader'] });
  store.setObserved({
    tablePermissionQueryPipeline: 'native-classic',
    evidence: 'Invented structural key and metadata wire fixtures',
  });
  const portal = {
    settings: {
      'Webapi/widget/enabled': 'true',
      'Webapi/widget/fields': 'widgetid,title',
      'Webapi/detail/enabled': 'true',
      'Webapi/detail/fields': 'detailid',
    },
  };
  const run = async (xml) => {
    let status, body;
    await handleWebApi(
      { method: 'GET', headers: {} },
      { headersSent: false },
      new URL('/_api/widgets?fetchXml=' + encodeURIComponent(xml), 'http://localhost'),
      {
        store,
        portal,
        identity: { contactId: recordId, roles: ['Reader'] },
        origin: 'http://localhost',
        origins: ['http://localhost'],
        json(_res, s, b) {
          status = s;
          body = b;
        },
      },
    );
    return { status, body };
  };
  const xml = (content) =>
    `<fetch returntotalrecordcount="true"><entity name="widget"><attribute name="widgetid"/><link-entity name="detail" from="widgetid" to="widgetid" alias="joined">${content}</link-entity></entity></fetch>`;
  const result = await run(xml('<attribute name="detailid"/>'));
  assert.equal(result.status, 200);
  assert.equal(result.body.value.length, 1);
  assert.equal(result.body['@odata.count'], 1);
  assert.equal(result.body['@joined.OData.Community.Display.V1.CurrentEntityField'], 'widgetid');
  for (const content of [
    '<attribute name="widgetid"/>',
    '<filter><condition attribute="widgetid" operator="not-null"/></filter>',
    '<order attribute="widgetid"/>',
  ]) {
    const denied = await run(xml(content));
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, '90040101');
  }
  store.state.permissions = store.state.permissions.filter((rule) => rule.entity !== 'detail');
  const denied = await run(xml('<attribute name="widgetid"/>'));
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, '90040120');
});

// @test-kind observation: dec17-portal spare-more3-a-1797646605273 and spare-more3-b-1797646665599 fetchxml-aggregate-check-order only-aggregate-unlisted, spare-more2-a-1797640261018 and spare-more2-b-1797640448536 fetchxml-aggregate-unlisted-column (paqvilo-developer webapi-contract-parity): aggregate="count" on a primary key the fields list does not name answered 403 90040101 naming the key; the context and count of a listed counted column are the local model
test('native aggregate context omits an empty select suffix and reports its group count', async () => {
  const store = fixture();
  store.setObserved({ tablePermissionQueryPipeline: 'native-classic', evidence: 'Invented aggregate wire fixture' });
  const counted = (column) =>
    '/_api/widgets?fetchXml=' +
    encodeURIComponent(
      `<fetch aggregate="true" returntotalrecordcount="true"><entity name="widget"><attribute name="${column}" alias="total" aggregate="count"/></entity></fetch>`,
    );
  const key = await request(store, counted('widgetid'));
  assert.equal(key[0].status, 403);
  assert.deepEqual(key[1].body.error, {
    code: '90040101',
    message: 'Attribute widgetid in table widget is not enabled for Web Api.',
  });
  const response = await request(store, counted('title'));
  assert.equal(response[0].status, 200);
  assert.equal(response[1].body['@odata.context'], 'http://localhost/_api/$metadata#widgets');
  assert.equal(response[1].body['@odata.count'], 1);
});

test('native empty FetchXML responses retain counts while omitting the selected-column context suffix', async () => {
  const store = fixture();
  store.setObserved({ tablePermissionQueryPipeline: 'native-classic', evidence: 'Invented empty wire fixture' });
  const source =
    '<fetch returntotalrecordcount="true"><entity name="widget"><attribute name="widgetid"/><filter><condition attribute="title" operator="eq" value="Missing"/></filter></entity></fetch>';
  const response = await request(store, '/_api/widgets?fetchXml=' + encodeURIComponent(source), {}, {}, KEYED_WIDGET);
  assert.equal(response[0].status, 200);
  assert.deepEqual(response[1].body.value, []);
  assert.equal(response[1].body['@odata.context'], 'http://localhost/_api/$metadata#widgets');
  assert.equal(response[1].body['@odata.count'], 0);
});

test('HTTP read observer records through its own SDK grants, including a later failed read', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(tmpdir(), 'paqvilo-read-observation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const failAfterRead of [false, true]) {
    const store = fixture();
    store.state.mappings.observation = { entitySet: 'observations', idColumn: 'observationid' };
    store.state.tables.observation = [];
    store.file = path.join(directory, `${failAfterRead}.json`);
    await store.init();
    const phases = [];
    const userId = '20000000-0000-0000-0000-000000000001';
    store.setPluginPipeline(
      (context) => {
        phases.push({ stage: context.stage, portalRequest: context.portalRequest });
        if (context.stage === 20)
          dispatchSdkCall({
            store,
            profile: {
              userId,
              evidence: 'Invented read observation backend',
              grants: [{ entity: 'observation', operations: ['create'] }],
            },
            message: {
              method: 'Create',
              userId,
              arguments: [
                { $type: 'Entity', logicalName: 'observation', attributes: { title: 'Incoming query recorded' } },
              ],
            },
          });
        if (context.stage === 40 && failAfterRead)
          throw new DataError('Invented late read rejection', 400, 'PluginValidation');
      },
      ({ entity, operation }) => entity === 'widget' && operation === 'retrievemultiple',
    );
    const events = await request(store, '/_api/widgets?$select=title');
    assert.equal(events[0].status, failAfterRead ? 400 : 200);
    assert.deepEqual(
      phases,
      [10, 20, 40].map((stage) => ({ stage, portalRequest: true })),
    );
    assert.equal(store.tableRows('observation').length, 1);
    assert.equal(store.tableRows('observation')[0].title, 'Incoming query recorded');
    assert.equal(JSON.parse(await readFile(store.file, 'utf8')).tables.observation.length, 1);
    assert.deepEqual(store.rows('observation', { contactId: recordId, roles: ['Reader'] }), []);
  }
});

// @test-kind observation: Power Pages FetchXML controls on 2026-12-15 returned root properties in declared order and no column list for aggregate or empty responses.
test('observed FetchXML applies structural order to the row and omits empty context projections', async () => {
  const store = fixture();
  store.state.mappings.widget.odataPropertyOrder = ['title', 'widgetid'];
  const read = async (select, aggregate = false) => {
    const xml = `<fetch aggregate="${aggregate}"><entity name="widget">${select}</entity></fetch>`;
    const [response, { body }] = await request(
      store,
      '/_api/widgets?fetchXml=' + encodeURIComponent(xml),
      {},
      {
        webApiReadResponse: 'jsonnet-indented',
      },
      KEYED_WIDGET,
    );
    assert.equal(response.status, 200);
    return body;
  };
  const columns = '<attribute name="widgetid"/><attribute name="title"/>';
  const root = 'http://localhost/_api/$metadata#widgets';
  const normal = await read(columns);
  assert.equal(normal['@odata.context'], root + '(widgetid,title)');
  assert.deepEqual(Object.keys(normal.value[0]), ['@odata.etag', 'title', 'widgetid']);
  const empty = await read(columns + '<filter><condition attribute="title" operator="null"/></filter>');
  assert.deepEqual(empty.value, []);
  assert.equal(empty['@odata.context'], root);
  const count = await read('<attribute name="title" alias="n" aggregate="countcolumn"/>', true);
  assert.equal(count.value[0].n, 1);
  assert.equal(count['@odata.context'], root);
});

// @test-kind compatibility: Microsoft Learn, Web API entity types: a uniqueidentifier column with a relationship (stageid) is an Edm.Guid property, not a lookup property
test('the portal Web API names a uniqueidentifier column the same in every read, whatever relationship reads it', async () => {
  const store = fixture();
  const parent = '20000000-0000-0000-0000-000000000001';
  Object.assign(store.state.mappings.widget, {
    fields: { title: { type: 'string' }, groupkey: { dataverseType: 'uniqueidentifier' } },
    relationships: { group_nav: { entity: 'group', from: 'groupkey', to: 'groupid', many: false } },
  });
  store.state.mappings.group = {
    entitySet: 'groups',
    idColumn: 'groupid',
    nameColumn: 'title',
    fields: { title: { type: 'string' } },
    relationships: { group_widgets: { entity: 'widget', from: 'groupid', to: 'groupkey', many: true } },
  };
  store.state.tables.group = [{ groupid: parent, title: 'Contoso', versionnumber: 1 }];
  store.state.tables.widget = [
    { widgetid: recordId, title: 'First', groupkey: parent, versionnumber: 1 },
    { widgetid: recordId.replace(/1$/, '2'), title: 'Second', versionnumber: 1 },
  ];
  store.state.permissions.push({ entity: 'group', scope: 'global', operations: ['read'], roles: ['Reader'] });
  const settings = {
    'Webapi/widget/fields': 'title,groupkey',
    'Webapi/group/enabled': 'true',
    'Webapi/group/fields': 'title',
  };
  const xml =
    '<fetch><entity name="widget"><attribute name="title"/><attribute name="groupkey"/><order attribute="title"/></entity></fetch>';
  for (const query of [
    'widgets?$select=title,groupkey&$orderby=title',
    'widgets?$orderby=title',
    `widgets?fetchXml=${encodeURIComponent(xml)}`,
  ]) {
    const [response, { body }] = await request(store, `/_api/${query}`, {}, undefined, settings);
    assert.equal(response.status, 200, `${query}: ${JSON.stringify(body)}`);
    assert.deepEqual(
      body.value.map((row) => row.groupkey ?? null),
      [parent, null],
      query,
    );
    assert.doesNotMatch(JSON.stringify(body), /_groupkey_value/, query);
  }
  const expand = 'groups?$select=title&$expand=group_widgets($select=title;$top=1;$orderby=title)';
  const [response, { body }] = await request(store, `/_api/${expand}`, {}, undefined, settings);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.value[0].group_widgets[0].title, 'First');
  assert.doesNotMatch(JSON.stringify(body), /_groupkey_value/);
});
