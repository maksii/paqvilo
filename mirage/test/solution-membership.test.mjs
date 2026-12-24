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
import { childText, descendants, parseSolutionXml, serializeXml } from '../lib/solution-xml.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { assemblyBase64, fakePublicKey } from './clr-assembly-fixture.mjs';
import { envelope } from '../lib/dataverse-soap-xml.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution } from './support/clr-solution.mjs';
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
const assemblyOf = (version) =>
  assemblyBase64({
    ...{ name: 'Contoso.Rules', version, publicKey: fakePublicKey },
    typeRefs: ['Microsoft.Xrm.Sdk.IPlugin'],
    typeDefs: [{ full: 'Contoso.Rules.Check', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
  });
const ASSEMBLY = assemblyOf('1.0.0.0');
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
// The components with a number of the organization, by the name that solutioncomponentdefinitions has for it.
const OWN_TYPES = {
  ...{ [ID.api]: 'CustomAPI', [ID.parameter]: 'CustomAPIRequestParameter', [ID.property]: 'CustomAPIResponseProperty' },
  [ID.reference]: 'connectionreference',
};
/** The number of each component type in the organization, by its name. */
const typesOf = async (org) =>
  Object.fromEntries(
    (
      await org.call('GET', 'solutioncomponentdefinitions?$select=name,solutioncomponenttype', undefined, 200)
    ).value.map((row) => [row.name, row.solutioncomponenttype]),
  );
const tableId = async (org, table = 'xx_box') =>
  (await org.call('GET', `EntityDefinitions(LogicalName='${table}')?$select=MetadataId`, undefined, 200)).MetadataId;
const publishApp = (org, app = ID.app) =>
  org.call('POST', 'PublishXml', {
    ParameterXml: `<importexportxml><appmodules><appmodule>${app}</appmodule></appmodules></importexportxml>`,
  });

/** The root components of an export: the type with the id, the name or both, as they are written. */
const rootsOf = (xml) =>
  descendants(xml('solution.xml'), 'RootComponent')
    .map(({ attrs }) => [attrs.type, attrs.id, attrs.schemaName].filter(Boolean).join(' '))
    .sort();
// A web resource and an app by their name, an assembly by its id and full name, other rows by their id: as Dataverse exports
// have them. A view has its table there, and the other components have no root component (recorded 2026-12-24, two runs).
const ROOTS = [
  ...['1 xx_box', '61 xx_/run.js', '80 xx_boxes'],
  ...[`29 {${ID.flow}}`, `60 {${ID.form}}`, `92 {${ID.step}}`],
  `91 {${ID.assembly}} Contoso.Rules, Version=1.0.0.0, Culture=neutral, PublicKeyToken=TOKEN`,
].sort();

test('each component row created with the header joins the Solution, and another organization gets it from the export', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  assert.deepEqual(await org.members(), []);
  for (const [set, body] of rows(messageOf(org))) await org.call('POST', set, body, 204, IN_CONTOSO);
  const types = await typesOf(org);
  const setting = (await org.members()).filter((row) => row.startsWith(`${types.AppSetting} `));
  assert.equal(setting.length, 1);
  assert.deepEqual(
    (await org.members()).sort(),
    [
      ...[...TYPED, ...setting, `1 ${await tableId(org)}`],
      ...Object.entries(OWN_TYPES).map(([row, name]) => `${types[name]} ${row}`),
    ].sort(),
  );
  await publishApp(org);

  const { zip, files, xml } = await org.exported();
  assert.deepEqual(
    rootsOf(xml).map((root) => root.replace(/(PublicKeyToken=)[0-9a-f]{16}$/, '$1TOKEN')),
    ROOTS,
  );
  const forms = descendants(xml('solution.xml'), 'RootComponent').filter(({ attrs }) => attrs.type === '60');
  assert.deepEqual(
    forms.map(({ attrs }) => Object.keys(attrs)),
    [['type', 'id']],
  );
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

const root = (type, name, behavior = '0') => ({ type, schemaName: name, behavior });
const rootAttrs = (xml) => descendants(xml('solution.xml'), 'RootComponent').map(({ attrs }) => ({ ...attrs }));
const MASKING = [
  ['maskingrules', { maskingruleid: id('50'), name: 'xx_Digits', regularexpression: '[0-9]', maskedcharacter: '*' }],
  [
    'attributemaskingrules',
    {
      ...{ attributemaskingruleid: id('51'), uniquename: 'xx_box_name', entityname: 'xx_box' },
      ...{ attributelogicalname: 'xx_secret', 'MaskingRuleId@odata.bind': `/maskingrules(${id('50')})` },
    },
  ],
];

// @test-kind observation: recorded 2026-12-24, two runs: each part that the header adds is a component with behavior 0, solutioncomponentdefinitions names the numbers of the organization, and only a web resource, a site map and an app have a root component, by name
test('the parts with files of their own are members without a root component, each in its place of the export', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  const secret = text('xx_secret', { IsSecured: true });
  await org.call('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", secret);
  const SETS = ['webresourceset', 'connectionreferences', 'appmodules'];
  const parts = rows(messageOf(org))
    .filter(([set]) => /^(?:customapi|environmentvariable)/.test(set) || SETS.includes(set))
    .map(([set, { 'PluginTypeId@odata.bind': _type, ...body }]) => [set, body]);
  const map = { sitemapid: id('40'), sitemapname: 'Boxes', sitemapnameunique: 'xx_boxes', sitemapxml: '<SiteMap />' };
  for (const [set, body] of [...parts, ...MASKING, ['sitemaps', map]])
    await org.call('POST', set, body, 204, IN_CONTOSO);

  const types = await typesOf(org);
  const members = (
    await org.call('GET', `solutioncomponents?$filter=_solutionid_value eq ${ID.solution}`, undefined, 200)
  ).value;
  assert.ok(members.every((row) => row.rootcomponentbehavior === 0));
  const typeOf = (row) => members.find((member) => member.objectid === row)?.componenttype;
  assert.deepEqual(
    [ID.variable, ID.value, id('50'), id('51'), ID.script, id('40'), ID.app].map(typeOf),
    [380, 381, 74, 9820, 61, 62, 80],
  );
  for (const [row, name] of Object.entries(OWN_TYPES)) assert.equal(typeOf(row), types[name], name);
  assert.equal(members.filter((row) => row.componenttype === types.AppSetting).length, 1);
  assert.equal(members.length, 12);
  assert.ok([...Object.values(OWN_TYPES), 'AppSetting'].every((name) => types[name] > 10000));

  const unpublished = await org.exported();
  const [script, siteMap] = [root('61', 'xx_/run.js'), root('62', 'xx_boxes')];
  assert.deepEqual(rootAttrs(unpublished.xml), [script, siteMap]);
  assert.deepEqual(descendants(unpublished.xml('customizations.xml'), 'AppModule'), []);
  await publishApp(org);
  const { files, xml } = await org.exported();
  const byType = (a, b) => a.type - b.type;
  assert.deepEqual(rootAttrs(xml).sort(byType), [script, siteMap, root('80', 'xx_boxes')]);
  const names = Object.keys(files).map((name) => name.toLowerCase());
  for (const place of [
    'customapis/xx_do/customapi.xml',
    'customapis/xx_do/customapirequestparameters/note/customapirequestparameter.xml',
    'customapis/xx_do/customapiresponseproperties/answer/customapiresponseproperty.xml',
    'environmentvariabledefinitions/xx_limit/environmentvariabledefinition.xml',
    'environmentvariabledefinitions/xx_limit/environmentvariablevalues.json',
    'maskingrules/xx_digits/maskingrule.xml',
    'maskingrules/xx_digits/attributemaskingrules/xx_box_name/attributemaskingrule.xml',
  ])
    assert.ok(names.includes(place), `${place} in ${names.join(', ')}`);
  for (const [list, node] of [
    ['connectionreferences', 'connectionreference'],
    ['WebResources', 'WebResource'],
    ['AppModuleSiteMaps', 'AppModuleSiteMap'],
    ['AppModules', 'AppModule'],
  ])
    assert.equal(descendants(descendants(xml('customizations.xml'), list)[0], node).length, 1, list);

  // The unmanaged Solution takes none of its parts along.
  await org.call('DELETE', `solutions(${ID.solution})`);
  await org.call('GET', `customapis(${ID.api})`, undefined, 200);
  await org.call('GET', `maskingrules(${id('50')})`, undefined, 200);
});

// @test-kind observation: recorded 2026-12-24, two runs: a view brings its table with behavior 1 and has no root component; the table added with all its parts has behavior 0, and the view is no member any more and stands with the other views of the table
test('a view brings its table without the other parts, and the whole table takes the place of the view', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  const [, view] = rows(messageOf(org)).find(([set]) => set === 'savedqueries');
  await org.call('POST', 'savedqueries', view, 204, IN_CONTOSO);
  await org.call('POST', 'savedqueries', { ...view, savedqueryid: id('52'), name: 'Other boxes' });
  const table = await tableId(org);
  const behaviors = async () =>
    (await org.call('GET', `solutioncomponents?$filter=_solutionid_value eq ${ID.solution}`, undefined, 200)).value
      .map((row) => [row.componenttype, row.objectid, row.rootcomponentbehavior])
      .toSorted(([left], [right]) => left - right);
  assert.deepEqual(await behaviors(), [
    [1, table, 1],
    [26, ID.view, 0],
  ]);
  const viewsOf = (xml) => {
    const [entity, ...others] = descendants(xml('customizations.xml'), 'Entity');
    assert.deepEqual(others, []);
    return descendants(entity, 'savedqueryid').map((node) => node.text.trim());
  };
  const partial = await org.exported();
  assert.deepEqual(rootAttrs(partial.xml), [root('1', 'xx_box', '1')]);
  assert.deepEqual(viewsOf(partial.xml), [`{${ID.view}}`]);
  assert.deepEqual(descendants(partial.xml('customizations.xml'), 'EntityInfo'), []);

  await org.call(
    'POST',
    'AddSolutionComponent',
    {
      ...{ ComponentId: table, ComponentType: 1, SolutionUniqueName: 'Contoso', AddRequiredComponents: false },
      DoNotIncludeSubcomponents: false,
    },
    200,
  );
  assert.deepEqual(await behaviors(), [[1, table, 0]]);
  const whole = await org.exported();
  assert.deepEqual(rootAttrs(whole.xml), [root('1', 'xx_box')]);
  assert.deepEqual(viewsOf(whole.xml).sort(), [`{${ID.view}}`, `{${id('52')}}`].sort());
  assert.ok(descendants(whole.xml('customizations.xml'), 'EntityInfo').length === 1);
});

// @test-kind observation: recorded 2026-12-24, two runs: POST of a web resource, POST and PATCH of an ordinary row with the name of no solution answer 404 0x80040217 and store nothing; an ordinary row with the name of a solution is stored and is no component
test('a name of no Solution refuses the write of a component and of an ordinary row', async (t) => {
  const org = await withSolution(t);
  const missing = { 'MSCRM.SolutionUniqueName': 'NoSuch' };
  const refused = async (method, route, body) => {
    const { error } = await org.call(method, route, body, 404, missing);
    assert.deepEqual(
      [error.code, error.message],
      ['0x80040217', 'The given solution unique name (NoSuch) is not valid'],
      `${method} ${route}`,
    );
  };
  await refused('POST', 'webresourceset', { webresourceid: ID.script, name: 'xx_/lost.js', webresourcetype: 3 });
  await refused('POST', 'accounts', { accountid: id('60'), name: 'Lost' });
  await org.call('GET', `webresourceset(${ID.script})`, undefined, 404);
  await org.call('GET', `accounts(${id('60')})`, undefined, 404);
  await org.call('POST', 'accounts', { accountid: id('61'), name: 'Known' }, 204, IN_CONTOSO);
  assert.deepEqual(await org.members(), []);
  await refused('PATCH', `accounts(${id('61')})`, { name: 'Changed' });
  assert.equal((await org.call('GET', `accounts(${id('61')})`, undefined, 200)).name, 'Known');
  // A DELETE does not read the header (recorded before).
  await org.call('DELETE', `accounts(${id('61')})`, undefined, 204, missing);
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
  // Started twice: the site map of a source stays the same row at the next start.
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

test('a site map is created without a source that has one, and another organization gets it from the export', async (t) => {
  const org = await withSolution(t);
  const map = { sitemapid: id('40'), sitemapname: 'Boxes', sitemapnameunique: 'xx_boxes' };
  const sitemapxml = '<SiteMap><Area Id="first" /></SiteMap>';
  await org.call('POST', 'sitemaps', { ...map, sitemapxml }, 204, IN_CONTOSO);
  const read = (host) => host.call('GET', "sitemaps?$filter=sitemapnameunique eq 'xx_boxes'", undefined, 200);
  const [row] = (await read(org)).value;
  assert.deepEqual([row.sitemapname, row.showhome, row.isappaware], ['Boxes', true, false]);
  assert.deepEqual(await org.members(), [`62 ${map.sitemapid}`]);
  const { zip, xml } = await org.exported();
  assert.deepEqual(rootsOf(xml), ['62 xx_boxes']);
  const [copy] = (await read(await organization(t, [zip]))).value;
  assert.deepEqual([copy.sitemapid, copy.sitemapname], [map.sitemapid, 'Boxes']);
  assert.match(copy.sitemapxml, /<Area Id="first"/);
});

test('an import reads a root component by its id and by its name, and the next export writes each once', async (t) => {
  const org = await withSolution(t);
  for (const [set, body] of rows(messageOf(org)))
    if (['webresourceset', 'appmodules', 'environmentvariabledefinitions'].includes(set))
      await org.call('POST', set, body, 204, IN_CONTOSO);
  await publishApp(org);
  const { files } = await org.exported();
  const named = ['61 xx_/run.js', '80 xx_boxes'];
  const byId = { 61: ID.script, 80: ID.app };
  const manifest = files['solution.xml'].toString('utf8');
  const withIds = manifest.replace(
    /(<RootComponent type="(\d+)") schemaName="[^"]*"/g,
    (_all, start, type) => `${start} id="{${byId[type]}}"`,
  );
  assert.equal(withIds.match(/<RootComponent type="\d+" id=/g).length, 2);
  for (const text of [manifest, withIds]) {
    const zip = zipOf(
      Object.entries(files).map(([name, data]) => ({ name, data: name === 'solution.xml' ? Buffer.from(text) : data })),
    );
    const target = await organization(t);
    await target.call('POST', 'ImportSolution', {
      ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false, ImportJobId: id('41') },
      CustomizationFile: zip.toString('base64'),
    });
    assert.deepEqual(rootsOf((await target.exported()).xml), named, 'imported');
    // A source is exported with the root components that its own file states.
    const source = await organization(t, [zip]);
    assert.deepEqual(
      rootsOf((await source.exported()).xml),
      rootsOf(() => parseSolutionXml(text)),
      'a source',
    );
    assert.ok(source.sim.store.tableRows('environmentvariabledefinition').some((row) => row.schemaname === 'xx_Limit'));
  }
});

// A definition has no id in its file, and nothing on record says which one Dataverse gives it: the test compares by name.
test('an import adds the environment variables of its zip to the organization, once, and they stay after a restart', async (t) => {
  const source = await withSolution(t);
  for (const [set, body] of rows(messageOf(source)))
    if (/^environmentvariable/.test(set)) await source.call('POST', set, body, 204, IN_CONTOSO);
  const { zip } = await source.exported();
  const load = (org, file, status = 204) =>
    org.call(
      'POST',
      'ImportSolution',
      {
        ...{ OverwriteUnmanagedCustomizations: true, PublishWorkflows: false, ImportJobId: randomUUID() },
        CustomizationFile: file.toString('base64'),
      },
      status,
    );
  const read = async (org) =>
    (
      await org.call(
        'GET',
        "environmentvariabledefinitions?$select=environmentvariabledefinitionid,displayname,type,defaultvalue&$filter=schemaname eq 'xx_Limit'&$expand=environmentvariabledefinition_environmentvariablevalue($select=environmentvariablevalueid,value)",
        undefined,
        200,
      )
    ).value.map((row) => ({
      definition: row.environmentvariabledefinitionid,
      texts: [row.displayname, row.type, row.defaultvalue],
      values: row.environmentvariabledefinition_environmentvariablevalue.map((item) => item.value),
      valueIds: row.environmentvariabledefinition_environmentvariablevalue.map(
        (item) => item.environmentvariablevalueid,
      ),
    }));

  const target = await organization(t);
  await load(target, zip);
  const [first, ...others] = await read(target);
  assert.deepEqual([others, first.texts, first.values], [[], ['Limit', 100000000, '5'], ['9']]);
  const solution = target.sim.store.tableRows('solution').find((row) => row.uniquename === 'Contoso').solutionid;
  assert.deepEqual((await target.members(solution)).sort(), [`380 ${first.definition}`, `381 ${first.valueIds[0]}`]);
  await load(target, zip);
  assert.deepEqual(await read(target), [first], 'a second import adds nothing');

  // The export has the value as it is now.
  await target.call('PATCH', `environmentvariablevalues(${first.valueIds[0]})`, { value: '12' });
  await target.sim.close();
  const again = await organization(t, [], { dir: target.dir });
  assert.deepEqual(await read(again), [{ ...first, values: ['12'] }], 'after a restart');
  const third = await organization(t);
  const { zip: changed, files } = await again.exported();
  assert.equal(Object.keys(files).filter((name) => /^environmentvariabledefinitions\//i.test(name)).length, 2);
  await load(third, changed);
  assert.deepEqual((await read(third))[0].values, ['12']);

  // An organization that has the variable keeps its row and the id of it.
  const own = await organization(t);
  const [, definition] = rows(messageOf(own)).find(([set]) => set === 'environmentvariabledefinitions');
  await own.call('POST', 'environmentvariabledefinitions', { ...definition, displayname: 'Own', defaultvalue: '1' });
  await load(own, zip);
  const [kept, ...more] = await read(own);
  assert.deepEqual([more, kept.definition, kept.texts], [[], ID.variable, ['Limit', 100000000, '5']]);

  // A value deleted since leaves the export; the definition stays.
  await again.call('DELETE', `environmentvariablevalues(${first.valueIds[0]})`);
  const rest = await again.exported();
  assert.deepEqual(rootsOf(rest.xml), []);
  assert.equal(Object.keys(rest.files).filter((name) => /^environmentvariabledefinitions\//i.test(name)).length, 1);
});

test('an uninstall takes away the environment variables that a managed import added, and a plain secret is refused', async (t) => {
  const source = await withSolution(t);
  for (const [set, body] of rows(messageOf(source)))
    if (/^environmentvariable/.test(set)) await source.call('POST', set, body, 204, IN_CONTOSO);
  const { files } = await source.exported();
  const variant = (change) =>
    zipOf(Object.entries(files).map(([name, data]) => ({ name, data: Buffer.from(change(data.toString('utf8'))) })));
  const body = (file) => ({
    ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false, ImportJobId: randomUUID() },
    CustomizationFile: file.toString('base64'),
  });
  const target = await organization(t);
  const variables = () =>
    ['environmentvariabledefinition', 'environmentvariablevalue'].map(
      (table) => target.sim.store.tableRows(table).length,
    );
  const secret = variant((text) => text.replace('<type>100000000</type>', '<type>100000005</type>'));
  await target.call('POST', 'ImportSolution', body(secret), 400);
  assert.deepEqual(variables(), [0, 0]);
  await target.call('POST', 'ImportSolution', body(variant((text) => text.replace('<Managed>0<', '<Managed>1<'))));
  assert.deepEqual(variables(), [1, 1]);
  await target.call(
    'DELETE',
    `solutions(${target.sim.store.tableRows('solution').find((row) => row.uniquename === 'Contoso').solutionid})`,
  );
  assert.deepEqual(variables(), [0, 0]);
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

test(
  'SolutionUniqueName of a Create, an Update or an Upsert that a plug-in sends joins the row',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, call } = await clrSolution(t, {
      source: `
  public class Write : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var account = (Entity)ctx.InputParameters["Target"];
    var words = account.GetAttributeValue<string>("description").Split(' ');
    var script = new Entity("webresource", new Guid(words[0] == "Upsert" ? "${id('30')}" : "${ID.script}"));
    script["displayname"] = words[0];
    if (words[0] != "Update") { script["name"] = "xx_/" + words[0] + ".js"; script["webresourcetype"] = new OptionSetValue(3); }
    var request = new OrganizationRequest(words[0]);
    request["Target"] = script;
    if (words.Length > 1) request["SolutionUniqueName"] = words[1];
    try { svc.Execute(request); } catch (Exception error) { account["description"] = error.Message; }
  } }`,
      types: ['Write'],
      steps: [{ n: 50, type: 'Write', message: 'Create', entity: 'account', stage: 20 }],
    });
    await call('POST', 'publishers', { publisherid: ID.publisher, uniquename: 'fabrikam', friendlyname: 'Fabrikam' });
    for (const [solutionid, uniquename] of [
      [ID.solution, 'Fabrikam'],
      [id('20'), 'Litware'],
    ])
      await call('POST', 'solutions', {
        ...{ solutionid, uniquename, friendlyname: uniquename, version: '1.0.0.0' },
        'publisherid@odata.bind': `/publishers(${ID.publisher})`,
      });
    const run = async (description) => {
      const answer = await call('POST', 'accounts?$select=description', { name: 'Contoso', description });
      assert.equal(answer.status, 204, await answer.text());
      return app.store.tableRows('account').at(-1).description;
    };
    const script = (row = ID.script) => app.store.tableRows('webresource').find((item) => item.webresourceid === row);
    const solutions = (script = ID.script) =>
      app.store
        .tableRows('solutioncomponent')
        .filter((row) => row.objectid === script && [ID.solution, id('20')].includes(row.solutionid))
        .map((row) => row.solutionid);
    assert.match(await run('Create Missing'), /The given solution unique name \(Missing\) is not valid/);
    assert.equal(script(), undefined);
    await run('Create Fabrikam');
    assert.deepEqual([script().name, solutions()], ['xx_/Create.js', [ID.solution]]);
    await run('Update');
    assert.deepEqual([script().displayname, solutions()], ['Update', [ID.solution]]);
    assert.match(await run('Update Missing'), /\(Missing\) is not valid/);
    await run('Update Litware');
    assert.deepEqual(solutions(), [ID.solution, id('20')]);
    assert.match(await run('Upsert Missing'), /\(Missing\) is not valid/);
    assert.equal(script(id('30')), undefined);
    await run('Upsert Fabrikam');
    assert.deepEqual(
      [script(id('30')).name, solutions(id('30'))],
      ['xx_/Upsert.js', [ID.solution]],
      'an Upsert that creates',
    );
    await run('Upsert Litware');
    assert.deepEqual(solutions(id('30')), [ID.solution, id('20')], 'an Upsert that updates');
  },
);

// The texts that the rows above can have beside their names: the set, the id column, the row and the columns. Custom APIs,
// references and variables get their ids from the organization that reads them.
const WORDS = 'Former words';
const LABELS = ['displayname', 'description'];
const TEXTS = [
  ['webresourceset', 'webresourceid', `webresourceid eq ${ID.script}`, LABELS],
  ['systemforms', 'formid', `formid eq ${ID.form}`, ['description']],
  ['savedqueries', 'savedqueryid', `savedqueryid eq ${ID.view}`, ['description']],
  ['pluginassemblies', 'pluginassemblyid', `pluginassemblyid eq ${ID.assembly}`, ['description']],
  ['plugintypes', 'plugintypeid', `plugintypeid eq ${ID.type}`, ['workflowactivitygroupname']],
  [
    ...['sdkmessageprocessingsteps', 'sdkmessageprocessingstepid', `sdkmessageprocessingstepid eq ${ID.step}`],
    ['description', 'configuration'],
  ],
  ['customapis', 'customapiid', "uniquename eq 'xx_Do'", LABELS],
  ['customapirequestparameters', 'customapirequestparameterid', "uniquename eq 'Note'", LABELS],
  ['customapiresponseproperties', 'customapiresponsepropertyid', "uniquename eq 'Answer'", LABELS],
  ['connectionreferences', 'connectionreferenceid', "connectionreferencelogicalname eq 'xx_mail'", ['description']],
  [
    ...['environmentvariabledefinitions', 'environmentvariabledefinitionid', "schemaname eq 'xx_Limit'"],
    [...LABELS, 'valueschema'],
  ],
  ['appmodules', 'appmoduleid', `appmoduleid eq ${ID.app}`, ['description']],
];
async function rowsOfTexts(org) {
  const found = [];
  for (const [set, key, filter, columns] of TEXTS) {
    const { value } = await org.call('GET', `${set}?$filter=${filter}`, undefined, 200);
    assert.equal(value.length, 1, set);
    found.push({ set, key, columns, row: value[0] });
  }
  return found;
}
/** Updates each row of TEXTS in the Solution with what `bodyOf(columns)` answers. */
async function patchTexts(org, bodyOf) {
  for (const { set, key, columns, row } of await rowsOfTexts(org))
    await org.call('PATCH', `${set}(${row[key]})`, bodyOf(columns), 204, IN_CONTOSO);
}
const everyText = (value) => (columns) => Object.fromEntries(columns.map((column) => [column, value]));
const countOf = ({ files }, pattern) =>
  Object.entries(files)
    .filter(([name]) => name.endsWith('.xml'))
    .reduce((count, [, data]) => count + (data.toString('utf8').match(pattern)?.length ?? 0), 0);

test('a text that was emptied is written empty and comes back empty, and a text that was never set adds no element', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  for (const [set, body] of rows(messageOf(org))) await org.call('POST', set, body, 204, IN_CONTOSO);
  await org.call('POST', 'PublishAllXml', {}, 204);
  await patchTexts(org, everyText(null));
  const never = await org.exported();
  // The names are always there; the custom API parts, the script and the definition have no description or label of their own.
  const componentsOf = (root) => [
    ...descendants(root, 'systemform'),
    ...descendants(root, 'savedquery'),
    ...descendants(root, 'WebResource'),
    ...descendants(root, 'PluginAssembly'),
    ...descendants(root, 'SdkMessageProcessingStep'),
    ...descendants(root, 'AppModule'),
    ...descendants(root, 'connectionreference'),
  ];
  const documents = Object.keys(never.files).filter((name) =>
    /^(?:customapis|environmentvariabledefinitions)\/.*\.xml$/.test(name),
  );
  assert.equal(documents.length, 4);
  const components = [...componentsOf(never.xml('customizations.xml')), ...documents.map(never.xml)];
  assert.equal(components.length, 11);
  for (const node of components)
    for (const name of ['Descriptions', 'Description', 'description', 'displayname', 'DisplayName', 'valueschema'])
      assert.equal(descendants(node, name).length, 0, `${node.name} ${name}`);
  assert.equal(countOf(never, /<(?:Configuration|WorkflowActivityGroupName)\b/g), 0);

  await patchTexts(org, everyText(WORDS));
  const filled = await org.exported();
  // A label has its text twice, as the default and for the language: two for each custom API part and for the definition.
  const count = countOf(filled, new RegExp(WORDS, 'g'));
  assert.equal(count, TEXTS.flatMap(([, , , names]) => names).length + 8);

  // A row that a Solution brought joins it with an update of nothing: each text of its file stays.
  const second = await organization(t, [filled.zip]);
  await patchTexts(second, () => ({}));
  assert.equal(countOf(await second.exported(), new RegExp(WORDS, 'g')), count);
  await patchTexts(second, everyText(null));
  const emptied = await second.exported();
  assert.equal(countOf(emptied, new RegExp(WORDS, 'g')), 0);
  const third = await organization(t, [emptied.zip]);
  for (const { set, columns: names, row } of await rowsOfTexts(third))
    for (const name of names) assert.equal(row[name] || null, null, `${set} ${name}`);
});

test('a changed view and a changed app of a Solution go into the export instead of their text in the file, also after a restart', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  const parts = Object.fromEntries(rows(messageOf(org)));
  for (const set of ['savedqueries', 'appmodules'])
    await org.call('POST', set, { ...parts[set], description: WORDS }, 204, IN_CONTOSO);
  await org.call('POST', 'PublishAllXml', {}, 204);
  const { zip } = await org.exported();

  const fetchxml = FETCH.replace('</entity>', '<order attribute="xx_name" descending="true" /></entity>');
  const imported = {
    ...{ CustomizationFile: zip.toString('base64'), OverwriteUnmanagedCustomizations: false },
    ...{ PublishWorkflows: false, ImportJobId: id('70') },
  };
  for (const from of ['source', 'import']) {
    const zips = from === 'source' ? [zip] : [];
    let target = await organization(t, zips);
    if (from === 'import') await target.call('POST', 'ImportSolution', imported);
    const check = async (description) => {
      const root = (await target.exported()).xml('customizations.xml');
      const [view] = descendants(root, 'savedquery');
      const [app] = descendants(root, 'AppModule');
      const text = (node, name) => descendants(node, name).map((item) => item.attrs.description);
      assert.deepEqual(text(view, 'LocalizedName'), ['Sorted boxes'], from);
      assert.deepEqual(text(app, 'LocalizedName'), ['Crates'], from);
      assert.equal(descendants(view, 'order').length, 1, from);
      assert.equal(childText(app, 'ClientType'), '2', from);
      for (const node of [view, app]) assert.deepEqual(text(node, 'Description'), [description], from);
    };
    const patch = async (view, app) => {
      await target.call('PATCH', `savedqueries(${ID.view})`, view, 204, IN_CONTOSO);
      await target.call('PATCH', `appmodules(${ID.app})`, app, 204, IN_CONTOSO);
    };
    const description = 'New words';
    await patch({ name: 'Sorted boxes', description, fetchxml }, { name: 'Crates', description, clienttype: 2 });
    await check(description);
    await patch({ description: null }, { description: null });
    await check('');
    await target.sim.close();
    target = await organization(t, zips, { dir: target.dir });
    await check('');
  }
});

// The descriptions that TEXTS has of the components whose rows a Solution source defines.
const DESCRIBED = new Set([
  ...['webresourceset', 'systemforms', 'savedqueries', 'pluginassemblies', 'sdkmessageprocessingsteps'],
  ...['connectionreferences', 'appmodules'],
]);
const descriptionsOf = async (org) =>
  Object.fromEntries(
    (await rowsOfTexts(org)).filter(({ set }) => DESCRIBED.has(set)).map(({ set, row }) => [set, row.description]),
  );
const eachDescribed = (value) => Object.fromEntries([...DESCRIBED].map((set) => [set, value]));

test('a description of a Solution source is read, and the one that a person gave stays after a restart', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  for (const [set, body] of rows(messageOf(org))) await org.call('POST', set, body, 204, IN_CONTOSO);
  await org.call('POST', 'PublishAllXml', {}, 204);
  await patchTexts(org, everyText(WORDS));
  const { zip } = await org.exported();

  const second = await organization(t, [zip]);
  assert.deepEqual(await descriptionsOf(second), eachDescribed(WORDS));
  const reopened = async (from) => {
    await from.sim.close();
    return organization(t, [zip], { dir: from.dir });
  };
  const unchanged = await reopened(second);
  assert.deepEqual(await descriptionsOf(unchanged), eachDescribed(WORDS));
  const describe = async (from, description) => {
    for (const { set, key, row } of await rowsOfTexts(from))
      if (DESCRIBED.has(set)) await from.call('PATCH', `${set}(${row[key]})`, { description });
  };
  await describe(unchanged, 'Own words');
  const changed = await reopened(unchanged);
  assert.deepEqual(await descriptionsOf(changed), eachDescribed('Own words'));
  // The form, the view and the app are exported as they are now without a request that names the Solution.
  assert.equal(countOf(await changed.exported(), /Own words/g), 3);
  await describe(changed, null);
  const emptied = await reopened(await reopened(changed));
  assert.deepEqual(await descriptionsOf(emptied), eachDescribed(null));
});

test('ImportSolution reads the description of a web resource, form, view, app and process', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  const kinds = ['webresourceset', 'systemforms', 'savedqueries', 'appmodules', 'workflows'];
  for (const [set, body] of rows(messageOf(org)).filter(([name]) => kinds.includes(name)))
    await org.call('POST', set, { ...body, description: WORDS }, 204, IN_CONTOSO);
  await org.call('POST', 'PublishAllXml', {}, 204);
  const { zip } = await org.exported();
  const target = await organization(t);
  const importFile = () =>
    target.call('POST', 'ImportSolution', {
      ...{ CustomizationFile: zip.toString('base64'), ImportJobId: randomUUID() },
      ...{ OverwriteUnmanagedCustomizations: true, PublishWorkflows: false },
    });
  await importFile();
  const described = async () => {
    const found = [];
    const flow = ['workflows', 'workflowid', `workflowid eq ${ID.flow}`];
    for (const [set, , filter] of [...TEXTS, flow].filter(([name]) => kinds.includes(name)))
      found.push((await target.call('GET', `${set}?$filter=${filter}`, undefined, 200)).value[0].description);
    return found;
  };
  assert.deepEqual(
    await described(),
    kinds.map(() => WORDS),
  );
  assert.equal(countOf(await target.exported(), new RegExp(WORDS, 'g')), kinds.length);
});

// The components that a start writes again from their source: the set, the id, what a person changes and its value there.
const REWRITTEN = {
  assembly: ['pluginassemblies', ID.assembly, { content: assemblyOf('1.0.0.7'), description: 'Own words' }],
  type: ['plugintypes', ID.type, { friendlyname: 'Own check' }],
  step: [
    'sdkmessageprocessingsteps',
    ID.step,
    { name: 'Own step', rank: 3, configuration: 'lenient', filteringattributes: 'name,telephone1', statecode: 1 },
  ],
  image: ['sdkmessageprocessingstepimages', ID.image, { attributes: 'telephone1' }],
  reference: [
    'connectionreferences',
    ID.reference,
    { connectionreferencedisplayname: 'Own mail', connectionid: 'own' },
  ],
  flow: ['workflows', ID.flow, { description: 'Own words' }],
};
/** What the columns that a person can change have now, by component; the image and the reference have another id in a source. */
const rewritten = async (org) => {
  const found = {};
  for (const [name, [set, key, changes]] of Object.entries(REWRITTEN)) {
    const columns = Object.keys(changes);
    const { value } = await org.call('GET', `${set}?$select=${columns.join(',')}`, undefined, 200);
    const [idColumn] = Object.keys(value[0]).filter((column) => /id$/.test(column) && !columns.includes(column));
    const row = value.find((item) => item[idColumn] === key) ?? value[0];
    assert.ok(row[idColumn] === key || (['image', 'reference'].includes(name) && value.length === 1), name);
    found[name] = Object.fromEntries(columns.map((column) => [column, row[column]]));
    found[name].id = row[idColumn];
  }
  return found;
};

// @test-kind contract: the guide's rule of a changed registration of a Solution source (Components that a request adds): it stays at a start until the source changes that column
test('a changed assembly, step, connection reference or process description stays until its source changes that column', async (t) => {
  const org = await withSolution(t);
  const wanted = ['pluginassemblies', 'plugintypes', 'sdkmessageprocessingsteps', 'sdkmessageprocessingstepimages'];
  for (const [set, body] of rows(messageOf(org)))
    if ([...wanted, 'connectionreferences', 'workflows'].includes(set)) {
      const described = ['workflows', 'pluginassemblies'].includes(set) ? { description: WORDS } : {};
      await org.call('POST', set, { ...body, ...described }, 204, IN_CONTOSO);
    }
  const { files, xml: tree } = await org.exported();
  // A start reads a process from a file of its own, as an unpacked Solution has it.
  const [process] = descendants(tree('customizations.xml'), 'Workflow');
  files['Workflows/Boxflow.json.data.xml'] = Buffer.from(serializeXml(process));
  const source = (change = (xml) => xml) =>
    zipOf(
      Object.entries(files).map(([name, data]) => ({
        name,
        data: name.endsWith('.xml') ? Buffer.from(change(data.toString('utf8'))) : data,
      })),
    );
  let target = await organization(t, [source()]);
  const restart = async (zip) => {
    await target.sim.close();
    target = await organization(t, [zip], { dir: target.dir });
    return rewritten(target);
  };
  const before = await rewritten(target);
  assert.deepEqual([before.assembly.description, before.flow.description], [WORDS, WORDS]);
  const expected = structuredClone(before);
  for (const [name, [set, , changes]] of Object.entries(REWRITTEN)) {
    await target.call('PATCH', `${set}(${before[name].id})`, changes);
    Object.assign(expected[name], changes);
  }
  assert.deepEqual(await rewritten(target), expected);
  assert.deepEqual(await restart(source()), expected);
  assert.deepEqual(await restart(source()), expected, 'a second start');

  // The source changes the rank of the step, the name of the reference and the description of the process: only these are its own.
  const changed = source((xml) =>
    xml.replace('<Rank>7</Rank>', '<Rank>9</Rank>').replaceAll('"Mail"', '"New mail"').replace('>Mail<', '>New mail<'),
  );
  expected.step.rank = 9;
  expected.reference.connectionreferencedisplayname = 'New mail';
  assert.deepEqual(await restart(changed), expected);
  assert.deepEqual(await restart(changed), expected, 'a second start');
});
