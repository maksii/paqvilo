// @test-kind contract: a Solution source with a manifest is listed as solution, publisher and solutioncomponent rows, shaped as ImportSolution records them, so solution-centric clients (Power Platform ToolBox tools) see the loaded organization's solutions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSimulator } from '../server.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { descendants, parseSolutionXml } from '../lib/solution-xml.mjs';
import { scanSolutionSources } from '../lib/solution-schema.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { findDanglingLookups } from '../fixtures.mjs';

const MANIFEST = `<ImportExportXml><SolutionManifest><UniqueName>InventedTools</UniqueName>
<LocalizedNames><LocalizedName description="Invented tools" languagecode="1033" /></LocalizedNames>
<Version>2.1.0.0</Version><Managed>0</Managed>
<Publisher><UniqueName>InventedPublisher</UniqueName>
<LocalizedNames><LocalizedName description="Invented publisher" languagecode="1033" /></LocalizedNames>
<CustomizationPrefix>x</CustomizationPrefix><CustomizationOptionValuePrefix>12345</CustomizationOptionValuePrefix></Publisher>
<RootComponents><RootComponent type="1" schemaName="x_item" behavior="0" /><RootComponent type="1" schemaName="x_missing" behavior="0" /></RootComponents>
</SolutionManifest></ImportExportXml>`;
const ENTITY =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>';

async function sources(t, files) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-source-solutions-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const roots = [];
  for (const [folder, entries] of Object.entries(files)) {
    roots.push(path.join(root, folder));
    for (const [relative, content] of Object.entries(entries)) {
      const file = path.join(root, folder, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
  }
  return { root, roots };
}

async function start(t, { root, roots, portal }, { persist = false } = {}) {
  const sim = await createSimulator({
    ...(portal ? { sourceDir: portal } : { runtime: { kind: 'dataverse-api' } }),
    solutionRoots: roots,
    stateFile: path.join(root, persist ? 'state.json' : 'must-not-be-written.json'),
    projectRoot: root,
    watch: false,
    ...(persist ? {} : { simulation: { level: 'dry-run' } }),
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  return { sim, ...(await clientOf(sim, ['System Administrator'])) };
}

// The requests of an application user with the given roles.
async function clientOf(sim, roles) {
  const status = await (await fetch(`${sim.url}/_sim/api/status`)).json();
  const registered = await (
    await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
      body: JSON.stringify({ displayName: 'Invented client', roles }),
    })
  ).json();
  const { origin, tenantId } = status.dataverse;
  const token = (
    await (
      await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: registered.appId,
          client_secret: registered.secret,
          scope: `${origin}/.default`,
        }),
      })
    ).json()
  ).access_token;
  const call = async (method, query, body, headers) => {
    const response = await fetch(`${origin}/api/data/v9.2/${query}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null };
  };
  const get = async (query) => {
    const response = await call('GET', query);
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  return { get, call, origin };
}

test('a Solution source is listed with its publisher and root tables, under stable ids', async (t) => {
  const files = { solution: { 'Other/Solution.xml': MANIFEST, 'Entities/x_item/Entity.xml': ENTITY } };
  const fixture = await sources(t, files);
  const { sim, get } = await start(t, fixture);

  const listed = await get(
    "solutions?$select=uniquename,friendlyname,version,ismanaged,isvisible&$filter=isvisible eq true and uniquename eq 'InventedTools'&$expand=publisherid($select=uniquename,friendlyname,customizationprefix,customizationoptionvalueprefix)",
  );
  assert.equal(listed.value.length, 1);
  const [solution] = listed.value;
  assert.deepEqual(
    {
      friendlyname: solution.friendlyname,
      version: solution.version,
      ismanaged: solution.ismanaged,
      isvisible: solution.isvisible,
    },
    { friendlyname: 'Invented tools', version: '2.1.0.0', ismanaged: false, isvisible: true },
  );
  assert.deepEqual(
    {
      uniquename: solution.publisherid.uniquename,
      friendlyname: solution.publisherid.friendlyname,
      customizationprefix: solution.publisherid.customizationprefix,
      customizationoptionvalueprefix: solution.publisherid.customizationoptionvalueprefix,
    },
    {
      uniquename: 'InventedPublisher',
      friendlyname: 'Invented publisher',
      customizationprefix: 'x',
      customizationoptionvalueprefix: 12345,
    },
  );

  // The root table is a component whose objectid is the table's MetadataId; a root component the source lacks is not.
  const components = await get(
    `solutioncomponents?$select=objectid,componenttype&$filter=_solutionid_value eq ${solution.solutionid}`,
  );
  const table = await get("EntityDefinitions(LogicalName='x_item')?$select=MetadataId");
  assert.deepEqual(
    components.value.map((row) => [row.componenttype, row.objectid]),
    [[1, table.MetadataId]],
  );

  // A second runtime over the same sources lists the same rows.
  await sim.close();
  const again = await start(t, fixture);
  const relisted = await again.get("solutions?$select=solutionid&$filter=uniquename eq 'InventedTools'");
  assert.equal(relisted.value[0].solutionid, solution.solutionid);
  const publishers = await again.get("publishers?$select=publisherid&$filter=uniquename eq 'InventedPublisher'");
  assert.equal(publishers.value.length, 1);
});

test('a folder without a Solution manifest adds no solution row', async (t) => {
  const fixture = await sources(t, { loose: { 'Entities/x_item/Entity.xml': ENTITY } });
  const { get } = await start(t, fixture);
  const listed = await get('solutions?$select=uniquename&$filter=isvisible eq true');
  assert.deepEqual(listed.value, []);
});

// ---- Export and restart

const text = (name, extra = '') =>
  `<attribute PhysicalName="${name}"><Type>nvarchar</Type><Name>${name.toLowerCase()}</Name><LogicalName>${name.toLowerCase()}</LogicalName><MaxLength>100</MaxLength><IsCustomField>1</IsCustomField>${extra}</attribute>`;
const system = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name.toLowerCase()}</Name><LogicalName>${name.toLowerCase()}</LogicalName><IsCustomField>0</IsCustomField>${extra}</attribute>`;
const custom = (name, type, extra = '') => system(name, type, extra).replace('<IsCustomField>0', '<IsCustomField>1');
const labels = (tag, value) => `<${tag}s><${tag} description="${value}" languagecode="1033" /></${tag}s>`;
const entity = (name, attributes, keys = '') =>
  `<Entity><Name LocalizedName="${name}" OriginalName="${name}">${name}</Name><EntityInfo><entity Name="${name}">${labels('LocalizedName', name)}<attributes>${system(`${name}id`, 'primarykey')}${text(`${name}_name`.replace(/^xx_(\w+)_name$/, 'xx_name'), '<DisplayMask>PrimaryName|ValidForForm</DisplayMask>')}${system('OwnerId', 'owner')}${attributes}</attributes><EntityKeys>${keys}</EntityKeys><EntitySetName>${name}s</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask></entity></EntityInfo></Entity>`;
const relationship = (name, referenced, attribute) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>xx_line</ReferencingEntityName><ReferencedEntityName>${referenced}</ReferencedEntityName><ReferencingAttributeName>${attribute}</ReferencingAttributeName><EntityRelationshipRoles><EntityRelationshipRole><NavigationPropertyName>${attribute}_${referenced}</NavigationPropertyName><RelationshipRoleType>1</RelationshipRoleType></EntityRelationshipRole><EntityRelationshipRole><NavigationPropertyName>${name}</NavigationPropertyName><RelationshipRoleType>0</RelationshipRoleType></EntityRelationshipRole></EntityRelationshipRoles></EntityRelationship>`;
const options = (tag, ...items) =>
  `<${tag}s>${items.map(([value, name, attrs = '']) => `<${tag} value="${value}"${attrs}>${labels('label', name)}</${tag}>`).join('')}</${tag}s>`;
const FORM = '11111111-1111-4111-8111-1111111111f1';
const VIEW = '11111111-1111-4111-8111-1111111111f2';
const manifest = ({
  version = '1.0.0.0',
  managed = 0,
  name = 'Invented orders',
  roots = ['xx_order', 'xx_line'],
} = {}) =>
  `<ImportExportXml><SolutionManifest><UniqueName>InventedOrders</UniqueName>${labels('LocalizedName', name)}<Version>${version}</Version><Managed>${managed}</Managed>
<Publisher><UniqueName>InventedPublisher</UniqueName>${labels('LocalizedName', 'Invented publisher')}<CustomizationPrefix>xx</CustomizationPrefix><CustomizationOptionValuePrefix>12345</CustomizationOptionValuePrefix></Publisher>
<RootComponents>${roots.map((root) => `<RootComponent type="1" schemaName="${root}" behavior="0" />`).join('')}<RootComponent type="9" schemaName="xx_color" behavior="0" /></RootComponents></SolutionManifest></ImportExportXml>`;

// Two tables with the shapes a Dataverse export writes: platform columns and relationships, a lookup with two tables, a global
// and a local choice, a multiple-line text, a formula, an alternate key, a form and a view.
const ORDERS = {
  'Other/Solution.xml': manifest(),
  'Other/Customizations.xml':
    '<ImportExportXml><Entities /><EntityRelationships /><optionsets /><Languages><Language>1033</Language></Languages></ImportExportXml>',
  'Entities/xx_order/Entity.xml': entity(
    'xx_order',
    [
      text('xx_Code'),
      custom('xx_Note', 'ntext', '<MaxLength>2000</MaxLength>'),
      custom('EntityImage', 'image'),
      custom('xx_Color', 'picklist', '<OptionSetName>xx_color</OptionSetName>'),
      custom(
        'xx_Level',
        'picklist',
        `<optionset Name="xx_level"><OptionSetType>picklist</OptionSetType><IsGlobal>0</IsGlobal>${options('option', [1, 'Low'], [2, 'High'])}</optionset>`,
      ),
      text(
        'xx_Title',
        '<SourceType>3</SourceType><FormulaDefinitionFileName>/Formulas/xx_order-FormulaDefinitions.yaml</FormulaDefinitionFileName>',
      ),
    ].join(''),
    '<EntityKey><Name>xx_CodeKey</Name><LogicalName>xx_codekey</LogicalName><EntityKeyAttributes><AttributeName>xx_code</AttributeName></EntityKeyAttributes></EntityKey>',
  ),
  'Entities/xx_order/Formulas/xx_order-FormulaDefinitions.yaml': 'xx_title: =Concatenate(xx_name, "!")\n',
  [`Entities/xx_order/FormXml/main/{${FORM}}.xml`]: `<forms><systemform><formid>{${FORM}}</formid><form><tabs /></form>${labels('LocalizedName', 'Order form')}</systemform></forms>`,
  [`Entities/xx_order/SavedQueries/{${VIEW}}.xml`]: `<savedqueries><savedquery><savedqueryid>{${VIEW}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="xx_order"><attribute name="xx_name" /></entity></fetch></fetchxml><layoutxml><grid name="resultset"><row name="result" id="xx_orderid"><cell name="xx_name" width="100" /></row></grid></layoutxml>${labels('LocalizedName', 'Orders')}</savedquery></savedqueries>`,
  'Entities/xx_order/Visualizations/{11111111-1111-4111-8111-1111111111f4}.xml':
    '<visualization><savedqueryvisualizationid>{11111111-1111-4111-8111-1111111111f4}</savedqueryvisualizationid><name>Orders by color</name><primaryentitytypecode>xx_order</primaryentitytypecode></visualization>',
  'Entities/xx_line/Entity.xml': entity('xx_line', custom('xx_SourceId', 'lookup') + custom('xx_OrderId', 'lookup')),
  'OptionSets/xx_color.xml': `<optionset Name="xx_color"><OptionSetType>picklist</OptionSetType><IsGlobal>1</IsGlobal>${options('option', [5, 'Red'])}</optionset>`,
  'WebResources/xx_settings.xml': '<!DOCTYPE settings><settings/>',
  'WebResources/xx_settings.xml.data.xml':
    '<WebResource><WebResourceId>{11111111-1111-4111-8111-1111111111f3}</WebResourceId><Name>xx_settings.xml</Name><WebResourceType>4</WebResourceType><FileName>/WebResources/xx_settingsxml1111</FileName></WebResource>',
  'Other/Relationships.xml': '<EntityRelationships><EntityRelationship Name="xx_order_line" /></EntityRelationships>',
  'Other/Relationships/xx_order.xml': `<EntityRelationships>${relationship('xx_order_line', 'xx_order', 'xx_orderid')}${relationship('xx_order_source', 'xx_order', 'xx_sourceid')}</EntityRelationships>`,
  'Other/Relationships/account.xml': `<EntityRelationships>${relationship('xx_account_source', 'account', 'xx_sourceid')}${relationship('xx_line_owner', 'owner', 'ownerid')}</EntityRelationships>`,
};

async function exportOf({ call }, name = 'InventedOrders', managed = false) {
  const exported = await call('POST', 'ExportSolution', { SolutionName: name, Managed: managed });
  assert.equal(exported.status, 200, exported.text);
  return exported.json.ExportSolutionFile;
}
// ImportSolution declares ImportJobId Nullable="false" as well; the service refuses a body without it (0x80048d19, "One or
// more parameters of the operation ... are missing from the request payload").
const importInto = ({ call }, file) =>
  call('POST', 'ImportSolution', {
    CustomizationFile: file,
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: false,
    ImportJobId: randomUUID(),
  });
async function emptyOrganization(t) {
  return start(t, await sources(t, {}), { persist: true });
}
const localized = (Label) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.Label',
  LocalizedLabels: [{ '@odata.type': 'Microsoft.Dynamics.CRM.LocalizedLabel', Label, LanguageCode: 1033 }],
});
const optionsOf = async ({ get }, table, column, type) =>
  (
    await get(
      `EntityDefinitions(LogicalName='${table}')/Attributes(LogicalName='${column}')/Microsoft.Dynamics.CRM.${type}AttributeMetadata?$expand=OptionSet`,
    )
  ).OptionSet.Options.map((option) => [option.Value, option.Label.UserLocalizedLabel.Label]);

// What a maker sees of the two tables.
async function definitionOf(organization) {
  const { get } = organization;
  const out = {};
  for (const table of ['xx_order', 'xx_line']) {
    const found = await get(
      `EntityDefinitions(LogicalName='${table}')?$select=LogicalName,EntitySetName,OwnershipType,PrimaryNameAttribute&$expand=Attributes($select=LogicalName,AttributeType),Keys($select=LogicalName,KeyAttributes),ManyToOneRelationships($select=SchemaName,ReferencedEntity,ReferencingAttribute)`,
    );
    const ours = (name) => /^(?:xx_|entityimage$)/.test(name);
    out[table] = {
      set: found.EntitySetName,
      ownership: found.OwnershipType,
      name: found.PrimaryNameAttribute,
      columns: found.Attributes.filter((column) => ours(column.LogicalName))
        .map((column) => `${column.LogicalName} ${column.AttributeType}`)
        .sort(),
      keys: found.Keys.map((key) => [key.LogicalName, key.KeyAttributes]),
      relationships: found.ManyToOneRelationships.filter(
        (rel) => ours(rel.SchemaName) && ours(rel.ReferencingAttribute),
      )
        .map((rel) => `${rel.SchemaName} ${rel.ReferencingAttribute} ${rel.ReferencedEntity}`)
        .sort(),
    };
  }
  out.formula = (
    await get("EntityDefinitions(LogicalName='xx_order')/Attributes(LogicalName='xx_title')")
  ).FormulaDefinition;
  out.level = await optionsOf(organization, 'xx_order', 'xx_level', 'Picklist');
  out.color = await optionsOf(organization, 'xx_order', 'xx_color', 'Picklist');
  out.form = (await get(`systemforms(${FORM})?$select=name,objecttypecode`)).name;
  out.view = (await get(`savedqueries(${VIEW})?$select=name`)).name;
  return out;
}

test('a solution loaded from a source exports completely: its import into an empty organization reproduces the tables', async (t) => {
  const source = await start(t, await sources(t, { solution: ORDERS }), { persist: true });
  const expected = await definitionOf(source);
  assert.deepEqual(expected.xx_order.keys, [['xx_codekey', ['xx_code']]]);
  assert.deepEqual(expected.xx_line.relationships, [
    'xx_account_source xx_sourceid account',
    'xx_order_line xx_orderid xx_order',
    'xx_order_source xx_sourceid xx_order',
  ]);
  const file = await exportOf(source);
  const entries = readSolutionAssetEntries(Buffer.from(file, 'base64'));
  const content = entries.find((entry) => entry.name === 'WebResources/xx_settingsxml1111');
  assert.equal(content.data.toString(), ORDERS['WebResources/xx_settings.xml']);
  const customizations = entries.find((entry) => entry.name === 'customizations.xml').data.toString();
  assert.match(customizations, /<Visualizations><visualization><savedqueryvisualizationid>/);
  const target = await emptyOrganization(t);
  const imported = await importInto(target, file);
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await definitionOf(target), expected);
  const { fields } = target.sim.store.state.mappings.xx_line;
  assert.equal(fields.xx_sourceid.targets.length, 2);
  assert.equal(fields.xx_sourceid.dataverseType, 'lookup', 'two targets make no customer column');

  // The exported file loads as a source of its own (a zip), and exports the same tables again.
  const zip = await sources(t, {});
  zip.roots = [path.join(zip.root, 'orders.zip')];
  await fs.writeFile(zip.roots[0], Buffer.from(file, 'base64'));
  const again = await start(t, zip, { persist: true });
  const second = await emptyOrganization(t);
  const reimported = await importInto(second, await exportOf(again));
  assert.equal(reimported.status, 204, reimported.text);
  assert.deepEqual(await definitionOf(second), expected);
});

test('a web resource of a solution is visible and reads the content of its file, until it is changed', async (t) => {
  const id = '11111111-1111-4111-8111-1111111111f5';
  const base64 = (text) => Buffer.from(text).toString('base64');
  const solution = {
    ...ORDERS,
    'WebResources/xx_/scripts/hello.js': 'hello();',
    'WebResources/xx_/scripts/hello.js.data.xml': `<WebResource><WebResourceId>{${id}}</WebResourceId><Name>xx_/scripts/hello.js</Name><WebResourceType>3</WebResourceType><IsCustomizable>0</IsCustomizable><IsHidden>0</IsHidden><FileName>/WebResources/xx_scriptshellojs${id.toUpperCase()}</FileName></WebResource>`,
  };
  const source = await start(t, await sources(t, { solution }), { persist: true });
  const target = await emptyOrganization(t);
  assert.equal((await importInto(target, await exportOf(source))).status, 204);
  for (const { get, call } of [source, target]) {
    const read = async () => (await get(`webresourceset(${id})?$select=content,iscustomizable,componentstate`)) ?? {};
    const row = await read();
    assert.deepEqual([row.content, row.iscustomizable.Value, row.componentstate], [base64('hello();'), false, 0]);
    const listed = await get('webresourceset?$select=name&$filter=ishidden/Value eq false');
    const found = listed.value.find((item) => item.webresourceid === id);
    assert.deepEqual([found?.name, 'content' in found], ['xx_/scripts/hello.js', false]);
    const changed = await call('PATCH', `webresourceset(${id})`, { content: base64('changed();') });
    assert.equal(changed.status, 204, changed.text);
    assert.equal((await read()).content, base64('changed();'));
  }
});

test('the export of a source solution carries the changes made since, and a removed table stays removed', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  let source = await start(t, fixture, { persist: true });
  const send = async (method, query, body) => {
    const response = await source.call(method, query, body);
    assert.ok([200, 204].includes(response.status), `${query}: ${response.text}`);
  };
  await send('POST', 'InsertOptionValue', {
    EntityLogicalName: 'xx_order',
    AttributeLogicalName: 'xx_level',
    Value: 3,
    Label: localized('Top'),
  });
  await send('POST', "EntityDefinitions(LogicalName='xx_order')/Attributes", {
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
    SchemaName: 'xx_Extra',
    DisplayName: localized('Extra'),
    RequiredLevel: { Value: 'None' },
    MaxLength: 50,
    FormatName: { Value: 'Text' },
  });
  await send('PATCH', `savedqueries(${VIEW})`, { name: 'All orders' });
  await send('POST', 'PublishAllXml', {}); // the export has the published name (recorded 2026-12-24, two runs)
  const expected = await definitionOf(source);
  assert.deepEqual(expected.level, [
    [1, 'Low'],
    [2, 'High'],
    [3, 'Top'],
  ]);
  const target = await emptyOrganization(t);
  const imported = await importInto(target, await exportOf(source));
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await definitionOf(target), expected);

  const line = await source.get("EntityDefinitions(LogicalName='xx_line')?$select=MetadataId");
  await send('POST', 'RemoveSolutionComponent', {
    SolutionComponent: {
      '@odata.type': 'Microsoft.Dynamics.CRM.solutioncomponent',
      solutioncomponentid: line.MetadataId,
    },
    ComponentType: 1,
    SolutionUniqueName: 'InventedOrders',
  });
  const exportedTables = async () => {
    const entries = readSolutionAssetEntries(Buffer.from(await exportOf(source), 'base64'));
    const xml = entries.find((entry) => entry.name === 'customizations.xml').data.toString();
    return [...xml.matchAll(/<entity Name="(\w+)"/g)].map((match) => match[1]);
  };
  assert.deepEqual(await exportedTables(), ['xx_order']);
  await source.sim.close();
  source = await start(t, fixture, { persist: true });
  assert.deepEqual(await exportedTables(), ['xx_order']);
});

test('a solution made through the API exports the source tables added to it completely', async (t) => {
  const source = await start(t, await sources(t, { solution: ORDERS }), { persist: true });
  const publisher = (await source.get('publishers?$select=publisherid')).value[0];
  const created = await source.call('POST', 'solutions', {
    uniquename: 'Mine',
    friendlyname: 'Mine',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${publisher.publisherid})`,
  });
  assert.equal(created.status, 204, created.text);
  for (const table of ['xx_order', 'xx_line']) {
    const { MetadataId } = await source.get(`EntityDefinitions(LogicalName='${table}')?$select=MetadataId`);
    const added = await source.call('POST', 'AddSolutionComponent', {
      ComponentId: MetadataId,
      ComponentType: 1,
      SolutionUniqueName: 'Mine',
      AddRequiredComponents: false,
    });
    assert.equal(added.status, 200, added.text);
  }
  const target = await emptyOrganization(t);
  const imported = await importInto(target, await exportOf(source, 'Mine'));
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await definitionOf(target), await definitionOf(source));
});

test('the options of a global choice that only a source or the standard catalogue declares can be changed, kept and exported', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  let source = await start(t, fixture, { persist: true });
  const PRIORITY = 'activitypointer_deliveryprioritycode';
  const act = async (name, body, status = 204) => {
    const response = await source.call('POST', name, body);
    assert.equal(response.status, status, response.text);
    return response.json;
  };
  const color = { OptionSetName: 'xx_color' };
  await act('InsertOptionValue', { ...color, Value: 6, Label: localized('Blue') }, 200);
  await act('InsertOptionValue', { ...color, Value: 7, Label: localized('Green'), Color: '#00ff00' }, 200);
  await act('UpdateOptionValue', { ...color, Value: 5, Label: localized('Crimson'), MergeLabels: false });
  await act('DeleteOptionValue', { ...color, Value: 6 });
  await act('OrderOption', { ...color, Values: [7, 5] });
  await act('InsertOptionValue', { OptionSetName: PRIORITY, Value: 9, Label: localized('Urgent') }, 200);
  await act('UpdateOptionValue', { OptionSetName: PRIORITY, Value: 0, Label: localized('Slow'), MergeLabels: false });
  // The column takes the new option, and the option stays while a row holds it.
  assert.equal((await source.call('POST', 'xx_orders', { xx_name: 'One', xx_color: 7 })).status, 204);
  assert.equal((await source.call('POST', 'xx_orders', { xx_name: 'Two', xx_color: 6 })).status, 400);
  await act('DeleteOptionValue', { ...color, Value: 7 }, 400);
  const LABEL = 'OData.Community.Display.V1.FormattedValue';
  const annotated = { prefer: `odata.include-annotations="${LABEL}"` };
  const rows = await source.call('GET', 'xx_orders?$select=xx_color', undefined, annotated);
  assert.equal(rows.json.value[0][`xx_color@${LABEL}`], 'Green');

  const choices = async (organization) => {
    const listed = (set) =>
      set.Options.map((option) => [option.Value, option.Label.UserLocalizedLabel.Label, option.Color]);
    const out = {};
    for (const name of ['xx_color', PRIORITY])
      out[name] = listed(await organization.get(`GlobalOptionSetDefinitions(Name='${name}')`));
    out.email = await optionsOf(organization, 'email', 'deliveryprioritycode', 'Picklist');
    return out;
  };
  const expected = {
    xx_color: [
      [7, 'Green', '#00ff00'],
      [5, 'Crimson', null],
    ],
    [PRIORITY]: [
      [0, 'Slow', null],
      [1, 'Normal', null],
      [2, 'High', null],
      [9, 'Urgent', null],
    ],
    email: [
      [0, 'Slow'],
      [1, 'Normal'],
      [2, 'High'],
      [9, 'Urgent'],
    ],
  };
  assert.deepEqual(await choices(source), expected);
  await source.sim.close();
  source = await start(t, fixture, { persist: true });
  assert.deepEqual(await choices(source), expected);
  assert.deepEqual(await optionsOf(source, 'xx_order', 'xx_color', 'Picklist'), [
    [7, 'Green'],
    [5, 'Crimson'],
  ]);

  const publisher = (await source.get('publishers?$select=publisherid')).value[0];
  await act(
    'solutions',
    {
      uniquename: 'Mine',
      friendlyname: 'Mine',
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${publisher.publisherid})`,
    },
    204,
  );
  for (const name of ['xx_color', PRIORITY]) {
    const { MetadataId } = await source.get(`GlobalOptionSetDefinitions(Name='${name}')?$select=MetadataId`);
    const component = { ComponentId: MetadataId, ComponentType: 9, SolutionUniqueName: 'Mine' };
    await act('AddSolutionComponent', { ...component, AddRequiredComponents: false }, 200);
  }
  const alone = await emptyOrganization(t);
  const imported = await importInto(alone, await exportOf(source, 'Mine'));
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await choices(alone), expected);
  // The source solution exports the choice as it is now.
  const whole = await emptyOrganization(t);
  assert.equal((await importInto(whole, await exportOf(source))).status, 204);
  assert.deepEqual((await choices(whole)).xx_color, expected.xx_color);
});

test('a global choice that only a source declares can be added to a solution on its own, unchanged', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  let source = await start(t, fixture, { persist: true });
  const publisher = (await source.get('publishers?$select=publisherid')).value[0];
  await source.call('POST', 'solutions', {
    uniquename: 'Mine',
    friendlyname: 'Mine',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${publisher.publisherid})`,
  });
  const { MetadataId } = await source.get("GlobalOptionSetDefinitions(Name='xx_color')?$select=MetadataId");
  const added = await source.call('POST', 'AddSolutionComponent', {
    ComponentId: MetadataId,
    ComponentType: 9,
    SolutionUniqueName: 'Mine',
    AddRequiredComponents: false,
  });
  assert.equal(added.status, 200, added.text);
  // Adding it copies nothing: the source still defines the choice.
  await source.sim.close();
  const file = path.join(fixture.roots[0], 'OptionSets/xx_color.xml');
  await fs.writeFile(file, ORDERS['OptionSets/xx_color.xml'].replaceAll('Red', 'Rouge'));
  source = await start(t, fixture, { persist: true });
  const target = await emptyOrganization(t);
  const imported = await importInto(target, await exportOf(source, 'Mine'));
  assert.equal(imported.status, 204, imported.text);
  const { Options } = await target.get("GlobalOptionSetDefinitions(Name='xx_color')");
  assert.deepEqual(
    Options.map((option) => [option.Value, option.Label.UserLocalizedLabel.Label]),
    [[5, 'Rouge']],
  );
});

// A managed solution that brings options ([value, label]) to global choices, and a choice column with its own list to a
// standard table.
const choicesFile = (version, choices, kinds) => {
  const picklist = (name, global, list) =>
    `<optionset Name="${name}"><OptionSetType>picklist</OptionSetType><IsGlobal>${global}</IsGlobal>${options('option', ...list)}</optionset>`;
  const kind = custom('xy_Kind', 'picklist', `<IsCustomizable>0</IsCustomizable>${picklist('xy_kind', 0, kinds)}`);
  const table = `<Entity><Name>Account</Name><EntityInfo><entity Name="Account"><attributes>${kind}</attributes></entity></EntityInfo></Entity>`;
  const solution = `<ImportExportXml><SolutionManifest><UniqueName>InventedChoices</UniqueName>${labels('LocalizedName', 'Invented choices')}<Version>${version}</Version><Managed>1</Managed><Publisher><UniqueName>InventedPublisher</UniqueName><CustomizationPrefix>xy</CustomizationPrefix></Publisher><RootComponents /></SolutionManifest></ImportExportXml>`;
  const sets = Object.entries(choices).map(([name, list]) => picklist(name, 1, list));
  const parts = {
    'solution.xml': solution,
    'customizations.xml': `<ImportExportXml><Entities>${table}</Entities><optionsets>${sets.join('')}</optionsets></ImportExportXml>`,
  };
  return zipOf(Object.entries(parts).map(([name, data]) => ({ name, data: Buffer.from(data) }))).toString('base64');
};

// Learn "Understand how managed solutions are merged" (an uninstall returns the options to their original state) and "Customize
// choices" (only an upgrade of the solution that added an option deletes it).
test('an update keeps the options a managed solution brought, an upgrade removes the ones it dropped and an uninstall takes them back', async (t) => {
  const PRIORITY = 'activitypointer_deliveryprioritycode';
  const fixture = await sources(t, { solution: ORDERS });
  let org = await start(t, fixture, { persist: true });
  const listed = async (name) =>
    (await org.get(`GlobalOptionSetDefinitions(Name='${name}')`)).Options.map((option) => [
      option.Value,
      option.Label.UserLocalizedLabel.Label,
    ]);
  const held = async () => ({
    color: await listed('xx_color'),
    column: (await optionsOf(org, 'xx_order', 'xx_color', 'Picklist')).length,
    priority: (await listed(PRIORITY)).map(([value]) => value),
    own: (await listed('xy_own')).map(([value]) => value),
    kind: (await optionsOf(org, 'account', 'xy_kind', 'Picklist')).map(([value]) => value).sort(),
  });
  const done = async (name, body, status = 204) => {
    const response = await org.call('POST', name, body);
    assert.equal(response.status, status, response.text);
    return response.json;
  };
  const original = { color: await listed('xx_color'), priority: await listed(PRIORITY) };
  const one = [1, 'One'];
  const scarlet = [5, 'Scarlet'];
  const blue = [6, 'Blue'];
  const bring = (version, choices, kinds) => importInto(org, choicesFile(version, choices, kinds));

  const first = { xx_color: [scarlet, blue, [7, 'Green']], [PRIORITY]: [[9, 'Urgent']], xy_own: [one, [2, 'Two']] };
  const installed = await bring('1.0.0.0', first, [one, [2, 'Two']]);
  assert.equal(installed.status, 204, installed.text);
  const brought = {
    color: [scarlet, blue, [7, 'Green']],
    column: 3,
    priority: [9, 0, 1, 2],
    own: [1, 2],
    kind: [1, 2],
  };
  assert.deepEqual(await held(), brought);

  const update = { xx_color: [scarlet, blue], xy_own: [one, [3, 'Three']] };
  assert.equal((await bring('1.1.0.0', update, [one, [3, 'Three']])).status, 204);
  assert.deepEqual(await held(), { ...brought, own: [1, 3, 2], kind: [1, 2, 3] });
  await done('InsertOptionValue', { OptionSetName: 'xx_color', Value: 8, Label: localized('Mine') }, 200);

  const upgrade = choicesFile('2.0.0.0', { xx_color: [blue], xy_own: [one, [4, 'Four']] }, [one, [4, 'Four']]);
  const staged = { CustomizationFile: upgrade, OverwriteUnmanagedCustomizations: false, PublishWorkflows: false };
  const ImportJobId = '11111111-1111-4111-8111-1111111111e1';
  await done('ImportSolution', { ...staged, HoldingSolution: true, ImportJobId });
  assert.deepEqual((await held()).own.sort(), [1, 2, 3, 4]);
  await done('DeleteAndPromote', { UniqueName: 'InventedChoices' }, 200);
  const upgraded = { own: [1, 4], kind: [1, 4], priority: [0, 1, 2], column: 3 };
  assert.deepEqual(await held(), { ...upgraded, color: [[5, 'Red'], blue, [8, 'Mine']] });

  await org.sim.close();
  org = await start(t, fixture, { persist: true });
  const { AsyncOperationId } = await done('UninstallSolutionAsync', { SolutionUniqueName: 'InventedChoices' }, 200);
  let job;
  do job = await org.get(`asyncoperations(${AsyncOperationId})?$select=statecode,statuscode,message`);
  while (job.statecode !== 3);
  assert.equal(job.statuscode, 30, job.message);
  assert.deepEqual(await listed('xx_color'), [...original.color, [8, 'Mine']]);
  assert.deepEqual(await listed(PRIORITY), original.priority);
  assert.equal((await org.call('GET', "GlobalOptionSetDefinitions(Name='xy_own')")).status, 404);
  // Installed again, the column has only the options of the version it comes with.
  assert.equal((await bring('3.0.0.0', { xy_own: [one] }, [one])).status, 204);
  assert.deepEqual((await held()).kind, [1]);
});

// The refusals are CannotDeleteOptionSet, InvalidDeleteOnProtectedComponent and CannotDeleteInUseComponent of Learn's web
// service error codes.
test('a global choice that a source declares is deleted unless it is managed or in use, and stays deleted', async (t) => {
  const free = {
    ...ORDERS,
    'OptionSets/xx_free.xml': ORDERS['OptionSets/xx_color.xml'].replace('xx_color', 'xx_free'),
  };
  const fixture = await sources(t, { solution: free });
  let org = await start(t, fixture, { persist: true });
  const remove = async (name, { call } = org) => {
    const response = await call('DELETE', `GlobalOptionSetDefinitions(Name='${name}')`);
    return [response.status, response.json?.error.code, response.json?.error.message];
  };
  const choices = async () =>
    (await org.get('GlobalOptionSetDefinitions?$select=Name')).value
      .map((set) => set.Name)
      .filter((name) => name.startsWith('xx_'));
  const { MetadataId } = await org.get("GlobalOptionSetDefinitions(Name='xx_color')?$select=MetadataId");
  assert.deepEqual(await remove('xx_color'), [
    400,
    '0x8004f01f',
    `The OptionSet(${MetadataId}) component cannot be deleted because it is referenced by 1 other components. For a list of referenced components, use the RetrieveDependenciesForDeleteRequest.`,
  ]);
  const column = await org.get(
    "EntityDefinitions(LogicalName='xx_order')/Attributes(LogicalName='xx_color')?$select=MetadataId",
  );
  const dependencies = await org.get(`RetrieveDependenciesForDelete(ObjectId=${MetadataId},ComponentType=9)`);
  assert.deepEqual(
    dependencies.value.map((row) => [row.dependentcomponenttype, row.dependentcomponentobjectid]),
    [[2, column.MetadataId]],
  );
  assert.deepEqual(await remove('activitypointer_deliveryprioritycode'), [
    400,
    '0x80048404',
    'The selected OptionSet cannot be deleted',
  ]);
  assert.deepEqual(await choices(), ['xx_color', 'xx_free']);
  const freeId = (await org.get("GlobalOptionSetDefinitions(Name='xx_free')?$select=MetadataId")).MetadataId;
  const listed = async () =>
    (await org.get(`solutioncomponents?$select=componenttype&$filter=objectid eq ${freeId}`)).value.length;
  const member = { ComponentId: freeId, ComponentType: 9, SolutionUniqueName: 'InventedOrders' };
  const added = await org.call('POST', 'AddSolutionComponent', { ...member, AddRequiredComponents: false });
  assert.equal(added.status, 200, added.text);
  assert.ok((await listed()) > 0);
  assert.equal((await remove('xx_free'))[0], 204);
  assert.deepEqual(await choices(), ['xx_color']);
  assert.equal(await listed(), 0, 'a deleted choice leaves its solutions');
  // A deleted component has no dependents left: an empty collection, as the platform answers an unknown component.
  const dependents = await org.call('GET', `RetrieveDependentComponents(ObjectId=${freeId},ComponentType=9)`);
  assert.equal(dependents.status, 200, dependents.text);
  assert.deepEqual(JSON.parse(dependents.text).value, []);
  assert.equal((await remove('xx_free'))[0], 404);
  await org.sim.close();
  org = await start(t, fixture, { persist: true });
  assert.deepEqual(await choices(), ['xx_color']);
  const exported = readSolutionAssetEntries(Buffer.from(await exportOf(org), 'base64'));
  assert.ok(!exported.some((entry) => /\.xml$/.test(entry.name) && entry.data.includes('xx_free')));
  // The name is free again.
  const body = {
    '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
    Name: 'xx_free',
    OptionSetType: 'Picklist',
  };
  const created = await org.call('POST', 'GlobalOptionSetDefinitions', {
    ...body,
    DisplayName: localized('Free'),
    Options: [{ Value: 1, Label: localized('New') }],
  });
  assert.equal(created.status, 204, created.text);
  const again = await org.get("GlobalOptionSetDefinitions(Name='xx_free')");
  assert.deepEqual(
    again.Options.map((option) => option.Value),
    [1],
  );

  const managed = await start(
    t,
    await sources(t, { solution: { ...free, 'Other/Solution.xml': manifest({ managed: 1 }) } }),
  );
  assert.deepEqual((await remove('xx_free', managed)).slice(0, 2), [400, '0x8004f013']);
});

// What the organization holds of the Solution source, and of the rows on it.
async function inventoryOf({ get }) {
  const names = (list, name) =>
    list
      .map((item) => item[name])
      .filter((value) => /^(?:xx_|invented)/i.test(value))
      .sort();
  const account = await get(
    "EntityDefinitions(LogicalName='account')?$select=LogicalName&$expand=Attributes($select=LogicalName),OneToManyRelationships($select=SchemaName),ManyToOneRelationships($select=SchemaName)",
  );
  return {
    solutions: names((await get('solutions?$select=uniquename')).value, 'uniquename'),
    tables: names((await get('EntityDefinitions?$select=LogicalName')).value, 'LogicalName'),
    choices: names((await get('GlobalOptionSetDefinitions?$select=Name')).value, 'Name'),
    columns: names(account.Attributes, 'LogicalName'),
    relationships: names([...account.OneToManyRelationships, ...account.ManyToOneRelationships], 'SchemaName'),
    forms: names(
      (await get("systemforms?$select=name,objecttypecode&$filter=name eq 'Order form'")).value,
      'objecttypecode',
    ),
  };
}
const nothing = { solutions: [], tables: [], choices: [], columns: [], relationships: [], forms: [] };
// The Solution source, managed, with a column of its own on a standard table.
const MANAGED = {
  ...ORDERS,
  'Other/Solution.xml': manifest({ managed: 1 }),
  'Entities/Account/Entity.xml': `<Entity><Name>Account</Name><EntityInfo><entity Name="Account"><attributes>${text('xx_Rating')}</attributes></entity></EntityInfo></Entity>`,
};

// The refusal and its wording are recorded in dataverse-solution-lifecycle-assets.test.mjs.
test('a managed source solution is not exported, and refuses an unmanaged import over it', async (t) => {
  const unmanaged = await start(t, await sources(t, { solution: ORDERS }), { persist: true });
  const expected = await definitionOf(unmanaged);
  const target = await emptyOrganization(t);
  const imported = await importInto(target, await exportOf(unmanaged, 'InventedOrders', true));
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await definitionOf(target), expected);
  const managed = await start(t, await sources(t, { solution: MANAGED }), { persist: true });
  const refused = await managed.call('POST', 'ExportSolution', { SolutionName: 'InventedOrders', Managed: true });
  assert.deepEqual([refused.status, refused.json.error.code], [400, '0x80048036']);
  const mismatch = await importInto(managed, await exportOf(unmanaged));
  assert.deepEqual([mismatch.status, mismatch.json.error.code], [400, '0x80048041']);
});

const PORTAL = {
  'website.yml': 'adx_name: Invented site\nadx_websiteid: site\nadx_defaultlanguage: en\nadx_website_language: 1033',
  'websitelanguage.yml': '- adx_websitelanguageid: en\n  adx_name: English',
};
for (const [how, portal, remove] of [
  [
    'UninstallSolutionAsync',
    null,
    async ({ call, get }) => {
      const started = await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: 'InventedOrders' });
      assert.equal(started.status, 200, started.text);
      let job;
      do job = await get(`asyncoperations(${started.json.AsyncOperationId})?$select=statecode,statuscode,message`);
      while (job.statecode !== 3);
      assert.equal(job.statuscode, 30, job.message);
    },
  ],
  [
    'on a Power Pages host, a delete of the solution row',
    PORTAL,
    async ({ call, get }) => {
      const [row] = (await get("solutions?$select=solutionid&$filter=uniquename eq 'InventedOrders'")).value;
      const deleted = await call('DELETE', `solutions(${row.solutionid})`);
      assert.equal(deleted.status, 204, deleted.text);
    },
  ],
])
  test(`${how} uninstalls a managed source solution with its tables, and a restart does not bring it back`, async (t) => {
    const fixture = await sources(t, { solution: MANAGED, ...(portal ? { portal } : {}) });
    if (portal) fixture.portal = fixture.roots.pop();
    const first = await start(t, fixture, { persist: true });
    const before = await inventoryOf(first);
    assert.deepEqual(before.tables, ['xx_line', 'xx_order']);
    assert.deepEqual(before.columns, ['xx_rating']);
    const created = await first.call('POST', 'xx_orders', { xx_name: 'One' });
    assert.equal(created.status, 204, created.text);
    // A choice changed here is the solution's all the same.
    const option = { OptionSetName: 'xx_color', Value: 6, Label: localized('Blue') };
    assert.equal((await first.call('POST', 'InsertOptionValue', option)).status, 200);
    assert.equal((await optionsOf(first, 'xx_order', 'xx_color', 'Picklist')).length, 2);
    await remove(first);
    assert.deepEqual(await inventoryOf(first), nothing);
    assert.equal((await first.call('GET', 'xx_orders')).status, 404);
    await first.sim.close();
    const second = await start(t, fixture, { persist: true });
    assert.deepEqual(await inventoryOf(second), nothing);
    assert.equal((await second.call('GET', 'xx_orders')).status, 404);
    // It can be installed again, from a file.
    const unmanaged = await start(t, await sources(t, { solution: ORDERS }), { persist: true });
    const installed = await importInto(second, await exportOf(unmanaged, 'InventedOrders', true));
    assert.equal(installed.status, 204, installed.text);
    assert.deepEqual(await definitionOf(second), await definitionOf(unmanaged));
    const again = await inventoryOf(second);
    await second.sim.close();
    assert.deepEqual(await inventoryOf(await start(t, fixture, { persist: true })), again);
  });

test('a managed source solution another table depends on is not uninstalled', async (t) => {
  const { call, get } = await start(t, await sources(t, { solution: MANAGED }), { persist: true });
  const table = await call('POST', 'EntityDefinitions', {
    SchemaName: 'xy_Task',
    DisplayName: localized('Task'),
    DisplayCollectionName: localized('Tasks'),
    OwnershipType: 'UserOwned',
    IsActivity: false,
    HasNotes: false,
    HasActivities: false,
    Attributes: [
      {
        '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
        SchemaName: 'xy_Name',
        IsPrimaryName: true,
        MaxLength: 100,
        DisplayName: localized('Name'),
      },
    ],
  });
  assert.equal(table.status, 204, table.text);
  const lookup = await call('POST', 'RelationshipDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'xy_order_task',
    ReferencedEntity: 'xx_order',
    ReferencingEntity: 'xy_task',
    Lookup: { SchemaName: 'xy_OrderId', DisplayName: localized('Order') },
  });
  assert.equal(lookup.status, 204, lookup.text);
  const [row] = (await get("solutions?$select=solutionid&$filter=uniquename eq 'InventedOrders'")).value;
  for (const refused of [
    await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: 'InventedOrders' }),
    await call('DELETE', `solutions(${row.solutionid})`),
  ])
    assert.deepEqual([refused.status, refused.json.error.code], [400, '0x8004f01d']);
  assert.deepEqual((await inventoryOf({ get })).tables, ['xx_line', 'xx_order']);
});

test('a deleted unmanaged source solution leaves its tables, and stays deleted after a restart', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  const first = await start(t, fixture, { persist: true });
  const expected = { ...(await inventoryOf(first)), solutions: [] };
  const [row] = (await first.get("solutions?$select=solutionid&$filter=uniquename eq 'InventedOrders'")).value;
  const deleted = await first.call('DELETE', `solutions(${row.solutionid})`);
  assert.equal(deleted.status, 204, deleted.text);
  assert.deepEqual(expected.tables, ['xx_line', 'xx_order']);
  assert.deepEqual(await inventoryOf(first), expected);
  await first.sim.close();
  assert.deepEqual(await inventoryOf(await start(t, fixture, { persist: true })), expected);
});

test('a YAML repository exports its tables', async (t) => {
  const fixture = await sources(t, {
    repository: {
      'solutions/InventedOrders/solution.yml':
        'UniqueName: InventedOrders\nVersion: 1.0.0.0\nManaged: 0\nPublisher:\n  UniqueName: InventedPublisher\n  CustomizationPrefix: xx\n',
      'solutions/InventedOrders/rootcomponents.yml':
        "RootComponent:\n  - '@type': 1\n    '@schemaName': xx_item\n    '@behavior': 0\n",
      'entities/xx_item/entity.yml':
        "Name: xx_item\nEntityInfo:\n  entity:\n    '@Name': xx_item\n    EntitySetName: xx_items\n    OwnershipTypeMask: UserOwned\n",
      'entities/xx_item/attributes/xx_itemid.yml':
        "'@PhysicalName': xx_itemid\nType: primarykey\nName: xx_itemid\nLogicalName: xx_itemid\nIsCustomField: 0\n",
      'entities/xx_item/attributes/xx_name.yml':
        "'@PhysicalName': xx_name\nType: nvarchar\nName: xx_name\nLogicalName: xx_name\nMaxLength: 100\nDisplayMask: PrimaryName\nIsCustomField: 1\n",
      'entities/xx_item/attributes/xx_code.yml':
        "'@PhysicalName': xx_code\nType: nvarchar\nName: xx_code\nLogicalName: xx_code\nMaxLength: 20\nIsCustomField: 1\n",
    },
  });
  const target = await emptyOrganization(t);
  const imported = await importInto(target, await exportOf(await start(t, fixture, { persist: true })));
  assert.equal(imported.status, 204, imported.text);
  const columns = await target.get("EntityDefinitions(LogicalName='xx_item')/Attributes?$select=LogicalName");
  assert.deepEqual(
    columns.value.map((column) => column.LogicalName).filter((name) => ['xx_name', 'xx_code'].includes(name)),
    ['xx_code', 'xx_name'],
  );
});

// @test-kind observation: the layout and element names are the ones Dataverse Git integration commits; `pac solution pack` 2.13.1 packed the same invented repository on 2026-12-03, and the expected elements, file names and XML files are its output.
test('a YAML repository exports every component it holds, as SolutionPackager packs it', async (t) => {
  const id = (end) => `11111111-1111-4111-8111-1111111111${end}`;
  const name = (text) => ({ LocalizedName: { '@description': text, '@languagecode': '1033' } });
  const listed = [];
  // A component: its folder, its element, and the element's content. JSON is YAML.
  const component = (folder, root, value) => {
    listed.push({ '@path': `/${folder}` });
    return { [`${folder}/${root.toLowerCase()}.yml`]: JSON.stringify({ [root]: value }) };
  };
  const script = `webresources/${id('b5')}/xx_app${id('B5')}.js`;
  const flow = `modernflows/${id('b2')}/Inv-${id('B2')}.json`;
  const plugin = `pluginassemblies/Inv-${id('a1')}/Inv.dll`;
  const canvas = 'canvasapps/xx_canvas_1';
  const repository = {
    'publishers/InventedPublisher/publisher.yml': JSON.stringify({
      Publisher: {
        UniqueName: 'InventedPublisher',
        LocalizedNames: name('Invented publisher'),
        CustomizationPrefix: 'xx',
        CustomizationOptionValuePrefix: '12345',
      },
    }),
    'solutions/InventedOrders/solution.yml': `ImportExportXml:
  '@version': 9.2
  SolutionManifest:
    UniqueName: InventedOrders
    LocalizedNames: ${JSON.stringify(name('Invented orders'))}
    Version: 1.10
    Managed: 0
    Publisher:
      UniqueName: InventedPublisher
`,
    'solutions/InventedOrders/rootcomponents.yml': JSON.stringify({
      RootComponents: { RootComponent: [{ '@type': '1', '@schemaName': 'xx_item', '@behavior': '0' }] },
    }),
    'solutions/Other/solution.yml': 'ImportExportXml:\n  SolutionManifest:\n    UniqueName: Other\n',
    ...component('entities/xx_item', 'Entity', {
      Name: 'xx_item',
      EntityInfo: { entity: { '@Name': 'xx_item', EntitySetName: 'xx_items', OwnershipTypeMask: 'UserOwned' } },
    }),
    'entities/xx_item/attributes/xx_itemid.yml': JSON.stringify({
      attribute: { '@PhysicalName': 'xx_itemid', Type: 'primarykey', Name: 'xx_itemid', LogicalName: 'xx_itemid' },
    }),
    'entities/xx_item/attributes/xx_name.yml': JSON.stringify({
      attribute: {
        '@PhysicalName': 'xx_name',
        Type: 'nvarchar',
        Name: 'xx_name',
        LogicalName: 'xx_name',
        DisplayMask: 'PrimaryName',
        MaxLength: '100',
        IsCustomField: '1',
      },
    }),
    'entities/xx_item/attributes/xx_color.yml': JSON.stringify({
      attribute: {
        '@PhysicalName': 'xx_color',
        Type: 'picklist',
        Name: 'xx_color',
        LogicalName: 'xx_color',
        OptionSetName: 'xx_color',
        IsCustomField: '1',
      },
    }),
    ...component('entities/xx_item/entitykeys/xx_key', 'EntityKey', {
      Name: 'xx_Key',
      LogicalName: 'xx_key',
      EntityKeyAttributes: { AttributeName: 'xx_name' },
    }),
    ...component(`entities/xx_item/formxml/main/${FORM}`, 'systemform', {
      formid: `{${FORM}}`,
      form: { tabs: null },
      LocalizedNames: name('Item form'),
    }),
    ...component(`entities/xx_item/savedqueries/${VIEW}`, 'savedquery', {
      savedqueryid: `{${VIEW}}`,
      querytype: '0',
      fetchxml: { fetch: { entity: { '@name': 'xx_item', attribute: { '@name': 'xx_name' } } } },
      layoutxml: { grid: { '@name': 'resultset', row: { '@id': 'xx_itemid', cell: { '@name': 'xx_name' } } } },
      LocalizedNames: name('Items'),
    }),
    ...component('optionsets/xx_color', 'optionset', {
      '@Name': 'xx_color',
      OptionSetType: 'picklist',
      IsGlobal: '1',
      options: { option: { '@value': '5', labels: { label: { '@description': 'Red', '@languagecode': '1033' } } } },
    }),
    ...component('roles/Inv role', 'Role', {
      '@id': `{${id('b1')}}`,
      '@name': 'Inv role',
      RolePrivileges: { RolePrivilege: { '@name': 'prvReadAccount', '@level': 'Global' } },
    }),
    ...component(`modernflows/${id('b2')}`, 'Workflow', {
      '@WorkflowId': `{${id('b2')}}`,
      '@Name': 'Inv flow',
      JsonFileName: `/${flow}`,
      Category: '5',
    }),
    [flow]: '{}',
    ...component(`webresources/${id('b5')}`, 'WebResource', {
      WebResourceId: `{${id('b5')}}`,
      Name: 'xx_app',
      WebResourceType: '3',
      FileName: `/${script}`,
    }),
    [script]: 'alert(1)',
    ...component(`pluginassemblies/Inv-${id('a1')}`, 'PluginAssembly', {
      '@FullName': 'Inv, Version=1.0.0.0, Culture=neutral, PublicKeyToken=4fff0d5af8c1f073',
      '@PluginAssemblyId': id('a1'),
      FileName: `/${plugin}`,
    }),
    [plugin]: 'MZ',
    ...component(`sdkmessageprocessingsteps/${id('a3')}`, 'SdkMessageProcessingStep', {
      '@Name': 'Inv step',
      '@SdkMessageProcessingStepId': `{${id('a3')}}`,
    }),
    ...component('appmodules/xx_module', 'AppModule', { UniqueName: 'xx_module', LocalizedNames: name('Module') }),
    ...component('appmodulesitemaps/xx_module', 'AppModuleSiteMap', { SiteMapUniqueName: 'xx_module', SiteMap: null }),
    ...component('connectionreferences/xx_conn', 'connectionreference', {
      '@connectionreferencelogicalname': 'xx_conn',
      connectorid: '/providers/Microsoft.PowerApps/apis/shared_office365',
    }),
    ...component('environmentvariabledefinitions/xx_env', 'environmentvariabledefinition', {
      '@schemaname': 'xx_env',
      type: '100000000',
      defaultvalue: 'New',
    }),
    ...component('environmentvariabledefinitions/xx_env/environmentvariablevalues', 'environmentvariablevalue', {
      value: 'Live',
    }),
    ...component(canvas, 'CanvasApp', {
      Name: 'xx_canvas_1',
      DocumentUri: `/${canvas}/xx_canvas_1_DocumentUri.msapp`,
    }),
    [`${canvas}/xx_canvas_1_DocumentUri/Src/App.pa.yaml`]: 'App:\n  Properties:\n    StartScreen: =Screen1\n',
  };
  repository['solutions/InventedOrders/solutioncomponents.yml'] = JSON.stringify({
    SolutionComponents: { Component: listed },
  });
  Object.assign(repository, component('optionsets/xx_other', 'optionset', { '@Name': 'xx_other', IsGlobal: '1' }));

  const source = await start(t, await sources(t, { repository }), { persist: true });
  const { value: solutions } = await source.get(
    "solutions?$select=version,friendlyname&$filter=uniquename eq 'InventedOrders'&$expand=publisherid($select=friendlyname,customizationprefix)",
  );
  assert.deepEqual(
    [solutions[0].version, solutions[0].friendlyname, solutions[0].publisherid.friendlyname],
    ['1.10', 'Invented orders', 'Invented publisher'],
  );
  assert.equal(solutions[0].publisherid.customizationprefix, 'xx');
  const file = await exportOf(source);
  const entries = readSolutionAssetEntries(Buffer.from(file, 'base64'));
  const text = (entry) => entries.find((item) => item.name === entry)?.data.toString();
  const customizations = text('customizations.xml');
  for (const element of [
    '<EntityKey><Name>xx_Key</Name>',
    '<forms type="main"><systemform>',
    '<savedquery><savedqueryid>',
    '<optionset Name="xx_color"',
    `<Roles><Role id="{${id('b1')}}" name="Inv role">`,
    `<Workflows><Workflow WorkflowId="{${id('b2')}}"`,
    '<WebResources><WebResource>',
    '<SolutionPluginAssemblies><PluginAssembly ',
    '<SdkMessageProcessingSteps><SdkMessageProcessingStep ',
    '<AppModules><AppModule>',
    '<AppModuleSiteMaps><AppModuleSiteMap>',
    '<connectionreferences><connectionreference ',
    '<CanvasApps><CanvasApp>',
  ])
    assert.ok(customizations.includes(element), element);
  assert.ok(!customizations.includes('xx_other'), 'a component of another solution stays out');
  assert.ok(!customizations.includes('>null<'), 'null is an empty element');
  assert.deepEqual(
    [flow, script, plugin].map((entry) => text(entry)),
    ['{}', 'alert(1)', 'MZ'],
  );
  const variable = 'environmentvariabledefinitions/xx_env';
  assert.match(text(`${variable}/environmentvariabledefinition.xml`), /schemaname="xx_env"/);
  assert.match(text(`${variable}/environmentvariablevalues/environmentvariablevalue.xml`), /<value>Live<\/value>/);
  const app = entries.find((entry) => entry.name === `${canvas}/xx_canvas_1_DocumentUri.msapp`);
  assert.deepEqual(
    readSolutionAssetEntries(app.data).map((entry) => entry.name),
    ['Src/App.pa.yaml'],
  );

  const target = await emptyOrganization(t);
  const imported = await importInto(target, file);
  assert.equal(imported.status, 204, imported.text);
  const held = async ({ get }) => ({
    keys: (await get("EntityDefinitions(LogicalName='xx_item')/Keys?$select=LogicalName")).value.length,
    form: (await get(`systemforms(${FORM})?$select=name`)).name,
    view: (await get(`savedqueries(${VIEW})?$select=name`)).name,
    color: await optionsOf({ get }, 'xx_item', 'xx_color', 'Picklist'),
  });
  assert.deepEqual(await held(target), { keys: 1, form: 'Item form', view: 'Items', color: [[5, 'Red']] });
  assert.deepEqual(await held(source), await held(target));
});

test('a changed source refreshes the listed solution at the next start, and keeps a value changed through the API', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  const first = await start(t, fixture, { persist: true });
  const read = async ({ get }) =>
    (
      await get(
        "solutions?$select=solutionid,version,friendlyname&$filter=uniquename eq 'InventedOrders'&$expand=publisherid($select=friendlyname)",
      )
    ).value[0];
  const before = await read(first);
  assert.deepEqual([before.version, before.friendlyname], ['1.0.0.0', 'Invented orders']);
  const renamed = await first.call('PATCH', `solutions(${before.solutionid})`, { friendlyname: 'Renamed orders' });
  assert.equal(renamed.status, 204, renamed.text);
  await first.sim.close();
  await fs.writeFile(
    path.join(fixture.roots[0], 'Other/Solution.xml'),
    manifest({ version: '1.2.0.0', name: 'Other orders', roots: ['xx_order'] }),
  );
  const second = await start(t, fixture, { persist: true });
  const after = await read(second);
  assert.deepEqual(
    [after.solutionid, after.version, after.friendlyname],
    [before.solutionid, '1.2.0.0', 'Renamed orders'],
  );
  const components = await second.get(
    `solutioncomponents?$select=objectid&$filter=_solutionid_value eq ${after.solutionid} and componenttype eq 1`,
  );
  const order = await second.get("EntityDefinitions(LogicalName='xx_order')?$select=MetadataId");
  assert.deepEqual(
    components.value.map((row) => row.objectid),
    [order.MetadataId],
  );
});

test('a source solution whose rows were there before keeps what differs in them', async (t) => {
  const fixture = await sources(t, { solution: ORDERS });
  let org = await start(t, fixture, { persist: true });
  const read = async () => {
    const [solution] = (
      await org.get(
        "solutions?$select=friendlyname,version&$filter=uniquename eq 'InventedOrders'&$expand=publisherid($select=publisherid,friendlyname)",
      )
    ).value;
    const members = await org.get(
      `solutioncomponents?$select=objectid&$filter=_solutionid_value eq ${solution.solutionid} and componenttype eq 1`,
    );
    return { ...solution, members: members.value.map((row) => row.objectid) };
  };
  const seeded = await read();
  assert.equal(seeded.members.length, 2);
  const { MetadataId } = await org.get("EntityDefinitions(LogicalName='xx_line')?$select=MetadataId");
  for (const [method, query, body] of [
    ['PATCH', `solutions(${seeded.solutionid})`, { friendlyname: 'Mine', version: '9.0.0.0' }],
    ['PATCH', `publishers(${seeded.publisherid.publisherid})`, { friendlyname: 'My publisher' }],
    [
      'POST',
      'RemoveSolutionComponent',
      {
        SolutionComponent: { solutioncomponentid: MetadataId },
        ComponentType: 1,
        SolutionUniqueName: 'InventedOrders',
      },
    ],
  ]) {
    const response = await org.call(method, query, body);
    assert.ok(response.status < 300, `${query}: ${response.text}`);
  }
  const changed = await read();
  assert.deepEqual(
    [changed.friendlyname, changed.version, changed.publisherid.friendlyname, changed.members.length],
    ['Mine', '9.0.0.0', 'My publisher', 1],
  );
  await org.sim.close();
  // The rows of a data pack: there is no record of what the source listed.
  const file = path.join(fixture.root, 'state.json');
  const state = await readStateFile(file);
  assert.ok(state.dataverse.sourceSolutions);
  delete state.dataverse.sourceSolutions;
  await fs.writeFile(file, JSON.stringify(state));
  org = await start(t, fixture, { persist: true });
  assert.deepEqual(stripTags(await read()), stripTags(changed));
});
const stripTags = (value) =>
  JSON.parse(JSON.stringify(value, (key, item) => (key.startsWith('@odata') ? undefined : item)));

const stateColumn = (type, list) =>
  system(
    type === 'state' ? 'statecode' : 'statuscode',
    type,
    `<optionset Name="xx_order_${type}code"><OptionSetType>${type}</OptionSetType><IsGlobal>0</IsGlobal><${type === 'state' ? 'states' : 'statuses'}>${list
      .map(
        ([value, label, facts]) =>
          `<${type} value="${value}" ${facts}><labels><label description="${label}" languagecode="1033" /></labels></${type}>`,
      )
      .join('')}</${type === 'state' ? 'states' : 'statuses'}></optionset>`,
  );
// The status columns with the given reasons of inactive records, which get the first one.
const statesOf = (reasons) =>
  stateColumn('state', [
    [0, 'Active', 'defaultstatus="1"'],
    [1, 'Inactive', `defaultstatus="${reasons[0][0]}"`],
  ]) +
  stateColumn('status', [[1, 'Active', 'state="0"'], ...reasons.map(([value, label]) => [value, label, 'state="1"'])]);
const statusFile = ({ version = '1.0.0.0', managed = 0, reasons, name = 'InventedStates', behavior = 0 }) => {
  const parts = {
    'solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName>${labels('LocalizedName', 'States')}<Version>${version}</Version><Managed>${managed}</Managed><Publisher><UniqueName>InventedPublisher</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents><RootComponent type="1" schemaName="xx_state" behavior="${behavior}" /></RootComponents></SolutionManifest></ImportExportXml>`,
    'customizations.xml': `<ImportExportXml><Entities>${entity('xx_state', statesOf(reasons))}</Entities></ImportExportXml>`,
  };
  return zipOf(Object.entries(parts).map(([file, data]) => ({ name: file, data: Buffer.from(data) }))).toString(
    'base64',
  );
};
const reasonsOf = async (org) =>
  (await optionsOf(org, 'xx_state', 'statuscode', 'Status')).map(([value, label]) => `${value} ${label}`);

test('an import over an existing table adds and updates its status reasons and deletes none', async (t) => {
  const org = await emptyOrganization(t);
  const bring = async (file) => {
    const response = await importInto(org, file); // an unmanaged solution overwrites without being told to
    assert.equal(response.status, 204, response.text);
  };
  await bring(statusFile({ reasons: [[2, 'Inactive']] }));
  assert.deepEqual(await reasonsOf(org), ['1 Active', '2 Inactive']);
  const added = await org.call('POST', 'InsertStatusValue', {
    EntityLogicalName: 'xx_state',
    AttributeLogicalName: 'statuscode',
    StateCode: 1,
    Value: 900,
    Label: localized('Mine'),
  });
  assert.equal(added.status, 200, added.text);
  const reasons = [
    [777, 'Archived'],
    [2, 'Closed'],
  ];
  await bring(statusFile({ version: '1.1.0.0', reasons }));
  assert.deepEqual(await reasonsOf(org), ['1 Active', '777 Archived', '2 Closed', '900 Mine']);
  const created = await org.call('POST', 'xx_states', { xx_name: 'One' }, { prefer: 'return=representation' });
  const closed = await org.call(
    'PATCH',
    `xx_states(${created.json.xx_stateid})`,
    { statecode: 1 },
    { prefer: 'return=representation' },
  );
  assert.equal(closed.json.statuscode, 777, 'the new default of the inactive state');

  // A managed solution's status reasons leave with it. It has the table as a shell: a whole one would go too.
  await bring(statusFile({ name: 'InventedManaged', managed: 1, behavior: 2, reasons: [[888, 'Managed']] }));
  assert.ok((await reasonsOf(org)).includes('888 Managed'));
  const removed = await org.call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: 'InventedManaged' });
  let job;
  do job = await org.get(`asyncoperations(${removed.json.AsyncOperationId})?$select=statecode,statuscode,message`);
  while (job.statecode !== 3);
  assert.equal(job.statuscode, 30, job.message);
  assert.deepEqual((await reasonsOf(org)).sort(), ['1 Active', '2 Closed', '777 Archived', '900 Mine']);
});

test('an import brings the options it adds to a column of a standard table', async (t) => {
  const org = await emptyOrganization(t);
  const industries = () => optionsOf(org, 'account', 'industrycode', 'Picklist');
  const before = await industries();
  assert.ok(before.length > 10);
  const column = system(
    'IndustryCode',
    'picklist',
    `<optionset Name="account_industrycode"><OptionSetType>picklist</OptionSetType><IsGlobal>0</IsGlobal>${options('option', [100000007, 'Invented industry'])}</optionset>`,
  );
  const parts = {
    'solution.xml': manifest({ roots: ['account'] }),
    'customizations.xml': `<ImportExportXml><Entities><Entity><Name>Account</Name><EntityInfo><entity Name="Account"><attributes>${column}</attributes></entity></EntityInfo></Entity></Entities></ImportExportXml>`,
  };
  const zip = zipOf(Object.entries(parts).map(([name, data]) => ({ name, data: Buffer.from(data) })));
  const imported = await importInto(org, zip.toString('base64'));
  assert.equal(imported.status, 204, imported.text);
  const after = (await industries()).sort(([one], [other]) => one - other);
  assert.deepEqual(after, [...before, [100000007, 'Invented industry']]);
});

test('UpdateStateValue changes the status reason that records of the state get, and a restart keeps it', async (t) => {
  const order = 'Entities/xx_order/Entity.xml';
  const columns = `${statesOf([[2, 'Inactive']])}</attributes>`;
  const solution = { ...ORDERS, [order]: ORDERS[order].replace('</attributes>', columns) };
  const fixture = await sources(t, { solution });
  let org = await start(t, fixture, { persist: true });
  const table = { EntityLogicalName: 'xx_order' };
  const reason = {
    ...table,
    AttributeLogicalName: 'statuscode',
    StateCode: 1,
    Value: 777,
    Label: localized('Archived'),
  };
  assert.equal((await org.call('POST', 'InsertStatusValue', reason)).status, 200);
  // UpdateStateValue declares MergeLabels Nullable="false": the service refuses a body without it (0x80048d19).
  const state = { ...table, AttributeLogicalName: 'statecode', Value: 1, DefaultStatusCode: 777, MergeLabels: false };
  const updated = await org.call('POST', 'UpdateStateValue', state);
  assert.equal(updated.status, 204, updated.text);
  const check = async () => {
    const prefer = { prefer: 'return=representation' };
    const created = await org.call('POST', 'xx_orders', { xx_name: 'One' }, prefer);
    const closed = await org.call('PATCH', `xx_orders(${created.json.xx_orderid})`, { statecode: 1 }, prefer);
    assert.equal(closed.json.statuscode, 777, closed.text);
    const { OptionSet } = await org.get(
      "EntityDefinitions(LogicalName='xx_order')/Attributes(LogicalName='statecode')/Microsoft.Dynamics.CRM.StateAttributeMetadata?$expand=OptionSet",
    );
    assert.deepEqual(
      OptionSet.Options.map((option) => [option.Value, option.DefaultStatus]),
      [
        [0, 1],
        [1, 777],
      ],
    );
  };
  await check();
  await org.sim.close();
  org = await start(t, fixture, { persist: true });
  await check();
});

const partsOf = (file) => {
  const entries = readSolutionAssetEntries(Buffer.from(file, 'base64'));
  return Object.fromEntries(entries.map((entry) => [entry.name, entry.data.toString()]));
};

test('a YAML file that is no component is exported as it is', async (t) => {
  const formulas = 'xx_total: =If(xx_name = "a: b", {x: 1})\n';
  const repeated = 'key: 1\nkey: 2\n';
  const repository = {
    'solutions/InventedOrders/solution.yml': 'UniqueName: InventedOrders\nVersion: 1.0.0.0\nManaged: 0\n',
    'solutions/InventedOrders/rootcomponents.yml':
      "RootComponent:\n  - '@type': 1\n    '@schemaName': xx_item\n    '@behavior': 0\n",
    'entities/xx_item/entity.yml':
      "Name: xx_item\nEntityInfo:\n  entity:\n    '@Name': xx_item\n    EntitySetName: xx_items\n",
    'entities/xx_item/attributes/xx_itemid.yml':
      "'@PhysicalName': xx_itemid\nType: primarykey\nName: xx_itemid\nLogicalName: xx_itemid\n",
    'entities/xx_item/attributes/xx_name.yml':
      "'@PhysicalName': xx_name\nType: nvarchar\nName: xx_name\nLogicalName: xx_name\nDisplayMask: PrimaryName\n",
    'entities/xx_item/attributes/xx_broken.yml': repeated,
    'entities/xx_item/Formulas/xx_item-FormulaDefinitions.yaml': formulas,
  };
  const parts = partsOf(await exportOf(await start(t, await sources(t, { repository }), { persist: true })));
  assert.equal(parts['Formulas/xx_item-FormulaDefinitions.yaml'], formulas);
  assert.equal(parts['entities/xx_item/attributes/xx_broken.yml'], repeated);
  assert.match(parts['customizations.xml'], /PhysicalName="xx_name"/);
});

test('an export reads only the sources that define its tables', async (t) => {
  const other = {
    'Other/Solution.xml': MANIFEST.replace('x_missing', 'x_item'),
    'Entities/x_item/Entity.xml': ENTITY,
  };
  const fixture = await sources(t, { solution: ORDERS, other });
  const source = await start(t, fixture, { persist: true });
  const publisher = (await source.get("publishers?$select=publisherid&$filter=uniquename eq 'InventedPublisher'"))
    .value[0];
  const made = await source.call('POST', 'solutions', {
    uniquename: 'Mine',
    friendlyname: 'Mine',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${publisher.publisherid})`,
  });
  assert.equal(made.status, 204, made.text);
  const { MetadataId } = await source.get("EntityDefinitions(LogicalName='x_item')?$select=MetadataId");
  const added = await source.call('POST', 'AddSolutionComponent', {
    ComponentId: MetadataId,
    ComponentType: 1,
    SolutionUniqueName: 'Mine',
    AddRequiredComponents: false,
  });
  assert.equal(added.status, 200, added.text);
  await fs.rm(fixture.roots[0], { recursive: true });
  assert.match(partsOf(await exportOf(source, 'Mine'))['customizations.xml'], /<Entity><Name>x_item/);
});

test('a Solution in several sources is exported with the files of all', async (t) => {
  const second = {
    'Other/Solution.xml': manifest({ roots: ['xx_more'] }),
    'Entities/xx_more/Entity.xml': entity('xx_more', custom('xx_Note', 'ntext', '<MaxLength>2000</MaxLength>')),
    'WebResources/xx_more.js': 'more();',
    'WebResources/xx_more.js.data.xml':
      '<WebResource><WebResourceId>{11111111-1111-4111-8111-1111111111f9}</WebResourceId><Name>xx_more.js</Name><WebResourceType>3</WebResourceType><FileName>/WebResources/xx_more1111</FileName></WebResource>',
  };
  const source = await start(t, await sources(t, { second, solution: ORDERS }), { persist: true });
  const parts = partsOf(await exportOf(source));
  assert.equal(parts['WebResources/xx_more1111'], 'more();');
  assert.equal(parts['WebResources/xx_settingsxml1111'], ORDERS['WebResources/xx_settings.xml']);
  assert.deepEqual(
    [...parts['solution.xml'].matchAll(/<RootComponent type="1" schemaName="(\w+)"/g)].map(([, name]) => name),
    ['xx_more', 'xx_order', 'xx_line'],
  );
  for (const element of [
    '<entity Name="xx_order">',
    '<entity Name="xx_more">',
    '<Name>xx_settings.xml',
    '<Name>xx_more.js',
  ])
    assert.ok(parts['customizations.xml'].includes(element), element);
});

test('an imported solution is exported again with everything it came with', async (t) => {
  const PROFILE = '11111111-1111-4111-8111-1111111111d1';
  const ASSEMBLY = '11111111-1111-4111-8111-1111111111d2';
  const ROLE = '11111111-1111-4111-8111-1111111111d3';
  const stated = `<RootComponent type="20" id="{${ROLE}}" behavior="0" /><RootComponent type="70" id="{${PROFILE}}" behavior="0" /><RootComponent type="91" id="{${ASSEMBLY}}" behavior="0" />`;
  const solution = {
    ...ORDERS,
    'Other/Solution.xml': manifest().replace('</RootComponents>', `${stated}</RootComponents>`),
    'Other/FieldSecurityProfiles.xml': `<FieldSecurityProfiles><FieldSecurityProfile fieldsecurityprofileid="{${PROFILE}}" name="Invented readers"><FieldPermissions /></FieldSecurityProfile></FieldSecurityProfiles>`,
    'Roles/Invented role.xml': `<Role id="{${ROLE}}" name="Invented role"><RolePrivileges /></Role>`,
    'Entities/xx_order/Entity.xml': ORDERS['Entities/xx_order/Entity.xml'].replace(
      '</attributes>',
      `${custom('xx_File', 'file')}</attributes>`,
    ),
    [`Entities/xx_order/FormXml/quick/{${FORM.replace('f1', 'e1')}}.xml`]: ORDERS[
      `Entities/xx_order/FormXml/main/{${FORM}}.xml`
    ].replaceAll(FORM, FORM.replace('f1', 'e1')),
  };
  const file = await exportOf(await start(t, await sources(t, { solution }), { persist: true }));
  const contents = (parts) => {
    const count = (pattern) =>
      [...parts['customizations.xml'].matchAll(pattern)].map(([text]) => text.toLowerCase()).sort();
    return {
      columns: count(/<attribute PhysicalName="(?!State|Status)\w+"/g), // the import made those two
      forms: count(/<forms type="\w+"><systemform>/g),
      lists: count(/<optionset Name="xx_\w+"/g),
      relationships: count(/<EntityRelationship Name="\w+"/g),
    };
  };
  const target = await emptyOrganization(t);
  // The second import is an update over the first.
  for (let round = 0; round < 2; round += 1) {
    const imported = await target.call('POST', 'ImportSolution', {
      CustomizationFile: file,
      OverwriteUnmanagedCustomizations: true,
      PublishWorkflows: false,
      ImportJobId: randomUUID(),
    });
    assert.equal(imported.status, 204, imported.text);
    const parts = partsOf(await exportOf(target));
    assert.deepEqual(contents(parts), contents(partsOf(file)));
    for (const root of [`type="20" id="{${ROLE}}"`, `type="70" id="{${PROFILE}}"`, `type="91" id="{${ASSEMBLY}}"`])
      assert.ok(parts['solution.xml'].includes(root), root);
    for (const name of ['Invented role', 'Invented readers'])
      assert.ok(parts['customizations.xml'].includes(`name="${name}"`), name);
  }
  // A role or profile deleted since leaves the export.
  for (const row of [`roles(${ROLE})`, `fieldsecurityprofiles(${PROFILE})`])
    assert.equal((await target.call('DELETE', row)).status, 204, row);
  const rest = partsOf(await exportOf(target));
  assert.ok(!/type="(?:20|70)"/.test(rest['solution.xml']));
  assert.ok(!/Invented (?:role|readers)/.test(rest['customizations.xml']));
  // An option deleted since stays deleted.
  for (const choice of [
    { EntityLogicalName: 'xx_order', AttributeLogicalName: 'xx_level', Value: 2 },
    { OptionSetName: 'xx_color', Value: 5 },
  ]) {
    const response = await target.call('POST', 'DeleteOptionValue', choice);
    assert.equal(response.status, 204, response.text);
  }
  const { 'customizations.xml': after } = partsOf(await exportOf(target));
  assert.ok(after.includes('description="Low"') && !/description="(?:High|Red)"/.test(after));
});

// @test-kind contract: the line that the 1.0.0 release note gives for an application that acts for a portal's users
test('a role of a Solution gives an application the privilege to act for the users of a portal', async (t) => {
  const role = (id, name, privileges) =>
    `<Role id="{11111111-1111-4111-8111-1111111111${id}}" name="${name}"><RolePrivileges>${privileges.map((item) => `<RolePrivilege name="${item}" level="Global" />`).join('')}</RolePrivileges></Role>`;
  const act = 'prvActOnBehalfOfAnotherUser';
  const solution = {
    'Other/Solution.xml': manifest({ roots: ['xx_item'] }),
    'Entities/xx_item/Entity.xml': entity('xx_item', text('xx_Note')),
    'Roles/Invented agent.xml': role('c1', 'Invented agent', [act]),
    'Roles/Invented portal agent.xml': role('c2', 'Invented portal agent', [act, 'prvPortalApplication']),
  };
  const org = await start(t, await sources(t, { solution }));
  const visitor = '11111111-1111-4111-8111-1111111111c3';
  await org.sim.store.transact(() => {
    org.sim.store.state.tables.systemuser.push({
      systemuserid: visitor,
      fullname: 'Invented visitor',
      systemmanagedusertype: 1,
      accessmode: 0,
      isdisabled: false,
    });
  });
  const as = async (name) => {
    const { json } = await (
      await clientOf(org.sim, [name])
    ).call('GET', 'WhoAmI', undefined, { MSCRMCallerID: visitor });
    return json.UserId ?? json.error.code;
  };
  assert.equal(await as('Invented agent'), '0x8004d24b');
  assert.equal(await as('Invented portal agent'), visitor);
});

test('the field security profiles of an unpacked solution decide who reads a secured column', async (t) => {
  const ids = {
    'Invented readers': '11111111-1111-4111-8111-1111111111b1',
    'Invented others': '11111111-1111-4111-8111-1111111111b2',
  };
  const profile = (name, read) =>
    `<FieldSecurityProfile name="${name}" fieldsecurityprofileid="{${ids[name]}}"><FieldPermissions><FieldPermission><EntityName>xx_item</EntityName><AttributeName>xx_secret</AttributeName><CanRead>${read}</CanRead><CanUpdate>0</CanUpdate><CanCreate>0</CanCreate><CanReadUnmasked>0</CanReadUnmasked></FieldPermission></FieldPermissions></FieldSecurityProfile>`;
  const solution = {
    'Other/Solution.xml': manifest({ roots: ['xx_item'] }).replace(
      '</RootComponents>',
      `${Object.values(ids)
        .map((id) => `<RootComponent type="70" id="{${id}}" behavior="0" />`)
        .join('')}</RootComponents>`,
    ),
    'Entities/xx_item/Entity.xml': entity('xx_item', text('xx_Secret', '<IsSecured>1</IsSecured>')),
    'Roles/Invented clerk.xml':
      '<Role id="{11111111-1111-4111-8111-1111111111b3}" name="Invented clerk"><RolePrivileges><RolePrivilege name="prvReadxx_item" level="Global" /></RolePrivileges></Role>',
    'Other/FieldSecurityProfiles.xml': `<FieldSecurityProfiles>${profile('Invented readers', 4)}${profile('Invented others', 0)}</FieldSecurityProfiles>`,
    // The same profile in a file of its own is the same component.
    'FieldSecurityProfiles/Invented readers.xml': profile('Invented readers', 4),
  };
  const fixture = await sources(t, { solution });
  const { inventory, diagnostics } = await scanSolutionSources(fixture.roots);
  const profiles = inventory.filter((record) => record.component === 'fieldsecurityprofile');
  assert.deepEqual(profiles.map((record) => record.name).sort(), Object.keys(ids).sort());
  assert.deepEqual(diagnostics, []);
  const org = await start(t, fixture, { persist: true });
  const { value } = await org.get(
    "fieldsecurityprofiles?$select=name,fieldsecurityprofileid&$filter=startswith(name,'Invented')&$orderby=name",
  );
  assert.deepEqual(
    value.map((row) => [row.name, row.fieldsecurityprofileid]),
    Object.entries(ids).sort(),
  );
  const created = await org.call(
    'POST',
    'xx_items',
    { xx_name: 'One', xx_secret: 'hidden' },
    { prefer: 'return=representation' },
  );
  assert.equal(created.json.xx_secret, 'hidden', created.text);
  const clerk = await clientOf(org.sim, ['Invented clerk']);
  const { UserId } = await clerk.get('WhoAmI');
  const secret = async () => (await clerk.get('xx_items?$select=xx_name,xx_secret')).value[0].xx_secret;
  const join = async (name) => {
    const joined = await org.call('POST', `fieldsecurityprofiles(${ids[name]})/systemuserprofiles_association/$ref`, {
      // An entity reference link names an absolute URI: the OData reader refuses a relative one without @odata.context.
      '@odata.id': `${clerk.origin}/api/data/v9.2/systemusers(${UserId})`,
    });
    assert.equal(joined.status, 204, joined.text);
  };
  assert.equal(await secret(), null);
  await join('Invented others');
  assert.equal(await secret(), null);
  await join('Invented readers');
  assert.equal(await secret(), 'hidden');

  const parts = partsOf(await exportOf(org));
  for (const [name, id] of Object.entries(ids)) {
    assert.equal(parts['customizations.xml'].split(`name="${name}"`).length, 2, `${name} is exported once`);
    assert.equal(parts['solution.xml'].split(id).length, 2);
  }
});

test('changed names of a table of a source and of a standard table are in the export', async (t) => {
  const french = '<LocalizedName description="Commande" languagecode="1036" /></LocalizedNames><attributes>';
  const solution = {
    ...ORDERS,
    'Entities/xx_order/Entity.xml': ORDERS['Entities/xx_order/Entity.xml'].replace(
      '</LocalizedNames><attributes>',
      french,
    ),
    'Entities/Account/Entity.xml': `<Entity><Name LocalizedName="Account" OriginalName="Account">Account</Name><EntityInfo><entity Name="Account" unmodified="1"><attributes>${text('xx_Region')}</attributes></entity></EntityInfo></Entity>`,
    'Other/Solution.xml': manifest({ roots: ['xx_order', 'xx_line', 'account'] }),
  };
  const source = await start(t, await sources(t, { solution }), { persist: true });
  const names = {
    xx_order: ['Parcel', 'Parcels', 'What is sent'],
    account: ['Firm', 'Firms', 'Who buys'],
  };
  for (const [table, [DisplayName, DisplayCollectionName, Description]] of Object.entries(names)) {
    const changed = await source.call(
      'PUT',
      `EntityDefinitions(LogicalName='${table}')`,
      {
        ...{ '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata', LogicalName: table },
        ...{ DisplayName: localized(DisplayName), DisplayCollectionName: localized(DisplayCollectionName) },
        Description: localized(Description),
      },
      { 'MSCRM.MergeLabels': 'true' },
    );
    assert.equal(changed.status, 204, changed.text);
  }
  const file = await exportOf(source);
  const root = parseSolutionXml(partsOf(file)['customizations.xml']);
  const labelled = (node, tag) =>
    Object.fromEntries(descendants(node, tag).map(({ attrs }) => [attrs.languagecode, attrs.description]));
  for (const [table, expected] of Object.entries(names)) {
    const node = descendants(root, 'Entity').find(
      (item) => item.children.find(({ name }) => name === 'Name').text.toLowerCase() === table,
    );
    const definition = { ...descendants(node, 'entity')[0] };
    definition.children = definition.children.filter(({ name }) => name !== 'attributes');
    assert.deepEqual(
      ['LocalizedName', 'LocalizedCollectionName', 'Description'].map((tag) => labelled(definition, tag)[1033]),
      expected,
      table,
    );
    assert.equal(labelled(definition, 'LocalizedName')[1036], table === 'xx_order' ? 'Commande' : undefined);
  }
  const target = await emptyOrganization(t);
  const imported = await importInto(target, file);
  assert.equal(imported.status, 204, imported.text);
  const found = await target.get("EntityDefinitions(LogicalName='xx_order')?$select=DisplayName,DisplayCollectionName");
  assert.deepEqual(
    [found.DisplayName, found.DisplayCollectionName].map((block) => block.UserLocalizedLabel.Label),
    ['Parcel', 'Parcels'],
  );
});

test('an added text column is exported with its length, and an import keeps its DatabaseLength', async (t) => {
  const source = await start(t, await sources(t, { solution: ORDERS }), { persist: true });
  const added = await source.call('POST', "EntityDefinitions(LogicalName='xx_order')/Attributes", {
    ...{ '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', SchemaName: 'xx_Label', MaxLength: 60 },
    DisplayName: localized('Label'),
  });
  assert.equal(added.status, 204, added.text);
  const file = await exportOf(source);
  const root = parseSolutionXml(partsOf(file)['customizations.xml']);
  // As Dataverse writes it: twice MaxLength on a text column, and none on a multiple-line one.
  const lengthOf = (column) => {
    const node = descendants(root, 'attribute').find((item) => item.attrs.PhysicalName?.toLowerCase() === column);
    return ['MaxLength', 'Length'].map((tag) => node.children.find(({ name }) => name === tag)?.text);
  };
  assert.deepEqual(
    [lengthOf('xx_label'), lengthOf('xx_note')],
    [
      ['60', '120'],
      ['2000', undefined],
    ],
  );

  const target = await emptyOrganization(t);
  const imported = await importInto(target, file);
  assert.equal(imported.status, 204, imported.text);
  const label =
    "Attributes(LogicalName='xx_label')/Microsoft.Dynamics.CRM.StringAttributeMetadata?$select=DatabaseLength";
  for (const organization of [source, target])
    assert.equal((await organization.get(`EntityDefinitions(LogicalName='xx_order')/${label}`)).DatabaseLength, 120);
});

const LOOKUP = (name) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>lookup</Type><LookupStyle>single</LookupStyle><LookupTypes/></attribute>`;
const itemWith = (header, columns = '') =>
  ENTITY.replace('<PrimaryIdAttribute>', `${header}<PrimaryIdAttribute>`).replace(
    '</attributes>',
    `${columns}</attributes>`,
  );

test('functions bound to a user answer when a Solution has a lookup to the user table', async (t) => {
  const relationship =
    '<EntityRelationship Name="x_item_agent"><EntityRelationshipType>OneToMany</EntityRelationshipType><IsCustomizable>1</IsCustomizable><ReferencingEntityName>x_item</ReferencingEntityName><ReferencedEntityName>SystemUser</ReferencedEntityName><ReferencingAttributeName>x_agentid</ReferencingAttributeName></EntityRelationship>';
  const fixture = await sources(t, {
    solution: {
      'Other/Solution.xml': MANIFEST,
      'Other/Relationships/SystemUser.xml': `<EntityRelationships>${relationship}</EntityRelationships>`,
      'Entities/x_item/Entity.xml': itemWith('', LOOKUP('x_agentid')),
    },
  });
  const { get } = await start(t, fixture);
  const { UserId: user } = await get('WhoAmI');
  const { Targets: targets } = await get(
    "EntityDefinitions(LogicalName='x_item')/Attributes(LogicalName='x_agentid')/Microsoft.Dynamics.CRM.LookupAttributeMetadata?$select=Targets",
  );
  assert.deepEqual(targets, ['systemuser']);
  const { RolePrivileges: held } = await get(`systemusers(${user})/Microsoft.Dynamics.CRM.RetrieveUserPrivileges()`);
  assert.ok(held.some(({ PrivilegeName }) => PrivilegeName === 'prvReadx_item'));
  const cast = await get(`systemusers(${user})/Microsoft.Dynamics.CRM.systemuser?$select=systemuserid`);
  assert.equal(cast.systemuserid, user);
});

test('bulk writes of organization-owned rows need no privilege on the organization', async (t) => {
  const role = (names) =>
    `<Role id="{5b000000-0000-4000-8000-000000000001}" name="Item editor"><RolePrivileges>${names.map((name) => `<RolePrivilege name="${name}" level="Global" />`).join('')}</RolePrivileges></Role>`;
  const fixture = await sources(t, {
    solution: {
      'Other/Solution.xml': MANIFEST,
      'Entities/x_item/Entity.xml': itemWith('<OwnershipTypeMask>OrgOwned</OwnershipTypeMask>'),
      'Roles/Item editor.xml': role(['prvReadx_item', 'prvCreatex_item', 'prvWritex_item']),
    },
  });
  const { sim } = await start(t, fixture);
  const { call, get } = await clientOf(sim, ['Item editor']);
  const target = { '@odata.type': 'Microsoft.Dynamics.CRM.x_item' };
  const bulk = async (message, rows) => {
    const answer = await call('POST', `x_items/Microsoft.Dynamics.CRM.${message}`, {
      Targets: rows.map((row) => ({ ...target, ...row })),
    });
    assert.ok([200, 204].includes(answer.status), answer.text);
    return answer.json;
  };
  const { Ids: rows } = await bulk('CreateMultiple', [{ x_name: 'one' }, { x_name: 'two' }]);
  for (const message of ['UpdateMultiple', 'UpsertMultiple']) {
    await bulk(
      message,
      rows.map((x_itemid) => ({ x_itemid, x_name: message })),
    );
    const { value } = await get('x_items?$select=x_name');
    assert.deepEqual(
      value.map((row) => row.x_name),
      [message, message],
    );
  }
});

// @test-kind observation: live list-bg-enhanced c-look, 2026-12-25, two runs: a note's regarding column targets exactly the tables with HasNotes, and the values of IsOptimisticConcurrencyEnabled.
test('table definitions name the tables with notes and with optimistic concurrency', async (t) => {
  const fixture = await sources(t, {
    solution: {
      'Other/Solution.xml': MANIFEST,
      'Entities/x_item/Entity.xml': itemWith('<HasRelatedNotes>True</HasRelatedNotes>'),
    },
  });
  const { get } = await start(t, fixture);
  const { value: tables } = await get(
    'EntityDefinitions?$select=LogicalName,HasNotes,IsOptimisticConcurrencyEnabled,TableType',
  );
  const { Targets: targets } = await get(
    "EntityDefinitions(LogicalName='annotation')/Attributes(LogicalName='objectid')/Microsoft.Dynamics.CRM.LookupAttributeMetadata?$select=Targets",
  );
  const withNotes = tables.filter((table) => table.HasNotes).map((table) => table.LogicalName);
  assert.ok(targets.includes('x_item') && targets.includes('account') && !targets.includes('role'));
  assert.deepEqual(targets, withNotes);
  const concurrency = Object.fromEntries(
    tables.map((table) => [table.LogicalName, table.IsOptimisticConcurrencyEnabled]),
  );
  for (const name of ['account', 'annotation', 'contact', 'role', 'systemuser', 'x_item'])
    assert.equal(concurrency[name], true, name);
  for (const name of ['asyncoperation', 'audit', 'duplicaterule', 'importjob', 'post', 'serviceendpoint'])
    assert.equal(concurrency[name], false, name);
});

// @test-kind compatibility: Microsoft Learn, EntityMetadata.IsConnectionsEnabled (whether connections are enabled for the table) and the connection table reference, which lists the standard tables with connection relationships
test('table definitions say whether connections are enabled, as the import reads it', async (t) => {
  const answers = async (extra) => {
    const solution = { 'Other/Solution.xml': MANIFEST, 'Entities/x_item/Entity.xml': itemWith(extra) };
    const { sim } = await start(t, await sources(t, { solution }));
    const { call, get } = await clientOf(sim, ['System Administrator']);
    const { value: tables } = await get('EntityDefinitions?$select=LogicalName,IsConnectionsEnabled');
    const read = (name) => tables.find((table) => table.LogicalName === name).IsConnectionsEnabled;
    const message = await call(
      'GET',
      "RetrieveEntity(EntityFilters=@f,MetadataId=00000000-0000-0000-0000-000000000000,RetrieveAsIfPublished=true,LogicalName='x_item')?@f=Microsoft.Dynamics.CRM.EntityFilters'Entity'",
    );
    assert.equal(message.status, 200, message.text);
    assert.deepEqual(message.json.EntityMetadata.IsConnectionsEnabled, read('x_item'));
    assert.equal(read('account').Value, true);
    return read('x_item');
  };
  assert.deepEqual(await answers('<IsConnectionsEnabled>1</IsConnectionsEnabled>'), {
    Value: true,
    CanBeChanged: true,
    ManagedPropertyLogicalName: 'canmodifyconnectionsettings',
  });
  assert.equal((await answers('<IsConnectionsEnabled>0</IsConnectionsEnabled>')).Value, false);
  assert.equal((await answers('')).Value, false);
});

// @test-kind observation: live list-bg-enhanced c-look and c-roles, 2026-12-25, two runs: the built-in roles name their template by the same id in every organization.
test('the built-in roles name their role template', async (t) => {
  const { get } = await start(t, await sources(t, { solution: { 'Other/Solution.xml': MANIFEST } }));
  const { value: roles } = await get('roles?$select=name,_roletemplateid_value&$orderby=name');
  assert.deepEqual(
    roles.map((role) => [role.name, role._roletemplateid_value]),
    [
      ['Basic User', '236750cd-45ae-4939-ab12-b24b920ced93'],
      ['System Administrator', '627090ff-40a3-4053-8790-584edc5be201'],
      ['System Customizer', '119f245c-3cc8-4b62-b31c-d1a046ced15d'],
    ],
  );
});

// @test-kind compatibility: Microsoft Learn Role and RoleTemplate entity references, role_template_roles navigation properties and OData $expand.
test('security roles and their built-in templates expand in both directions', async (t) => {
  const { get } = await start(t, await sources(t, { solution: { 'Other/Solution.xml': MANIFEST } }));
  const { value: roles } = await get('roles?$select=name,_roletemplateid_value&$expand=roletemplateid($select=name)');
  assert.equal(roles.length, 3);
  for (const role of roles) {
    assert.equal(role.roletemplateid.name, role.name);
    assert.equal(role.roletemplateid.roletemplateid, role._roletemplateid_value);
  }
  const first = await get(`roles(${roles[0].roleid})/roletemplateid?$select=name`);
  assert.equal(first.roletemplateid, roles[0]._roletemplateid_value);
  const definition = await get(
    "EntityDefinitions(LogicalName='role')?$select=LogicalName&$expand=ManyToOneRelationships",
  );
  const link = definition.ManyToOneRelationships.find((rel) => rel.SchemaName === 'role_template_roles');
  assert.equal(link.ReferencingEntityNavigationPropertyName, 'roletemplateid');
  assert.equal(link.ReferencedEntityNavigationPropertyName, 'role_template_roles');
  const { value: templates } = await get('roletemplates?$select=name&$expand=role_template_roles($select=name)');
  assert.equal(templates.length, 3);
  for (const template of templates)
    assert.deepEqual(
      template.role_template_roles.map(({ name }) => name),
      [template.name],
    );
});

// @test-kind contract: a new organization has no broken link of its own, so findDanglingLookups finds those of a project.
test('the role templates are rows, so only a broken link of a project is reported', async (t) => {
  const { sim, get, call } = await start(t, await sources(t, { solution: { 'Other/Solution.xml': MANIFEST } }));
  const { value: templates } = await get('roletemplates?$select=name&$orderby=name');
  assert.deepEqual(
    templates.map(({ name, roletemplateid }) => [name, roletemplateid]),
    [
      ['Basic User', '236750cd-45ae-4939-ab12-b24b920ced93'],
      ['System Administrator', '627090ff-40a3-4053-8790-584edc5be201'],
      ['System Customizer', '119f245c-3cc8-4b62-b31c-d1a046ced15d'],
    ],
  );
  // Nobody changes them: the table has no privileges of its own.
  const [first] = templates;
  for (const [method, path, body] of [
    ['POST', 'roletemplates', { name: 'Invented' }],
    ['PATCH', `roletemplates(${first.roletemplateid})`, { name: 'Invented' }],
    ['DELETE', `roletemplates(${first.roletemplateid})`],
  ])
    assert.equal((await call(method, path, body)).status, 403, method);
  const definition = await get(
    "EntityDefinitions(LogicalName='roletemplate')?$select=SchemaName,OwnershipType,Privileges",
  );
  assert.deepEqual(
    [definition.SchemaName, definition.OwnershipType, definition.Privileges],
    ['RoleTemplate', 'None', []],
  );
  const state = sim.store.snapshot();
  assert.deepEqual(findDanglingLookups(state), []);
  state.tables.x_item = [{ x_itemid: 'one', x_other: { id: 'absent', logical_name: 'x_item' } }];
  assert.deepEqual(
    findDanglingLookups(state).map(({ table, field }) => [table, field]),
    [['x_item', 'x_other']],
  );
});

test('the account hierarchy works when a Solution contains only a part of the account table', async (t) => {
  const account =
    '<Entity><Name>Account</Name><EntityInfo><entity Name="Account"><EntitySetName>accounts</EntitySetName><attributes><attribute PhysicalName="x_extra"><Name>x_extra</Name><LogicalName>x_extra</LogicalName><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>';
  const { get, call } = await start(
    t,
    await sources(t, { solution: { 'Other/Solution.xml': MANIFEST, 'Entities/Account/Entity.xml': account } }),
  );
  const parent = randomUUID();
  assert.equal((await call('POST', 'accounts', { accountid: parent, name: 'Parent' })).status, 204);
  const child = { name: 'Child', 'parentaccountid@odata.bind': `/accounts(${parent})` };
  assert.equal((await call('POST', 'accounts', child)).status, 204);
  const { value: below } = await get(
    `accounts?$select=name&$filter=Microsoft.Dynamics.CRM.Under(PropertyName='accountid',PropertyValue='${parent}')`,
  );
  assert.deepEqual(
    below.map((row) => row.name),
    ['Child'],
  );
});
