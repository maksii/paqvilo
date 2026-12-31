// @test-kind contract: the rows of a Solution source have the column ismanaged as the rows of an import do (mirage/docs/dataverse-api.md)
// Every component row that a Solution source defines says whether a managed Solution has it. Invented schema and ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zipOf } from '../lib/zip-writer.mjs';
import { id, organization, withSolution } from './support/solution-organization.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const [FORM, VIEW, SCRIPT, APP, MAP, PROCESS] = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id);
const [ASSEMBLY, TYPE, STEP, RULE] = ['d7', 'd8', 'd9', 'da'].map(id);
const names = (name) => `<LocalizedNames><LocalizedName description="${name}" languagecode="1033" /></LocalizedNames>`;
const XAML = '<Activity x:Class="XrmWorkflow" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" />';
const TABLE = `<Entity><Name LocalizedName="Box" OriginalName="Box">xx_box</Name><EntityInfo><entity Name="xx_box"><LocalizedCollectionNames><LocalizedCollectionName description="Boxes" languagecode="1033" /></LocalizedCollectionNames><attributes><attribute PhysicalName="xx_boxId"><Type>primarykey</Type><Name>xx_boxid</Name><LogicalName>xx_boxid</LogicalName></attribute><attribute PhysicalName="xx_name"><Type>nvarchar</Type><Name>xx_name</Name><LogicalName>xx_name</LogicalName><MaxLength>100</MaxLength><DisplayMask>PrimaryName</DisplayMask></attribute></attributes><EntitySetName>xx_boxes</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask></entity></EntityInfo><FormXml><forms type="main"><systemform><formid>{${FORM}}</formid><FormActivationState>1</FormActivationState><form><tabs /></form>${names('Main')}</systemform></forms></FormXml><SavedQueries><savedqueries><savedquery><savedqueryid>{${VIEW}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch></fetchxml><layoutxml><grid name="resultset"><row name="result" id="xx_boxid"><cell name="xx_name" width="100" /></row></grid></layoutxml>${names('Boxes')}</savedquery></savedqueries></SavedQueries></Entity>`;

/** A Solution with one component of each kind. */
function solution({ managed = 0, name = 'ContosoBoxes', rank = 1 } = {}) {
  const roots = `<RootComponent type="1" schemaName="xx_box" behavior="0" /><RootComponent type="61" id="{${SCRIPT}}" behavior="0" />`;
  const step = `<SdkMessageProcessingStep Name="Create of a box" SdkMessageProcessingStepId="{${STEP}}"><SdkMessageName>Create</SdkMessageName><PluginTypeId>${TYPE}</PluginTypeId><PrimaryEntity>xx_box</PrimaryEntity><Stage>40</Stage><Rank>${rank}</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><CustomizationLevel>0</CustomizationLevel><StateCode>1</StateCode><SdkMessageProcessingStepImages><SdkMessageProcessingStepImage><Name>After</Name><EntityAlias>after</EntityAlias><ImageType>1</ImageType></SdkMessageProcessingStepImage></SdkMessageProcessingStepImages></SdkMessageProcessingStep>`;
  const files = {
    '[Content_Types].xml': '<Types />',
    'solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>${managed}</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents>${roots}</RootComponents></SolutionManifest></ImportExportXml>`,
    'customizations.xml': `<ImportExportXml><Entities>${TABLE}</Entities>
<Workflows><Workflow WorkflowId="{${PROCESS}}" Name="Count"><XamlFileName>/Workflows/Count.xaml</XamlFileName><Type>1</Type><Category>0</Category><Mode>0</Mode><Scope>4</Scope><OnDemand>1</OnDemand><PrimaryEntity>xx_box</PrimaryEntity><StateCode>1</StateCode></Workflow></Workflows>
<WebResources><WebResource><WebResourceId>{${SCRIPT}}</WebResourceId><Name>xx_/run.js</Name><DisplayName>Run</DisplayName><WebResourceType>3</WebResourceType><FileName>/WebResources/run</FileName></WebResource></WebResources>
<AppModules><AppModule><UniqueName>xx_boxes</UniqueName><AppModuleId>${APP}</AppModuleId>${names('Boxes')}</AppModule></AppModules>
<AppModuleSiteMaps><AppModuleSiteMap><SiteMapUniqueName>xx_boxes</SiteMapUniqueName><SiteMapId>${MAP}</SiteMapId><SiteMap><Area Id="a"><Group Id="g"><SubArea Id="s" Entity="xx_box" /></Group></Area></SiteMap>${names('Map')}</AppModuleSiteMap></AppModuleSiteMaps>
<SolutionPluginAssemblies><PluginAssembly FullName="Contoso.Boxes, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null" PluginAssemblyId="${ASSEMBLY}"><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType Name="Contoso.Boxes.Stamp" PluginTypeId="${TYPE}" /></PluginTypes></PluginAssembly></SolutionPluginAssemblies>
<SdkMessageProcessingSteps>${step}</SdkMessageProcessingSteps>
<optionsets><optionset Name="xx_size" localizedName="Size"><OptionSetType>picklist</OptionSetType><IsGlobal>1</IsGlobal><options><option value="1"><labels><label description="One" languagecode="1033" /></labels></option></options></optionset></optionsets>
<connectionreferences><connectionreference connectionreferencelogicalname="xx_mail"><connectionreferencedisplayname>Mail</connectionreferencedisplayname><connectorid>/providers/Microsoft.PowerApps/apis/shared_office365</connectorid></connectionreference></connectionreferences></ImportExportXml>`,
    'WebResources/run': '// source',
    'Workflows/Count.xaml': XAML,
    'environmentvariabledefinitions/xx_limit/environmentvariabledefinition.xml':
      '<environmentvariabledefinition schemaname="xx_limit"><defaultvalue>1</defaultvalue><displayname default="Limit" /><type>100000000</type></environmentvariabledefinition>',
    'environmentvariabledefinitions/xx_limit/environmentvariablevalues.json':
      '{"environmentvariablevalues":{"environmentvariablevalue":{"value":"2"}}}',
    'customapis/xx_Count/customapi.xml':
      '<customapi uniquename="xx_Count"><name>Count</name><bindingtype>0</bindingtype><isfunction>0</isfunction></customapi>',
    'customapis/xx_Count/customapirequestparameters/Of/customapirequestparameter.xml':
      '<customapirequestparameter uniquename="Of"><name>Of</name><type>10</type></customapirequestparameter>',
    'customapis/xx_Count/customapiresponseproperties/Total/customapiresponseproperty.xml':
      '<customapiresponseproperty uniquename="Total"><name>Total</name><type>7</type></customapiresponseproperty>',
    'duplicaterules/xx_same/duplicaterule.xml': `<duplicaterule duplicateruleid="${RULE}"><name>Same</name><baseentityname>xx_box</baseentityname><matchingentityname>xx_box</matchingentityname></duplicaterule>`,
  };
  return zipOf(Object.entries(files).map(([file, data]) => ({ name: file, data: Buffer.from(data) })));
}

// The rows of the Solution in each table, by the column that finds them.
const ROWS = {
  systemforms: `formid eq ${FORM}`,
  savedqueries: `savedqueryid eq ${VIEW}`,
  webresourceset: `webresourceid eq ${SCRIPT}`,
  appmodules: `appmoduleid eq ${APP}`,
  sitemaps: `sitemapid eq ${MAP}`,
  workflows: `workflowid eq ${PROCESS}`,
  pluginassemblies: `pluginassemblyid eq ${ASSEMBLY}`,
  plugintypes: `plugintypeid eq ${TYPE}`,
  sdkmessageprocessingsteps: `sdkmessageprocessingstepid eq ${STEP}`,
  sdkmessageprocessingstepimages: "entityalias eq 'after'",
  environmentvariabledefinitions: "schemaname eq 'xx_limit'",
  environmentvariablevalues: "value eq '2'",
  connectionreferences: "connectionreferencelogicalname eq 'xx_mail'",
  customapis: "uniquename eq 'xx_Count'",
  customapirequestparameters: "uniquename eq 'Of'",
  customapiresponseproperties: "uniquename eq 'Total'",
  duplicaterules: "name eq 'Same'",
};
/** The table sets whose rows of the Solution `$filter=ismanaged eq <value>` finds. */
async function found({ call }, value) {
  const sets = [];
  for (const [set, filter] of Object.entries(ROWS)) {
    const all = await call('GET', `${set}?$filter=${filter}`, undefined, 200);
    assert.ok(all.value.length, set);
    const marked = await call('GET', `${set}?$filter=${filter} and ismanaged eq ${value}`, undefined, 200);
    if (marked.value.length === all.value.length) sets.push(set);
  }
  return sets;
}

const ALL = Object.keys(ROWS);
const CHOICE = "GlobalOptionSetDefinitions(Name='xx_size')";
const choiceIsManaged = async ({ call }) =>
  (await call('GET', `${CHOICE}?$select=IsManaged`, undefined, 200)).IsManaged;

test('the rows of an unmanaged source are not managed, and those of a managed source are', async (t) => {
  for (const managed of [0, 1]) {
    const org = await organization(t, [solution({ managed })]);
    assert.deepEqual([await found(org, false), await found(org, true)], managed ? [[], ALL] : [ALL, []]);
    assert.equal(await choiceIsManaged(org), managed === 1);
    // An activated process has a second row, its activation.
    const processes = `workflows?$filter=name eq 'Count' and ismanaged eq ${managed === 1}`;
    assert.equal((await org.call('GET', processes, undefined, 200)).value.length, 2);
  }
});

test('a component that a managed source has stays managed under a later unmanaged source', async (t) => {
  const org = await organization(t, [
    solution({ managed: 1, name: 'ContosoBase' }),
    solution({ name: 'ContosoLater', rank: 7 }),
  ]);
  assert.deepEqual(await found(org, true), ALL);
  assert.equal(await choiceIsManaged(org), true);
  const step = await org.call('GET', `sdkmessageprocessingsteps(${STEP})?$select=rank`, undefined, 200);
  assert.equal(step.rank, 7, 'the later definition');
});

const CHANGES = {
  [`systemforms(${FORM})`]: { description: 'By hand' },
  [`savedqueries(${VIEW})`]: { description: 'By hand' },
  [`webresourceset(${SCRIPT})`]: { displayname: 'By hand' },
  [`appmodules(${APP})`]: { description: 'By hand' },
  [`workflows(${PROCESS})`]: { statecode: 0, statuscode: 1 },
  [`plugintypes(${TYPE})`]: { friendlyname: 'By hand' },
  [`sdkmessageprocessingsteps(${STEP})`]: { statecode: 0, statuscode: 1, rank: 5 },
};
const change = async ({ call }) => {
  for (const [route, columns] of Object.entries(CHANGES)) await call('PATCH', route, columns);
  await call('POST', 'PublishAllXml', {});
};
async function assertChanged({ call }, when) {
  for (const [route, columns] of Object.entries(CHANGES)) {
    const names = Object.keys(columns);
    const row = await call('GET', `${route}?$select=${names}`, undefined, 200);
    assert.deepEqual(Object.fromEntries(names.map((name) => [name, row[name]])), columns, `${when}: ${route}`);
  }
}

const KEYS = {
  ...{ systemforms: 'formid', savedqueries: 'savedqueryid', webresourceset: 'webresourceid' },
  ...{ pluginassemblies: 'pluginassemblyid', customapiresponseproperties: 'customapiresponsepropertyid' },
};

// @test-kind unproven: what an organization lets a person change in a managed component is not recorded for these tables; Mirage keeps the rows of its sources open for changes
test('the rows of a managed source can be changed, exported and deleted', async (t) => {
  const org = await withSolution(t, [solution({ managed: 1 })]);
  await change(org);
  await assertChanged(org, 'changed');
  const { MetadataId } = await org.call(
    'GET',
    "EntityDefinitions(LogicalName='xx_box')?$select=MetadataId",
    undefined,
    200,
  );
  await org.call(
    'POST',
    'AddSolutionComponent',
    {
      ...{ ComponentId: MetadataId, ComponentType: 1, SolutionUniqueName: 'Contoso', AddRequiredComponents: false },
      ...{ DoNotIncludeSubcomponents: false, IncludedComponentSettingsValues: null },
    },
    200,
  );
  const { files } = await org.exported();
  assert.equal(files['customizations.xml'].toString('utf8').match(/By hand/g)?.length, 2, 'the form and the view');
  for (const [set, filter] of Object.entries(ROWS).toReversed()) {
    const { value } = await org.call('GET', `${set}?$filter=${filter}`, undefined, 200);
    // The parts of an earlier one of these rows went with it.
    for (const row of value) await org.call('DELETE', `${set}(${row[KEYS[set] ?? `${set.slice(0, -1)}id`]})`);
    assert.deepEqual((await org.call('GET', `${set}?$filter=${filter}`, undefined, 200)).value, [], set);
  }
});

// @test-kind unproven: what the parameters of an import do to the mark of a row that its archive does not hold is not recorded
test('a value that only the parameters of an import name leaves the row managed', async (t) => {
  const org = await organization(t, [solution({ managed: 1 })]);
  const other = zipOf(
    Object.entries({
      '[Content_Types].xml': '<Types />',
      'solution.xml':
        '<ImportExportXml><SolutionManifest><UniqueName>ContosoOther</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents /></SolutionManifest></ImportExportXml>',
      'customizations.xml': '<ImportExportXml />',
    }).map(([name, data]) => ({ name, data: Buffer.from(data) })),
  );
  await org.call('POST', 'ImportSolution', {
    ...{ CustomizationFile: other.toString('base64'), OverwriteUnmanagedCustomizations: false },
    ...{ PublishWorkflows: false, ImportJobId: id('e1') },
    ComponentParameters: [
      { '@odata.type': 'Microsoft.Dynamics.CRM.environmentvariablevalue', schemaname: 'xx_limit', value: '9' },
      {
        '@odata.type': 'Microsoft.Dynamics.CRM.connectionreference',
        ...{ connectionreferencelogicalname: 'xx_mail', connectionid: 'invented' },
      },
    ],
  });
  const read = async (route) => (await org.call('GET', route, undefined, 200)).value;
  assert.deepEqual(
    (await read('environmentvariablevalues?$select=value,ismanaged')).map((row) => [row.value, row.ismanaged]),
    [['9', true]],
  );
  assert.deepEqual(
    (await read('connectionreferences?$select=connectionid,ismanaged')).map((row) => [row.connectionid, row.ismanaged]),
    [['invented', true]],
  );
});

// @test-kind compatibility: a state file of an earlier version has no ismanaged on the rows of its sources
test('a state without the column gets it, keeps what a person changed and counts nothing as changed', async (t) => {
  const source = solution();
  const org = await organization(t, [source], { stateFile: true });
  await change(org);
  await org.sim.close();
  const file = path.join(org.dir, 'state/state.json');
  const state = await readStateFile(file);
  const withoutMark = (value) => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(withoutMark);
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => name !== 'ismanaged')
        .map(([name, part]) => [name, withoutMark(part)]),
    );
  };
  state.tables = Object.fromEntries(
    Object.entries(state.tables).map(([table, rows]) => [table, table === 'solution' ? rows : withoutMark(rows)]),
  );
  await fs.writeFile(file, JSON.stringify(state));

  const again = await organization(t, [source], { dir: org.dir, stateFile: true });
  assert.deepEqual(await found(again, false), ALL);
  await assertChanged(again, 'after a start with the earlier state');
  for (const table of ['systemform', 'savedquery', 'webresource', 'appmodule', 'sitemap'])
    assert.deepEqual(
      again.sim.store.tableRows(table).map((row) => row.__simVersion),
      state.tables[table].map((row) => row.__simVersion),
      `${table}: no new version`,
    );
  await again.sim.reload();
  const refreshed = again.sim.state().diagnostics.findLast((entry) => entry.code === 'SOURCE_EXTENSIONS_REFRESHED');
  assert.deepEqual(refreshed?.changes ?? {}, {});
  await assertChanged(again, 'after a reload');
});
