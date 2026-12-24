// @test-kind observation: hosted session F3 (paqvilo-developer hosted-f3 summary-F3.md PAGE-06b, chart, chart-noperm2 and chart-admin captures of runs a and b, 2026-11-27): get-chart-builder answers the chart's aggregate FetchXml with the view's filter, DataJson with the for(;;); prefix and the documented keys, and {"ChartDefinition":"","EntityPermissionDenied":true} without a table permission
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '77777777-7777-4777-8777-777777777c10';
const CHART = '77777777-7777-4777-8777-777777777c20';
const VIEW = '77777777-7777-4777-8777-777777777c21';
const id = (n) => `77777777-7777-4777-8777-7777777779${String(n).padStart(2, '0')}`;
const column = (name, type, label) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><Type>${type}</Type><displaynames><displayname description="${label}" languagecode="1033"/></displaynames></attribute>`;
const ENTITY = `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute>${column('x_name', 'nvarchar', 'Name')}${column('x_category', 'nvarchar', 'Category')}${column('x_amount', 'int', 'Amount')}</attributes></entity></EntityInfo></Entity>`;
const VIEW_XML = `<savedquery><savedqueryid>{${VIEW}}</savedqueryid><querytype>0</querytype><isdefault>1</isdefault><LocalizedNames><LocalizedName description="Active invented items" languagecode="1033"/></LocalizedNames><fetchxml><fetch version="1.0" mapping="logical"><entity name="x_item"><attribute name="x_itemid"/><attribute name="x_name"/><order attribute="x_name" descending="false"/><filter type="and"><condition attribute="statecode" operator="eq" value="0"/></filter></entity></fetch></fetchxml><layoutxml><grid name="resultset" jump="x_name" select="1" icon="1" preview="1"><row name="result" id="x_itemid"><cell name="x_name" width="300"/></row></grid></layoutxml></savedquery>`;
const DATA_DESCRIPTION =
  '<datadefinition><fetchcollection><fetch mapping="logical" aggregate="true"><entity name="x_item"><attribute alias="aggregate_column" name="x_amount" aggregate="sum" /><attribute groupby="true" alias="groupby_column" name="x_category" /></entity></fetch></fetchcollection><categorycollection><category><measurecollection><measure alias="aggregate_column" /></measurecollection></category></categorycollection></datadefinition>';
const PRESENTATION = '<Chart Palette="None"><Series><Series ChartType="Column" /></Series></Chart>';
const escape = (xml) => xml.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const CHART_XML = `<visualization><savedqueryvisualizationid>{${CHART}}</savedqueryvisualizationid><primaryentitytypecode>x_item</primaryentitytypecode><datadescription>${escape(DATA_DESCRIPTION)}</datadescription><presentationdescription>${escape(PRESENTATION)}</presentationdescription><description>Invented sum by category</description><LocalizedNames><LocalizedName description="Invented items by category" languagecode="1033"/></LocalizedNames></visualization>`;

// `data` replaces the chart's data description, `view` the view's fetch content after its columns; `columns` are more
// column definitions and `rows` the table's rows.
async function chartSite(
  t,
  { permissions, data = DATA_DESCRIPTION, view = null, columns = '', rows = null, files: more = {} },
) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-chart-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Invented charts`,
    'portal/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
    'portal/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'portal/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'portal/Main.webtemplate.source.html': '<main>chart</main>',
    'portal/webrole.yml': '- adx_webroleid: anonymous\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedCharts</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_item/Entity.xml': ENTITY.replace('</attributes>', `${columns}</attributes>`),
    'solution/Entities/x_item/SavedQueries/active.xml':
      view === null ? VIEW_XML : VIEW_XML.replace(/<filter type="and">.*<\/filter>/, view),
    [`solution/Entities/x_item/Visualizations/{${CHART}}.xml`]: CHART_XML.replace(
      escape(DATA_DESCRIPTION),
      escape(data),
    ),
    ...more,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const row = (n, name, category, amount, statecode = 0) => ({
    x_itemid: id(n),
    x_name: name,
    x_category: category,
    x_amount: amount,
    statecode,
  });
  const sim = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    solutionRoots: [path.join(dir, 'solution')],
    port: 0,
    watch: false,
    initial: {
      version: 1,
      mappings: { x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name' } },
      tables: {
        x_item: rows ?? [
          row(1, 'Invented one', 'Alpha', 10),
          row(2, 'Invented two', 'Alpha', 20),
          row(3, 'Invented three', 'Beta', 5),
          row(4, 'Invented four', 'Beta', 8),
          row(5, 'Invented inactive', 'Gamma', 100, 1),
          row(6, 'Invented five', 'Gamma', 3),
        ],
      },
      permissions,
      settings: { permissionMode: 'enforce' },
      simulator: { mode: 'local', pageMode: 'local', permissionSource: 'configured', endpoints: [] },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const builder = async (headers = {}) => {
    const response = await fetch(
      `${sim.url}/_services/visualizations/get-chart-builder?__portalScopeId__=${SITE}&chartId=${CHART}&viewId=${VIEW}`,
      { headers: { accept: 'application/json', 'x-requested-with': 'XMLHttpRequest', ...headers } },
    );
    assert.match(response.headers.get('content-type'), /^application\/json; charset=utf-8/);
    return { status: response.status, body: await response.json() };
  };
  // The messages about view links that the chart leaves out.
  const findings = async () => {
    const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((item) => item.code === 'PORTAL_CHART_VIEW_LINKS_SKIPPED').map((item) => item.message);
  };
  return { builder, findings };
}

const READ = [{ id: 'items', entity: 'x_item', scope: 'global', roles: ['Anonymous Users'], operations: ['read'] }];

test('get-chart-builder answers the exported chart over the view filter and the visitor rows', async (t) => {
  const { builder } = await chartSite(t, { permissions: READ });
  const { status, body } = await builder();
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), [
    'AttributeMetadata',
    'AttributeMetadataSerialized',
    'ChartDefinition',
    'OuterQuery',
    'Data',
    'DataJson',
    'EntityMetadata',
    'EntityMetadataSerialized',
    'EntityPermissionDenied',
    'EntityPermissionsEnabled',
    'Id',
    'Query',
    'FetchXml',
    'ResourceManagerStringOverrides',
    'ResourceManagerStringOverridesSerialized',
    'ViewDefinition',
  ]);
  assert.equal(
    body.FetchXml,
    '<fetch mapping="logical" aggregate="true">\r\n  <entity name="x_item">\r\n    <attribute name="x_amount" alias="aggregate_column" aggregate="sum" />\r\n    <attribute name="x_category" alias="groupby_column" groupby="true" />\r\n    <filter type="and">\r\n      <condition attribute="statecode" operator="eq" value="0" />\r\n    </filter>\r\n  </entity>\r\n</fetch>',
  );
  assert.equal(
    body.OuterQuery.Query,
    '<fetch mapping="logical" aggregate="true">\r\n  <entity name="x_item">\r\n    <attribute name="x_amount" alias="aggregate_column" aggregate="sum" />\r\n    <attribute name="x_category" alias="groupby_column" groupby="true" />\r\n  </entity>\r\n</fetch>',
  );
  assert.ok(body.DataJson.startsWith('for(;;);'));
  const rows = JSON.parse(body.DataJson.slice('for(;;);'.length));
  const typeCode = String(body.EntityMetadata[0].ObjectTypeCode);
  assert.deepEqual(
    rows.toSorted((a, b) => a.groupby_column.localeCompare(b.groupby_column)),
    [
      ['Alpha', 30],
      ['Beta', 13],
      ['Gamma', 3],
    ].map(([group, sum]) => ({
      RowId: '{00000000-0000-0000-0000-000000000000}',
      RowType: typeCode,
      aggregate_column: sum.toFixed(2),
      aggregate_column_Value: sum,
      groupby_column: group,
      groupby_column_Value: group,
    })),
    'the inactive row is outside the view filter',
  );
  assert.equal(body.Data.length, 3);
  assert.deepEqual(body.Data[0].Attributes[0].Value.AttributeLogicalName, 'x_amount');
  assert.equal(body.EntityPermissionDenied, false);
  assert.equal(body.EntityPermissionsEnabled, true);
  assert.match(body.Id, /^[0-9a-f]{32}$/);
  assert.deepEqual(
    body.AttributeMetadata.map((item) => [item.logicalname, item.entitylogicalname, item.type.Value, item.displayname]),
    [
      ['x_amount', 'x_item', 'IntegerType', 'Amount'],
      ['x_category', 'x_item', 'StringType', 'Category'],
    ],
  );
  const primary = body.ChartDefinition.PrimaryEntityMetadata;
  assert.deepEqual(
    body.AttributeMetadata.map((item) => item.id.rawguid),
    ['x_amount', 'x_category'].map((name) => primary.Attributes.find((item) => item.LogicalName === name).MetadataId),
  );
  assert.equal(body.EntityMetadata[0].Id, primary.MetadataId);
  assert.equal(body.AttributeMetadataSerialized, JSON.stringify(body.AttributeMetadata));
  assert.equal(body.EntityMetadataSerialized, JSON.stringify(body.EntityMetadata));
  assert.equal(body.ResourceManagerStringOverrides.Chart_NoData_Message, 'No data available.');
  const definition = body.ChartDefinition;
  assert.equal(definition.Id, CHART);
  assert.equal(definition.Name, 'Invented items by category');
  assert.equal(definition.Description, 'Invented sum by category');
  assert.equal(definition.PrimaryEntityTypeCode, 'x_item');
  assert.equal(definition.DataDescriptionXml, DATA_DESCRIPTION);
  assert.equal(definition.PresentationDescriptionXml, PRESENTATION);
  assert.equal(definition.PrimaryEntityMetadata.LogicalName, 'x_item');
  assert.ok(definition.PrimaryEntityMetadata.Attributes.some((item) => item.LogicalName === 'x_amount'));
  assert.deepEqual(definition.DataDescription.CategoryCollection, [
    { Alias: null, MeasureCollections: [{ Measures: [{ Alias: 'aggregate_column' }] }] },
  ]);
  const query = definition.Fetch;
  assert.deepEqual(body.Query, query);
  assert.deepEqual(definition.DataDescription.FetchCollection, [query]);
  assert.deepEqual([query.Aggregate, query.NoLock, query.MappingType, query.Entity.Name], [true, true, 0, 'x_item']);
  assert.deepEqual(
    query.Entity.Attributes.map((item) => [item.Name, item.Alias, item.Aggregate, item.GroupBy]),
    [
      ['x_amount', 'aggregate_column', 2, null],
      ['x_category', 'groupby_column', null, true],
    ],
  );
  assert.deepEqual(query.Entity.Filters[0].Conditions[0].Attribute, 'statecode');
  assert.deepEqual([query.Entity.Filters[0].Type, query.Entity.Filters[0].Conditions[0].Operator], [0, 0]);
  const view = body.ViewDefinition;
  assert.equal(
    view.FetchXml,
    `<fetch version="1.0" mapping="logical" savedqueryid="${VIEW}"><entity name="x_item"><attribute name="x_itemid" /><attribute name="x_name" /><order attribute="x_name" descending="false" /><filter type="and"><condition attribute="statecode" operator="eq" value="0" /></filter></entity></fetch>`,
  );
  assert.deepEqual([view.Id, view.Name, view.ReturnedTypeCode], [VIEW, 'Active invented items', 'x_item']);
  assert.match(view.LayoutXml, /^<grid name="resultset"/);
  assert.deepEqual([view.Fetch.Version, view.Fetch.NoLock, view.Fetch.Entity.Orders[0].Direction], ['1.0', null, 0]);
});

test('get-chart-builder refuses the chart without a table permission as the hosted service does', async (t) => {
  const { builder } = await chartSite(t, { permissions: [] });
  const { status, body } = await builder();
  assert.equal(status, 200);
  assert.deepEqual(body, { ChartDefinition: '', EntityPermissionDenied: true });
});

const groupBy = (name, more = '') =>
  DATA_DESCRIPTION.replace(
    '<attribute groupby="true" alias="groupby_column" name="x_category" />',
    `<attribute groupby="true" alias="groupby_column" name="${name}"${more} />`,
  );
const labels = (...texts) =>
  `<labels>${texts.map(([lcid, text]) => `<label description="${text}" languagecode="${lcid}"/>`).join('')}</labels>`;
const option = (value, ...texts) => `<option value="${value}">${labels(...texts)}</option>`;
const optionColumn = (name, type, options) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><Type>${type}</Type><optionset Name="x_item_${name}"><OptionSetType>${type}</OptionSetType><options>${options.join('')}</options></optionset></attribute>`;
const LANGUAGES = {
  'portal/websitelanguage.yml':
    '- adx_websitelanguageid: lang-en\n  adx_name: English\n- adx_websitelanguageid: lang-de\n  adx_name: German - Germany',
};
const GERMAN = { cookie: 'ContextLanguageCode=de-DE' };
// The groups of an answer as [text, value], in the order of their values, from DataJson and from Data.
const groups = ({ DataJson, Data }) => {
  const rows = JSON.parse(DataJson.slice('for(;;);'.length));
  const shown = rows.map((row) => [row.groupby_column, row.groupby_column_Value]);
  const records = Data.map((row) => row.FormattedValues.find((item) => item.Key === 'groupby_column')?.Value);
  assert.deepEqual(
    records,
    shown.map(([text, value]) => (text === String(value) ? undefined : text)),
    'Data shows the same labels, and none for a plain value',
  );
  return shown.sort(([, a], [, b]) => String(a).localeCompare(String(b)));
};

// @test-kind unproven: the text of a grouped choice, Yes/No and lookup column is not captured; it is expected to be the label or name that every formatted value shows
test('a chart group of a choice or Yes/No column shows its label in the language of the site', async (t) => {
  const columns =
    optionColumn('x_phase', 'picklist', [
      option(1, [1033, 'Open'], [1031, 'Offen']),
      option(2, [1033, 'Repaired'], [1031, 'Repariert']),
    ]) +
    optionColumn('x_urgent', 'bit', [
      option(0, [1033, 'Calm'], [1031, 'Ruhig']),
      option(1, [1033, 'Urgent'], [1031, 'Dringend']),
    ]);
  const rows = [
    { x_itemid: id(1), x_name: 'one', x_amount: 1, statecode: 0, x_phase: 1, x_urgent: true },
    { x_itemid: id(2), x_name: 'two', x_amount: 2, statecode: 0, x_phase: 2, x_urgent: false },
    { x_itemid: id(3), x_name: 'three', x_amount: 3, statecode: 0, x_phase: 9, x_urgent: false },
  ];
  const site = { permissions: READ, columns, rows, files: LANGUAGES };
  const choice = await chartSite(t, { ...site, data: groupBy('x_phase') });
  // A value without a label keeps the value as its text.
  assert.deepEqual(groups((await choice.builder()).body), [
    ['Open', 1],
    ['Repaired', 2],
    ['9', 9],
  ]);
  assert.deepEqual(groups((await choice.builder(GERMAN)).body), [
    ['Offen', 1],
    ['Repariert', 2],
    ['9', 9],
  ]);
  const yesNo = await chartSite(t, { ...site, data: groupBy('x_urgent') });
  assert.deepEqual(
    groups((await yesNo.builder(GERMAN)).body).map(([text]) => text),
    ['Ruhig', 'Dringend'],
  );
});

// @test-kind security: a chart names a row only as an ordinary read of the chart's table names it to this visitor
test('a chart group of a lookup column shows the name of its row, read with the rights of the visitor', async (t) => {
  const columns = '<attribute PhysicalName="x_parent"><Name>x_parent</Name><Type>lookup</Type></attribute>';
  const parent = { id: id(9), logical_name: 'x_item', name: 'Invented parent' };
  const rows = [
    { x_itemid: id(1), x_name: 'one', x_amount: 1, statecode: 0, x_parent: parent },
    { x_itemid: id(2), x_name: 'two', x_amount: 2, statecode: 0, x_parent: parent },
  ];
  const { builder } = await chartSite(t, { permissions: READ, columns, rows, data: groupBy('x_parent') });
  assert.deepEqual(groups((await builder()).body), [['Invented parent', id(9)]]);
});

// @test-kind contract: a chart that leaves out a part of its view says so, and never fails for it
test('a chart over a view with linked tables warns that it can count rows outside the view', async (t) => {
  const columns = '<attribute PhysicalName="x_parent"><Name>x_parent</Name><Type>lookup</Type></attribute>';
  const link = (type) =>
    `<link-entity name="x_item" from="x_itemid" to="x_parent" alias="p" link-type="${type}"><attribute name="x_name"/></link-entity>`;
  const active = '<condition attribute="statecode" operator="eq" value="0"/>';
  const onLink = '<condition entityname="p" attribute="x_name" operator="eq" value="c"/>';
  const total = ({ body }) =>
    body.Data.reduce((sum, row) => sum + row.Attributes.find((item) => item.Key === 'aggregate_column').Value.Value, 0);
  const run = async (view) => {
    const { builder, findings } = await chartSite(t, { permissions: READ, columns, view });
    await builder();
    const answer = await builder();
    assert.equal(answer.status, 200);
    return { answer, sum: total(answer), findings: await findings() };
  };
  const inner = await run(`<filter type="and">${active}</filter>${link('inner')}`);
  assert.equal(inner.sum, 46);
  assert.equal(inner.findings.length, 1);
  assert.match(inner.findings[0], /'Invented items by category'.*'Active invented items'.*can count rows outside/);

  // A condition on the linked table leaves an "and"; an "or" that holds one can hold for every row, so it leaves whole.
  const both = await run(`${link('outer')}<filter type="and">${active}${onLink}</filter>`);
  assert.equal(both.sum, 46);
  assert.doesNotMatch(both.answer.body.FetchXml, /entityname/);
  assert.match(both.answer.body.FetchXml, /attribute="statecode"/);
  assert.equal(both.findings.length, 1);
  const either = await run(
    `${link('outer')}<filter type="and">${active}<filter type="or"><condition attribute="x_amount" operator="eq" value="1"/>${onLink}</filter></filter>`,
  );
  assert.equal(either.sum, 46);
  assert.doesNotMatch(either.answer.body.FetchXml, /x_amount" operator/);

  // An outer link that only adds columns leaves out no condition.
  assert.deepEqual((await run(`<filter type="and">${active}</filter>${link('outer')}`)).findings, []);
});
