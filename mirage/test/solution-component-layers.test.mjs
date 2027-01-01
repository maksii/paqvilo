// @test-kind contract: a component that several Solution layers export is one component, and the later layer's definition is in effect (https://learn.microsoft.com/power-platform/alm/solution-layers-alm); the Solutions are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { processActionRows } from '../lib/custom-process-actions.mjs';
import { solutionPluginRows } from '../lib/dataverse-plugin-registration.mjs';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import {
  currentInventory,
  inventoryRecord,
  mergeCanvasLayers,
  securityDefinitions,
} from '../lib/solution-inventory.mjs';
import { customConnectorsOf } from '../lib/custom-connector.mjs';
import { loadOrganizationSources } from '../lib/solution-runtime-source.mjs';
import { scanSolutionSources } from '../lib/solution-schema.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const id = (kind, number) => `${kind}0000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const BACKGROUND = id(3, 1),
  REALTIME = id(3, 2),
  ACTION = id(3, 3),
  TYPE = id(1, 2),
  APPLICATION = id(9, 1),
  MESSAGE = id(4, 1),
  ACCOUNT = id(2, 999);
const SECRET = 'PAQVILO_TEST_LAYERS_SECRET';

const argument = (name) => `<x:Property Name="${name}" Type="InArgument(x:String)" />`;
const activity = (members, body = '') =>
  `<Activity x:Class="XrmWorkflow" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:scg="clr-namespace:System.Collections.Generic;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members>${members}</x:Members><mxswa:Workflow>${body}</mxswa:Workflow></Activity>`;
const ENTITIES =
  '<x:Property Name="InputEntities" Type="InArgument(scg:IDictionary(x:String, mxs:Entity))" /><x:Property Name="CreatedEntities" Type="InArgument(scg:IDictionary(x:String, mxs:Entity))" />';
const CREATED = '[CreatedEntities(&quot;contact#Temp&quot;)]';
const CREATE_CONTACT = activity(
  ENTITIES,
  `<Sequence DisplayName="CreateStep1"><Assign To="${CREATED}" Value="[New Entity(&quot;contact&quot;)]" /><mxswa:CreateEntity DisplayName="CreateStep1" Entity="${CREATED}" EntityName="contact" /></Sequence>`,
);
const workflow = (workflowId, name, columns) =>
  `<Workflow WorkflowId="{${workflowId}}" Name="${name}"><XamlFileName>/Workflows/${name}.xaml</XamlFileName><Type>1</Type>${columns}<StateCode>1</StateCode><StatusCode>2</StatusCode><PrimaryEntity>account</PrimaryEntity></Workflow>`;
const manifest = (name, prefix = 'x') =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version>${prefix ? `<Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>${prefix}</CustomizationPrefix></Publisher>` : ''}</SolutionManifest></ImportExportXml>`;
const actionFiles = (names) => ({
  'Workflows/DoWork.xaml': activity(names.map(argument).join('')),
  'Workflows/DoWork.xaml.data.xml': workflow(ACTION, 'DoWork', '<UniqueName>DoWork</UniqueName><Category>3</Category>'),
});
// The same components in both layers. Layer 2 gives the action a second argument.
const layer = (number) => ({
  'Other/Solution.xml': manifest(`Contoso${number}`),
  'Workflows/Welcome.xaml': CREATE_CONTACT,
  'Workflows/Welcome.xaml.data.xml': workflow(
    BACKGROUND,
    'Welcome',
    '<Category>0</Category><Mode>0</Mode><Scope>4</Scope><TriggerOnCreate>1</TriggerOnCreate>',
  ),
  'Workflows/Now.xaml': CREATE_CONTACT,
  'Workflows/Now.xaml.data.xml': workflow(
    REALTIME,
    'Now',
    '<Category>0</Category><Mode>1</Mode><RunAs>1</RunAs><Scope>4</Scope><TriggerOnCreate>1</TriggerOnCreate><CreateStage>40</CreateStage>',
  ),
  ...actionFiles(number === 1 ? ['Note'] : ['Note', 'Extra']),
});
const steps = (count) => ({
  'PluginAssemblies/Contoso/Contoso.xml': `<PluginAssembly PluginAssemblyId="{${id(1, 1)}}"><Name>Contoso</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/PluginAssemblies/Contoso/Contoso.dll</FileName><PluginTypes><PluginType PluginTypeId="{${TYPE}}"><TypeName>Contoso.Step</TypeName></PluginType></PluginTypes></PluginAssembly>`,
  ...Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `SdkMessageProcessingSteps/${index}.xml`,
      `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${id(2, index)}}"><Name>Step ${index}</Name><PluginTypeId>${TYPE}</PluginTypeId><SdkMessageName>Update</SdkMessageName><PrimaryEntity>contact</PrimaryEntity><Stage>40</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`,
    ]),
  ),
});

// Writes the layers and answers their folders, lowest first.
async function layersOn(t, layers) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'component-layers-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const roots = [];
  for (const [index, files] of layers.entries()) {
    const folder = path.join(root, `s${index + 1}`);
    roots.push(folder);
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
      await fs.writeFile(path.join(folder, name), content);
    }
  }
  return { root, roots };
}

async function project(t, layers) {
  const { root, roots } = await layersOn(t, layers);
  process.env[SECRET] = 'local-test-secret';
  t.after(() => delete process.env[SECRET]);
  return async () => {
    const runtime = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      solutionRoots: roots,
      projectRoot: root,
      stateFile: path.join(root, 'state.json'),
      port: 0,
      watch: false,
      dataverse: {
        enabled: true,
        tls: false,
        tds: { enabled: false },
        applications: [
          {
            appId: APPLICATION,
            displayName: 'Contoso app',
            secretEnvironmentVariable: SECRET,
            roles: ['System Administrator'],
          },
        ],
      },
    });
    ownedFixture(t).add(() => runtime.close());
    return runtime;
  };
}

async function client({ dataverse: { origin, authority } }) {
  const answer = await fetch(`${authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APPLICATION,
      client_secret: process.env[SECRET],
      scope: `${origin}/.default`,
    }),
  });
  const { access_token: token } = await answer.json();
  return async (method, suffix, body) => {
    const response = await fetch(`${origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text && JSON.parse(text) };
  };
}

const tableOf = (runtime, table) => runtime.store.snapshot({ tables: [table] }).tables[table] ?? [];
const repeated = (rows, column) => rows.length - new Set(rows.map((row) => row[column])).size;

// Counts the rows every store writes, by table, until the returned function answers them.
function countWrites(t) {
  let counts = {};
  for (const name of ['insertRow', 'removeRow', 'writeRow', 'mutateRow']) {
    const original = DataStore.prototype[name];
    t.mock.method(DataStore.prototype, name, function (table, ...rest) {
      counts[table] = (counts[table] ?? 0) + 1;
      return original.call(this, table, ...rest);
    });
  }
  return () => {
    const seen = counts;
    counts = {};
    return seen;
  };
}

test('a workflow and an action of two layers are one, as the later layer defines them', async (t) => {
  const start = await project(t, [layer(1), layer(2)]);
  const runtime = await start();
  const workflows = tableOf(runtime, 'workflow');
  assert.equal(workflows.length, 6, 'three definitions, each with its activation');
  assert.equal(repeated(workflows, 'workflowid'), 0);
  const call = await client(runtime);
  assert.equal((await call('POST', 'accounts', { accountid: ACCOUNT, name: 'Contoso' })).status, 204);
  await runtime.settle();
  const contacts = (await call('GET', 'contacts?$select=contactid')).body.value;
  assert.equal(contacts.length, 2, 'one of the background workflow and one of the real-time workflow');
  assert.equal(repeated(tableOf(runtime, 'sdkmessagefilter'), 'sdkmessagefilterid'), 0);
  const url = `accounts(${ACCOUNT})/Microsoft.Dynamics.CRM.x_DoWork`;
  assert.equal((await call('POST', url, { Note: 'a', Extra: 'b' })).status, 204);
});

test('a real-time workflow of two layers runs once', async (t) => {
  const files = (number) =>
    Object.fromEntries(Object.entries(layer(number)).filter(([name]) => !name.includes('Welcome')));
  const runtime = await (await project(t, [files(1), files(2)]))();
  const call = await client(runtime);
  assert.equal((await call('POST', 'accounts', { accountid: ACCOUNT, name: 'Contoso' })).status, 204);
  assert.equal((await call('GET', 'contacts?$select=contactid')).body.value.length, 1);
});

test('a later layer without the XAML file or the publisher prefix keeps those of the earlier layer', async (t) => {
  const definition = layer(2)['Workflows/DoWork.xaml.data.xml'].replace(
      '<UniqueName>',
      `<SdkMessageId>{${MESSAGE}}</SdkMessageId><UniqueName>`,
    ),
    lower = { ...layer(1), 'Workflows/DoWork.xaml.data.xml': definition },
    upper = {
      'Other/Solution.xml': manifest('Contoso2', null),
      'Workflows/DoWork.xaml.data.xml': definition.replace('Name="DoWork"', 'Name="Two"'),
    };
  const runtime = await (await project(t, [lower, upper]))();
  assert.equal(tableOf(runtime, 'workflow').find((row) => row.workflowid === ACTION).name, 'Two');
  const [row] = processActionRows(runtime.store);
  assert.equal(row.uniquename, 'x_DoWork');
  assert.deepEqual(
    row.requestParameters.map((item) => item.uniquename),
    ['Note'],
  );
  const { roots } = await layersOn(t, [lower, upper]);
  const { messages } = importSolutionPlugins((await scanSolutionSources(roots)).layers);
  assert.equal(messages.find((message) => message.id === MESSAGE).name, 'x_DoWork');
});

test('a state with double workflow and message filter rows is repaired once', async (t) => {
  const start = await project(t, [layer(1), layer(2)]);
  const first = await start();
  const lower = tableOf(first, 'workflow').map((row) => ({ ...row, name: `${row.name} of layer 1` }));
  const [filter] = tableOf(first, 'sdkmessagefilter');
  await first.store.transact(() => {
    for (const row of lower) first.store.insertRow('workflow', first.store.state.tables.workflow, row);
    first.store.insertRow('sdkmessagefilter', first.store.state.tables.sdkmessagefilter, { ...filter });
  });
  assert.equal(repeated(tableOf(first, 'workflow'), 'workflowid'), 6);
  await first.close();
  const writes = countWrites(t);
  const second = await start();
  assert.equal(repeated(tableOf(second, 'workflow'), 'workflowid'), 0);
  assert.equal(repeated(tableOf(second, 'sdkmessagefilter'), 'sdkmessagefilterid'), 0);
  assert.ok(tableOf(second, 'workflow').every((row) => !row.name.endsWith('layer 1')));
  await second.close();
  assert.ok(writes().workflow > 0);
  await (await start()).close();
  const { workflow: workflowWrites = 0, sdkmessagefilter: filterWrites = 0 } = writes();
  assert.deepEqual([workflowWrites, filterWrites], [0, 0]);
});

test('the signature of an action is read once per XAML text', () => {
  const definition = (xaml, uniquename) => ({
    workflowid: ACTION,
    category: 3,
    type: 1,
    statecode: 1,
    uniquename,
    primaryentity: 'account',
    xaml,
  });
  const rows = [definition(activity(argument('One')), 'a'), definition(activity(argument('Two')), 'b')];
  const store = { state: { dataverse: { processActionMessages: { [ACTION]: 'x_DoWork' } } }, tableRows: () => rows };
  const signatures = () => processActionRows(store).map((row) => row.requestParameters);
  const [one, two] = signatures();
  assert.deepEqual([one[0].uniquename, two[0].uniquename], ['One', 'Two']);
  const again = signatures();
  assert.ok(again[0] === one && again[1] === two, 'two texts of one id do not replace each other');
  // Texts that no definition holds any more are dropped, and a returning one is read again.
  const first = rows[0].xaml;
  for (const name of ['Three', 'Four', 'Five', 'Six']) {
    rows[0] = definition(activity(argument(name)), 'a');
    assert.equal(signatures()[0][0].uniquename, name);
  }
  rows[0] = definition(first, 'a');
  assert.equal(signatures()[0][0].uniquename, 'One');
});

test('a write reads the actions as often with many plug-in steps as with few', async (t) => {
  const reads = [];
  for (const count of [2, 40]) {
    const runtime = await (await project(t, [{ ...layer(1), ...steps(count) }, layer(2)]))();
    const call = await client(runtime);
    const original = DataStore.prototype.tableRows;
    let seen = 0;
    t.mock.method(DataStore.prototype, 'tableRows', function (table, ...rest) {
      if (table === 'customapi') seen++;
      return original.call(this, table, ...rest);
    });
    assert.equal((await call('POST', 'accounts', { accountid: ACCOUNT, name: 'Contoso' })).status, 204);
    await runtime.settle();
    t.mock.restoreAll();
    reads.push(seen);
    await runtime.close();
  }
  assert.ok(reads[0] > 0);
  assert.equal(reads[1], reads[0]);
});

const API = id(7, 1);
const table =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>';
const condition = (column) =>
  `<duplicaterulecondition><baseattributename>${column}</baseattributename><matchingattributename>${column}</matchingattributename><operatorcode>0</operatorcode><operatorparam>0</operatorparam><ignoreblankvalues>0</ignoreblankvalues></duplicaterulecondition>`;
const components = (number) => ({
  'Other/Solution.xml': manifest(`Contoso${number}`),
  'Entities/x_item/Entity.xml': table,
  'customapis/x_Do/customapi.xml': `<customapi uniquename="x_Do"><customapiid>${API}</customapiid><bindingtype>0</bindingtype><displayname default="Do ${number}"/><name>Do ${number}</name><isfunction>0</isfunction><isprivate>0</isprivate><allowedcustomprocessingsteptype>0</allowedcustomprocessingsteptype></customapi>`,
  'customapis/x_Do/customapirequestparameters/P/customapirequestparameter.xml': `<customapirequestparameter uniquename="P"><customapirequestparameterid>${id(7, 2)}</customapirequestparameterid><name>P ${number}</name><displayname default="P ${number}"/><isoptional>1</isoptional><type>10</type></customapirequestparameter>`,
  'duplicaterules/x_rule/duplicaterule.xml': `<duplicaterule uniquename="x_rule"><name>Rule ${number}</name><baseentityname>account</baseentityname><matchingentityname>account</matchingentityname><statecode>1</statecode><statuscode>2</statuscode><iscasesensitive>0</iscasesensitive><excludeinactiverecords>0</excludeinactiverecords>${(number === 1 ? ['name', 'accountnumber'] : ['telephone1']).map(condition).join('')}</duplicaterule>`,
});

test('custom APIs and duplicate rules of two layers are written once, and not at the next start', async (t) => {
  const start = await project(t, [components(1), components(2)]);
  const runtime = await start();
  assert.deepEqual(
    tableOf(runtime, 'customapi').map((row) => row.name),
    ['Do 2'],
  );
  assert.deepEqual(
    tableOf(runtime, 'customapirequestparameter').map((row) => row.name),
    ['P 2'],
  );
  assert.deepEqual(
    tableOf(runtime, 'duplicaterule').map((row) => row.name),
    ['Rule 2'],
  );
  assert.deepEqual(
    tableOf(runtime, 'duplicaterulecondition').map((row) => row.baseattributename),
    ['telephone1'],
    'the conditions of the later rule replace those of the earlier one',
  );
  await runtime.close();
  const writes = countWrites(t);
  await (await start()).close();
  const written = writes();
  for (const name of ['customapi', 'customapirequestparameter', 'duplicaterule', 'duplicaterulecondition'])
    assert.equal(written[name] ?? 0, 0, name);
});

test('a role or a profile that a later layer renames is one definition', () => {
  const role = (number, name) =>
    inventoryRecord({ component: 'role', id: id(5, 1), name, solution: `s${number}`, layer: number, privileges: [] });
  const profile = (number, name) =>
    inventoryRecord({
      component: 'fieldsecurityprofile',
      id: id(5, 2),
      name,
      solution: `s${number}`,
      layer: number,
      permissions: [],
    });
  const { securityRoles, fieldSecurityProfiles } = securityDefinitions([
    role(0, 'Clerk'),
    profile(0, 'Readers'),
    role(1, 'Senior clerk'),
    profile(1, 'All readers'),
  ]);
  assert.deepEqual(
    securityRoles.map((item) => item.name),
    ['Senior clerk'],
  );
  assert.deepEqual(
    fieldSecurityProfiles.map((item) => item.name),
    ['All readers'],
  );
});

test('the inventory in effect has one record per component', () => {
  const chart = (number, layerIndex, name = 'Orders') =>
    inventoryRecord({ component: 'chart', id: id(6, number), name, layer: layerIndex });
  const listed = { ...chart(1, 2), sourceMissing: true };
  const records = [chart(1, 0), chart(2, 0), chart(1, 1, 'Orders by month'), listed];
  assert.deepEqual(
    currentInventory(records).map((record) => [record.id, record.name, record.layer]),
    [
      [id(6, 1), 'Orders by month', 1],
      [id(6, 2), 'Orders', 0],
    ],
    'the later layer wins, two charts of one title are two, and a listed component replaces no source',
  );
  const connector = (layerIndex, extra) =>
    inventoryRecord({ component: 'connector', name: 'x_conn', layer: layerIndex, ...extra });
  assert.equal(currentInventory([connector(0), connector(1, { id: id(6, 3) })]).length, 1);
  assert.deepEqual(
    currentInventory([connector(0, { id: id(6, 4) }), connector(1, { id: id(6, 3) })]).map((record) => record.layer),
    [1],
    'a schema name is unique, also when two development environments gave two ids',
  );
});

test('a canvas app with another id in each layer is one app with the later payload', () => {
  const app = (number, extra) =>
    inventoryRecord({ component: 'canvasapp', id: id(6, number), name: 'x_canvas', layer: number, ...extra });
  const [merged, ...others] = mergeCanvasLayers([app(1, {}), app(2, { msapp: { size: 3 } })]);
  assert.deepEqual([merged.id, merged.layer, merged.msapp, others.length], [id(6, 2), 2, { size: 3 }, 0]);
});

test('a custom connector of two layers is compiled once, from the later definition', async (t) => {
  const files = (number) => ({
    'Other/Solution.xml': manifest(`Contoso${number}`),
    'Connectors/x_conn_openapidefinition.json': JSON.stringify({
      swagger: '2.0',
      info: { title: `Connector ${number}`, version: '1.0' },
      host: 'contoso.test',
      basePath: '/',
      schemes: ['https'],
      paths: { '/a': { get: { operationId: `Get${number}`, responses: { 200: { description: 'ok' } } } } },
    }),
  });
  const { roots } = await layersOn(t, [files(1), files(2)]);
  const { inventory, graph } = await loadOrganizationSources({ solutionRoots: roots });
  const connectors = customConnectorsOf(inventory);
  assert.equal(connectors.length, 1);
  assert.deepEqual(Object.keys(connectors[0].operations), ['Get2']);
  const node = graph.resolve('connector', 'x_conn');
  assert.deepEqual([node.layer, node.variants], [1, 2]);
});

test('two images of one type and alias on a step are one row, the last one', () => {
  const image = (attributes) => ({ type: 0, alias: 'pre', name: 'pre', attributes });
  const { sdkmessageprocessingstepimage: rows } = solutionPluginRows(
    { steps: [{ id: id(2, 1), message: 'Update', images: [image(['name']), image(['telephone1'])] }] },
    { organizationId: id(9, 9) },
  );
  assert.deepEqual(
    rows.map((row) => row.attributes),
    ['telephone1'],
  );
});
