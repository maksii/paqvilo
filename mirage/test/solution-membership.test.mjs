// @test-kind contract: Learn "Use optional parameters" (associate a solution component with a solution): a create or an update that names an unmanaged solution adds the component to it, and a managed one is ignored; an export then holds it
// The solution header of a component write: each component row joins the named Solution, the export writes it in the layout
// that a Solution source is read from, and another organization that loads the export has the component.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import { childText, descendants, parseSolutionXml } from '../lib/solution-xml.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { assemblyBase64, fakePublicKey } from './clr-assembly-fixture.mjs';
import { envelope } from '../lib/dataverse-soap-xml.mjs';
import { clientCredentialsCall, clientCredentialsSoap } from './support/web-api.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const IN_CONTOSO = { 'MSCRM.SolutionUniqueName': 'Contoso' };
const id = (digits) => `77777777-7777-4777-8777-${digits.padStart(12, '0')}`;
const ID = {
  ...{ publisher: id('1'), solution: id('2'), script: id('3'), form: id('4'), view: id('5'), flow: id('6') },
  ...{ assembly: id('7'), type: id('8'), step: id('9'), image: id('a'), reference: id('b'), variable: id('c') },
  ...{ value: id('d'), app: id('e'), api: id('f'), parameter: id('10'), property: id('11'), classic: id('12') },
};
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const metadata = (type, body) => ({ '@odata.type': `#Microsoft.Dynamics.CRM.${type}`, ...body });
const text = (SchemaName, extra = {}) =>
  metadata('StringAttributeMetadata', {
    ...{ SchemaName, MaxLength: 100, DisplayName: label(SchemaName), FormatName: { Value: 'Text' } },
    ...{ RequiredLevel: { Value: 'None' }, ...extra },
  });
const TABLE = metadata('EntityMetadata', {
  ...{ SchemaName: 'xx_box', DisplayName: label('Box'), DisplayCollectionName: label('Boxes') },
  ...{ OwnershipType: 'UserOwned', IsActivity: false, HasActivities: false, HasNotes: false },
  Attributes: [text('xx_name', { IsPrimaryName: true })],
});

/** An organization over the Solution files `zips`, with an administrator's `call` that answers the body of the response. */
async function organization(t, zips = [], { dir } = {}) {
  if (!dir) {
    dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-membership-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  }
  const solutionRoots = zips.map((_zip, index) => path.join(dir, `source-${index}.zip`));
  for (const [index, zip] of zips.entries()) await fs.writeFile(solutionRoots[index], zip);
  const variable = `PAQVILO_MEMBERSHIP_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[variable] = 'invented';
  ownedFixture(t).add(() => {
    delete process.env[variable];
  });
  const sim = await createSimulator({
    ...{ runtime: { kind: 'dataverse-api' }, solutionRoots, solutionOrder: 'explicit', port: 0, watch: false },
    stateFile: path.join(dir, 'state/state.json'),
    dataverse: {
      ...{ enabled: true, port: 0 },
      applications: [
        { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
      ],
    },
  });
  ownedFixture(t).add(() => sim.close());
  const send = await clientCredentialsCall(sim.dataverse, APP, 'invented');
  const call = async (method, route, body, status = 204, headers = {}) => {
    const answer = await send(method, route, body, headers);
    const content = await answer.text();
    assert.equal(answer.status, status, `${method} ${route}: ${content}`);
    return content ? JSON.parse(content) : null;
  };
  const post = await clientCredentialsSoap(sim.dataverse, APP, 'invented');
  return {
    dir,
    sim,
    call,
    /** The Execute answer of the message `name` with its typed parameters. */
    soap: async (name, parameters, status = 200) => {
      const items = Object.entries(parameters).map(
        ([key, value]) =>
          `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`,
      );
      const answer = await post(
        'Execute',
        envelope(
          `<svc:Execute xmlns:m="http://schemas.microsoft.com/xrm/2011/Metadata"><svc:request i:type="a:OrganizationRequest"><a:Parameters>${items.join('')}</a:Parameters><a:RequestId i:nil="true"/><a:RequestName>${name}</a:RequestName></svc:request></svc:Execute>`,
        ),
      );
      const content = await answer.text();
      assert.equal(answer.status, status, `${name}: ${content.slice(content.indexOf('<s:Body'))}`);
      return content;
    },
    /** The type and id of each member of `solution`. */
    members: async (solution = ID.solution) =>
      (await call('GET', `solutioncomponents?$filter=_solutionid_value eq ${solution}`, undefined, 200)).value.map(
        (row) => `${row.componenttype} ${row.objectid}`,
      ),
    exported: async (name = 'Contoso') => {
      const answer = await call('POST', 'ExportSolution', { SolutionName: name, Managed: false }, 200);
      const zip = Buffer.from(answer.ExportSolutionFile, 'base64');
      const files = Object.fromEntries(readSolutionAssetEntries(zip).map(({ name, data }) => [name, data]));
      return { zip, files, xml: (file) => parseSolutionXml(files[file].toString('utf8')) };
    },
  };
}

async function withSolution(t, zips, options) {
  const org = await organization(t, zips, options);
  await org.call('POST', 'publishers', {
    ...{ publisherid: ID.publisher, uniquename: 'contoso', friendlyname: 'Contoso', customizationprefix: 'xx' },
    customizationoptionvalueprefix: 10000,
  });
  await org.call('POST', 'solutions', {
    ...{ solutionid: ID.solution, uniquename: 'Contoso', friendlyname: 'Contoso', version: '1.2.0.0' },
    'publisherid@odata.bind': `/publishers(${ID.publisher})`,
  });
  return org;
}

const SCRIPT = Buffer.from('Contoso.run();').toString('base64');
const FORM_XML = '<form><tabs><tab name="general" /></tabs></form>';
const FETCH = '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>';
const LAYOUT =
  '<grid name="resultset" object="1" jump="xx_name" select="1" icon="1" preview="1"><row name="result" id="xx_boxid"><cell name="xx_name" width="300" /></row></grid>';
const FLOW = JSON.stringify({
  properties: { connectionReferences: {}, definition: { triggers: {}, actions: {} } },
  schemaVersion: '1.0.0.0',
});
const ASSEMBLY = assemblyBase64({
  ...{ name: 'Contoso.Rules', version: '1.0.0.0', publicKey: fakePublicKey },
  typeRefs: ['Microsoft.Xrm.Sdk.IPlugin'],
  typeDefs: [{ full: 'Contoso.Rules.Check', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
});
const API_PART = { name: 'xx_Do', displayname: 'Do it', description: 'Does it' };

/** The rows of each component table, as [set, body]; the step needs the platform's ids of its message and filter. */
const rows = ({ message, filter }) => [
  [
    'webresourceset',
    {
      ...{ webresourceid: ID.script, name: 'xx_/run.js', displayname: 'Run', webresourcetype: 3, content: SCRIPT },
    },
  ],
  ['systemforms', { formid: ID.form, name: 'Box form', objecttypecode: 'xx_box', type: 2, formxml: FORM_XML }],
  [
    'savedqueries',
    {
      ...{ savedqueryid: ID.view, name: 'All boxes', returnedtypecode: 'xx_box', querytype: 0 },
      ...{ fetchxml: FETCH, layoutxml: LAYOUT },
    },
  ],
  [
    'workflows',
    { workflowid: ID.flow, name: 'Box flow', category: 5, type: 1, primaryentity: 'none', clientdata: FLOW },
  ],
  ['pluginassemblies', { pluginassemblyid: ID.assembly, content: ASSEMBLY, isolationmode: 2, sourcetype: 0 }],
  [
    'plugintypes',
    {
      ...{ plugintypeid: ID.type, typename: 'Contoso.Rules.Check', name: 'Contoso.Rules.Check', friendlyname: 'Check' },
      'pluginassemblyid@odata.bind': `/pluginassemblies(${ID.assembly})`,
    },
  ],
  [
    'sdkmessageprocessingsteps',
    {
      ...{ sdkmessageprocessingstepid: ID.step, name: 'Check accounts', stage: 40, mode: 0, rank: 7 },
      ...{ filteringattributes: 'name', configuration: 'strict' },
      'sdkmessageid@odata.bind': `/sdkmessages(${message})`,
      'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${filter})`,
      'plugintypeid@odata.bind': `/plugintypes(${ID.type})`,
    },
  ],
  [
    'sdkmessageprocessingstepimages',
    {
      ...{ sdkmessageprocessingstepimageid: ID.image, name: 'Before', entityalias: 'before', imagetype: 0 },
      ...{ messagepropertyname: 'Target', attributes: 'name' },
      'sdkmessageprocessingstepid@odata.bind': `/sdkmessageprocessingsteps(${ID.step})`,
    },
  ],
  [
    'customapis',
    {
      ...{ customapiid: ID.api, uniquename: 'xx_Do', ...API_PART, bindingtype: 0, isfunction: false, isprivate: false },
      allowedcustomprocessingsteptype: 0,
      'PluginTypeId@odata.bind': `/plugintypes(${ID.type})`,
    },
  ],
  [
    'customapirequestparameters',
    {
      ...{ customapirequestparameterid: ID.parameter, uniquename: 'Note', ...API_PART, type: 10, isoptional: true },
      'CustomAPIId@odata.bind': `/customapis(${ID.api})`,
    },
  ],
  [
    'customapiresponseproperties',
    {
      ...{ customapiresponsepropertyid: ID.property, uniquename: 'Answer', ...API_PART, type: 10 },
      'CustomAPIId@odata.bind': `/customapis(${ID.api})`,
    },
  ],
  [
    'connectionreferences',
    {
      ...{ connectionreferenceid: ID.reference, connectionreferencelogicalname: 'xx_mail' },
      connectionreferencedisplayname: 'Mail',
      connectorid: '/providers/Microsoft.PowerApps/apis/shared_office365',
    },
  ],
  [
    'environmentvariabledefinitions',
    {
      ...{ environmentvariabledefinitionid: ID.variable, schemaname: 'xx_Limit', displayname: 'Limit' },
      ...{ type: 100000000, defaultvalue: '5' },
    },
  ],
  [
    'environmentvariablevalues',
    {
      ...{ environmentvariablevalueid: ID.value, schemaname: 'xx_LimitValue', value: '9' },
      'EnvironmentVariableDefinitionId@odata.bind': `/environmentvariabledefinitions(${ID.variable})`,
    },
  ],
  ['appmodules', { appmoduleid: ID.app, name: 'Boxes', uniquename: 'xx_boxes', clienttype: 4 }],
];
const messageOf = ({ sim }) => {
  const message = sim.store.tableRows('sdkmessage').find((row) => row.name === 'Update').sdkmessageid;
  const filter = sim.store
    .tableRows('sdkmessagefilter')
    .find((row) => row.sdkmessageid === message && row.primaryobjecttypecode === 'account').sdkmessagefilterid;
  return { message, filter };
};

const TYPED = [
  ...[`61 ${ID.script}`, `60 ${ID.form}`, `26 ${ID.view}`, `29 ${ID.flow}`, `91 ${ID.assembly}`, `92 ${ID.step}`],
  ...[`380 ${ID.variable}`, `381 ${ID.value}`, `80 ${ID.app}`],
];

test('each component row created with the header joins the Solution, and another organization gets it from the export', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  assert.deepEqual(await org.members(), []);
  for (const [set, body] of rows(messageOf(org))) await org.call('POST', set, body, 204, IN_CONTOSO);
  assert.deepEqual((await org.members()).sort(), [...TYPED].sort());

  const { zip, files, xml } = await org.exported();
  const roots = descendants(xml('solution.xml'), 'RootComponent').map(({ attrs }) => `${attrs.type} ${attrs.id}`);
  assert.deepEqual(roots.sort(), TYPED.map((item) => item.replace(/ (.*)/, ' {$1}')).sort());
  // A ZIP keeps the definition of a flow in customizations.xml and its content in a file of its own.
  const [flow] = descendants(xml('customizations.xml'), 'Workflow');
  assert.deepEqual([flow.attrs.WorkflowId, flow.attrs.Name], [`{${ID.flow}}`, 'Box flow']);
  assert.equal(files[childText(flow, 'JsonFileName').slice(1)].toString('utf8'), FLOW);
  const target = await organization(t, [zip]);
  const read = (route) => target.call('GET', route, undefined, 200);
  const first = async (route) => (await read(route)).value[0];
  assert.equal((await read(`webresourceset(${ID.script})`)).content, SCRIPT);
  assert.match((await read(`systemforms(${ID.form})`)).formxml, /<tab name="general"/);
  assert.match((await read(`savedqueries(${ID.view})`)).fetchxml, /<attribute name="xx_name"/);
  assert.equal((await read(`pluginassemblies(${ID.assembly})`)).content, ASSEMBLY);
  assert.equal((await read(`plugintypes(${ID.type})`)).typename, 'Contoso.Rules.Check');
  const step = await read(`sdkmessageprocessingsteps(${ID.step})`);
  assert.deepEqual(
    [step.stage, step.rank, step.filteringattributes, step.configuration, step._sdkmessagefilterid_value],
    [40, 7, 'name', 'strict', messageOf(target).filter],
  );
  assert.equal((await first('sdkmessageprocessingstepimages')).entityalias, 'before');
  const api = await first("customapis?$filter=uniquename eq 'xx_Do'");
  assert.deepEqual([api.displayname, api._plugintypeid_value], ['Do it', ID.type]);
  assert.equal((await first("customapirequestparameters?$filter=uniquename eq 'Note'")).isoptional, true);
  assert.equal((await first("customapiresponseproperties?$filter=uniquename eq 'Answer'")).type, 10);
  assert.equal((await first('connectionreferences')).connectionreferencedisplayname, 'Mail');
  assert.equal((await first("environmentvariabledefinitions?$filter=schemaname eq 'xx_Limit'")).defaultvalue, '5');
  assert.equal((await first('environmentvariablevalues')).value, '9');
  assert.equal((await read(`appmodules(${ID.app})`)).uniquename, 'xx_boxes');
});

test('an update joins the Solution, a managed one does not take the row, and a key does not bring its table', async (t) => {
  const org = await withSolution(t);
  const script = { name: 'xx_/late.js', displayname: 'Late', webresourcetype: 3, content: SCRIPT };
  await org.call('POST', 'webresourceset', { webresourceid: ID.script, ...script });
  assert.deepEqual(await org.members(), []);
  await org.call('PATCH', `webresourceset(${ID.script})`, { displayname: 'Later' }, 204, IN_CONTOSO);
  assert.deepEqual(await org.members(), [`61 ${ID.script}`]);

  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  const table = (await org.call('GET', "EntityDefinitions(LogicalName='xx_box')?$select=MetadataId", undefined, 200))
    .MetadataId;
  assert.ok((await org.members()).includes(`1 ${table}`));
  await org.call('POST', 'solutions', {
    ...{ solutionid: id('20'), uniquename: 'Fabrikam', friendlyname: 'Fabrikam', version: '1.0.0.0' },
    'publisherid@odata.bind': `/publishers(${ID.publisher})`,
  });
  const inFabrikam = { 'MSCRM.SolutionUniqueName': 'Fabrikam' };
  const key = { SchemaName: 'xx_ByName', DisplayName: label('By name'), KeyAttributes: ['xx_name'] };
  await org.call('POST', "EntityDefinitions(LogicalName='xx_box')/Keys", key, 204, inFabrikam);
  assert.ok(!(await org.members(id('20'))).includes(`1 ${table}`));

  const fabrikam = org.sim.store.tableRows('solution').find((row) => row.solutionid === id('20'));
  org.sim.store.transact(() => {
    fabrikam.ismanaged = true;
  });
  const before = await org.members(id('20'));
  await org.call('PATCH', `webresourceset(${ID.script})`, { displayname: 'Last' }, 204, inFabrikam);
  assert.deepEqual(await org.members(id('20')), before);
});

test('an export holds a column of a table outside the Solution without the rest of that table', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', "EntityDefinitions(LogicalName='account')/Attributes", text('xx_colour'), 204, IN_CONTOSO);
  const { zip, xml } = await org.exported();
  const [root] = descendants(xml('solution.xml'), 'RootComponent').map(({ attrs }) => attrs);
  assert.deepEqual([root.type, root.schemaName, root.behavior], ['1', 'account', '1']);
  const columns = descendants(xml('customizations.xml'), 'attribute').map(({ attrs }) => attrs.PhysicalName);
  assert.deepEqual(columns, ['xx_colour']);
  const target = await organization(t);
  await target.call('POST', 'ImportSolution', {
    ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false, ImportJobId: id('30') },
    CustomizationFile: zip.toString('base64'),
  });
  const read = "EntityDefinitions(LogicalName='account')/Attributes(LogicalName='xx_colour')?$select=LogicalName";
  assert.equal((await target.call('GET', read, undefined, 200)).LogicalName, 'xx_colour');
});

test('an updated site map joins the Solution, and the export holds its present areas', async (t) => {
  const manifest =
    '<ImportExportXml><SolutionManifest><UniqueName>Fabrikam</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>';
  const customizations = `<ImportExportXml><AppModules><AppModule><AppModuleId>{${ID.app}}</AppModuleId><UniqueName>xx_boxes</UniqueName></AppModule></AppModules><AppModuleSiteMaps><AppModuleSiteMap><SiteMapUniqueName>xx_boxes</SiteMapUniqueName><SiteMap><Area Id="first" /></SiteMap></AppModuleSiteMap></AppModuleSiteMaps></ImportExportXml>`;
  const archive = zipOf([
    { name: 'solution.xml', data: Buffer.from(manifest) },
    { name: 'customizations.xml', data: Buffer.from(customizations) },
    { name: '[Content_Types].xml', data: Buffer.from('<Types />') },
  ]);
  // The site map table comes with the first source that has one; its privileges are seeded at the next start.
  const first = await organization(t, [archive]);
  await first.sim.close();
  const org = await withSolution(t, [archive], { dir: first.dir });
  const [{ sitemapid }] = (await org.call('GET', 'sitemaps', undefined, 200)).value;
  const sitemapxml = '<SiteMap><Area Id="second" /></SiteMap>';
  await org.call('PATCH', `sitemaps(${sitemapid})`, { sitemapxml }, 204, IN_CONTOSO);
  assert.deepEqual(await org.members(), [`62 ${sitemapid}`]);
  const [node] = descendants((await org.exported()).xml('customizations.xml'), 'AppModuleSiteMap');
  assert.equal(childText(node, 'SiteMapUniqueName'), 'xx_boxes');
  assert.deepEqual(
    descendants(node, 'Area').map(({ attrs }) => attrs.Id),
    ['second'],
  );
});

test('a deleted component leaves the export', async (t) => {
  const org = await withSolution(t);
  const script = { name: 'xx_/gone.js', displayname: 'Gone', webresourcetype: 3, content: SCRIPT };
  await org.call('POST', 'webresourceset', { webresourceid: ID.script, ...script }, 204, IN_CONTOSO);
  await org.call('DELETE', `webresourceset(${ID.script})`);
  const { files, xml } = await org.exported();
  assert.deepEqual(descendants(xml('solution.xml'), 'RootComponent'), []);
  assert.ok(!Object.keys(files).some((name) => name.startsWith('WebResources/')));
});

const IN_CONTOSO_SOAP = { SolutionUniqueName: '<b:value i:type="c:string">Contoso</b:value>' };
const soapString = (value) => `<b:value i:type="c:string">${value}</b:value>`;
const soapLabel = (tag, value) =>
  `<m:${tag}><a:LocalizedLabels><a:LocalizedLabel><a:Label>${value}</a:Label><a:LanguageCode>1033</a:LanguageCode></a:LocalizedLabel></a:LocalizedLabels></m:${tag}>`;
const soapEntity = (logical, row, attributes) =>
  `<b:value i:type="a:Entity"><a:Attributes>${Object.entries(attributes)
    .map(
      ([key, value]) => `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`,
    )
    .join('')}</a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/><a:Id>${row}</a:Id><a:KeyAttributes/>` +
  `<a:LogicalName>${logical}</a:LogicalName><a:RelatedEntities/><a:RowVersion i:nil="true"/></b:value>`;

test('SolutionUniqueName of an Organization Service request joins the row, table, column and choice it writes', async (t) => {
  const org = await withSolution(t);
  const script = (name) => ({
    ...{ name: soapString(name), displayname: soapString('Run'), content: soapString(SCRIPT) },
    webresourcetype: '<b:value i:type="a:OptionSetValue"><a:Value>3</a:Value></b:value>',
  });
  await org.soap('Create', { Target: soapEntity('webresource', ID.script, script('xx_/one.js')), ...IN_CONTOSO_SOAP });
  assert.deepEqual(await org.members(), [`61 ${ID.script}`]);
  await org.soap('Create', { Target: soapEntity('webresource', ID.form, script('xx_/two.js')) });
  assert.equal((await org.members()).length, 1);
  const renamed = soapEntity('webresource', ID.form, { displayname: soapString('Two') });
  await org.soap('Update', { Target: renamed, ...IN_CONTOSO_SOAP });
  assert.ok((await org.members()).includes(`61 ${ID.form}`));

  const names = `${soapLabel('DisplayName', 'Box')}${soapLabel('DisplayCollectionName', 'Boxes')}`;
  await org.soap('CreateEntity', {
    Entity: `<b:value i:type="m:EntityMetadata"><m:SchemaName>xx_box</m:SchemaName>${names}<m:OwnershipType>UserOwned</m:OwnershipType><m:IsActivity>false</m:IsActivity></b:value>`,
    PrimaryAttribute: `<b:value i:type="m:StringAttributeMetadata"><m:SchemaName>xx_name</m:SchemaName>${soapLabel('DisplayName', 'Name')}<m:IsPrimaryName>true</m:IsPrimaryName><m:MaxLength>100</m:MaxLength></b:value>`,
    HasNotes: '<b:value i:type="c:boolean">false</b:value>',
    HasActivities: '<b:value i:type="c:boolean">false</b:value>',
    ...IN_CONTOSO_SOAP,
  });
  const metadataId = async (route) => (await org.call('GET', `${route}?$select=MetadataId`, undefined, 200)).MetadataId;
  assert.ok((await org.members()).includes(`1 ${await metadataId("EntityDefinitions(LogicalName='xx_box')")}`));
  await org.soap('CreateAttribute', {
    EntityName: soapString('account'),
    Attribute: `<b:value i:type="m:IntegerAttributeMetadata"><m:SchemaName>xx_size</m:SchemaName>${soapLabel('DisplayName', 'Size')}<m:MinValue>0</m:MinValue><m:MaxValue>9</m:MaxValue></b:value>`,
    ...IN_CONTOSO_SOAP,
  });
  const column = await metadataId("EntityDefinitions(LogicalName='account')/Attributes(LogicalName='xx_size')");
  assert.ok((await org.members()).includes(`2 ${column}`));

  const role = id('40');
  await org.call('POST', 'roles', { roleid: role, name: 'Box reader' });
  const { privilegeid } = org.sim.store.tableRows('privilege').find((row) => row.name === 'prvReadAccount');
  await org.call('POST', `roles(${role})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, {
    Privileges: [
      {
        PrivilegeId: privilegeid,
        Depth: 'Basic',
        BusinessUnitId: org.sim.store.tableRows('businessunit')[0].businessunitid,
      },
    ],
  });
  assert.ok(!(await org.members()).includes(`20 ${role}`));
  const guid = (value) => `<b:value i:type="e:guid">${value}</b:value>`;
  await org.soap('RemovePrivilegeRole', { RoleId: guid(role), PrivilegeId: guid(privilegeid), ...IN_CONTOSO_SOAP });
  assert.ok((await org.members()).includes(`20 ${role}`));

  const choice = metadata('OptionSetMetadata', {
    ...{ Name: 'xx_colours', OptionSetType: 'Picklist', DisplayName: label('Colours'), IsGlobal: true },
    Options: [{ Value: 1, Label: label('Red') }],
  });
  await org.call('POST', 'GlobalOptionSetDefinitions', choice);
  const set = await metadataId("GlobalOptionSetDefinitions(Name='xx_colours')");
  assert.ok(!(await org.members()).includes(`9 ${set}`));
  const blue = { OptionSetName: 'xx_colours', Value: 2, Label: label('Blue'), SolutionUniqueName: 'Contoso' };
  await org.call('POST', 'InsertOptionValue', blue, 200);
  assert.ok((await org.members()).includes(`9 ${set}`));
});

test('an Organization Service request that names no Solution of the organization is refused', async (t) => {
  const org = await withSolution(t);
  const Target = soapEntity('webresource', ID.script, { name: soapString('xx_/one.js') });
  const fault = await org.soap('Create', { Target, SolutionUniqueName: soapString('Missing') }, 500);
  assert.match(fault, /Missing/);
  assert.equal(
    org.sim.store.tableRows('webresource').some((row) => row.webresourceid === ID.script),
    false,
  );
});
