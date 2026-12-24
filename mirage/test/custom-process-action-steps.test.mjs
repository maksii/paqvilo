// @test-kind unproven: local model of the designer steps of a custom process action; Learn places them in the main operation (https://learn.microsoft.com/power-apps/developer/data-platform/workflow-custom-actions), the recorded runs (custom-action-assigned-outputs.test.mjs) show only steps that assign outputs
// The steps are the shapes classic-workflow-xaml.mjs reads; WF expressions name an argument like a variable. All names are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clientCredentialsCall } from './support/web-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { assemblyXml, packSiteSimulator, pluginId, stepXml } from './plugin-fixture.mjs';
import { entity, newEntity, write } from './support/designer-steps.mjs';

const ACCOUNT = 'c0c00000-0000-4000-8000-000000000001';
const action = (n) => `c0c00000-0000-4000-8000-0000000000a${n}`;
const argument = (name, type, direction) =>
  `<x:Property Name="${name}" Type="${direction === 'Input' ? 'In' : 'Out'}Argument(${type})"><x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="False" /><mxsw:ArgumentDirectionAttribute Value="${direction}" /></x:Property.Attributes></x:Property>`;
const xaml = (steps) =>
  `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsw="clr-namespace:Microsoft.Xrm.Sdk.Workflow;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:s="clr-namespace:System;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members>${argument('Subject', 'x:String', 'Input')}${argument('Rows', 'mxs:EntityCollection', 'Input')}${['contact', 'lastname', 'create', 'CreateStep1'].map((name) => argument(name, 'mxs:Entity', 'Input')).join('')}${argument('Who', 'mxs:EntityReference', 'Input')}${argument('OWho', 'mxs:EntityReference', 'Output')}${argument('Reply', 'x:String', 'Output')}</x:Members><mxswa:Workflow>${steps}</mxswa:Workflow></Activity>`;

const nameTo = (variable) =>
  `<mxswa:GetEntityProperty Attribute="name" Entity="${entity('Input', 'primaryEntity')}" EntityName="account" Value="[${variable}]"><mxswa:GetEntityProperty.TargetType><InArgument x:TypeArguments="s:Type"><mxswa:ReferenceLiteral x:TypeArguments="s:Type" Value="x:String" /></InArgument></mxswa:GetEntityProperty.TargetType></mxswa:GetEntityProperty>`;

async function host(t, { bound = '', unbound = '', child = '', extra = '' }) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'action-steps-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const hook = `paqvilo.test.action-steps.${path.basename(dir)}`;
  globalThis[Symbol.for(hook)] = (stage, row) => void seen.push([stage, row?.accountnumber ?? null]);
  t.after(() => delete globalThis[Symbol.for(hook)]);
  const workflow = (n, name, table, steps) => ({
    [`solution/Workflows/${name}-${action(n)}.xaml.data.xml`]: `<Workflow WorkflowId="{${action(n)}}" Name="${name}"><Type>1</Type><StateCode>1</StateCode><Category>3</Category><PrimaryEntity>${table}</PrimaryEntity><UniqueName>${name}</UniqueName></Workflow>`,
    [`solution/Workflows/${name}-${action(n)}.xaml`]: xaml(steps),
  });
  const handler = (stage) =>
    `(context) => globalThis[Symbol.for('${hook}')](${stage}, context.service.retrieve('account', '${ACCOUNT}', ['accountnumber']))`;
  const files = {
    'portal/website.yml': 'adx_websiteid: contoso-site\nadx_name: Contoso',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Contoso</p>',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>ContosoActions</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    ...Object.fromEntries(
      [20, 40].map((stage) => [
        `solution/SdkMessageProcessingSteps/${pluginId(stage)}.xml`,
        stepXml(stage, { message: 'x_DoWork', entity: 'account', stage }),
      ]),
    ),
    ...workflow(1, 'DoWork', 'account', bound),
    ...workflow(2, 'Tally', 'none', unbound),
    // A real-time child workflow, which a step of an action starts.
    [`solution/Workflows/Child-${action(3)}.xaml.data.xml`]: `<Workflow WorkflowId="{${action(3)}}" Name="Child"><Type>1</Type><StateCode>1</StateCode><Category>0</Category><Mode>1</Mode><Subprocess>1</Subprocess><PrimaryEntity>account</PrimaryEntity></Workflow>`,
    [`solution/Workflows/Child-${action(3)}.xaml`]: xaml(child),
    'pack.mjs': `import { localOrganizationService } from '${new URL('../lib/local-organization-service.mjs', import.meta.url)}';
      export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented', matches: () => true, presets: () => ({}),
      pluginSteps: { '${pluginId(20)}': ${handler(20)}, '${pluginId(40)}': ${handler(40)} }${extra} };`,
  };
  const app = await packSiteSimulator(dir, files, 'contoso-pack', { port: 0, dataverse: { enabled: true, port: 0 } });
  ownedFixture(t).add(() => app.close());
  const appId = action(9);
  const application = await fetch(`${app.url}/_sim/api/dataverse/applications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ appId, displayName: 'Contoso caller', roles: ['System Administrator'] }),
  });
  const { secret } = await application.json();
  const call = await clientCredentialsCall(app.dataverse, appId, secret);
  const request = async (method, suffix, body) => {
    const response = await call(method, suffix, body);
    const text = await response.text();
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const created = await request('POST', 'accounts', { accountid: ACCOUNT, name: 'Contoso' });
  assert.equal(created.status, 204, JSON.stringify(created.body));
  const skipped = async () => {
    const response = await fetch(`${app.url}/_sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } });
    return (await response.json()).diagnostics.filter((item) => item.code === 'CUSTOM_PROCESS_ACTION_STEPS_SKIPPED');
  };
  const contacts = async () =>
    (await request('GET', 'contacts?$select=lastname')).body.value.map((row) => row.lastname);
  const account = async () => (await request('GET', `accounts(${ACCOUNT})?$select=accountnumber`)).body.accountnumber;
  const doWork = (body) => request('POST', `accounts(${ACCOUNT})/Microsoft.Dynamics.CRM.x_DoWork`, body);
  return { request, seen, skipped, contacts, account, doWork };
}

test('the steps of a bound action run between its plug-in stages, with its arguments and record', async (t) => {
  const { doWork, seen, skipped, contacts, account } = await host(t, {
    bound:
      write('Update', 'account', 'accountnumber', 'Subject') +
      write('Create', 'contact', 'lastname', 'Subject') +
      nameTo('Reply'),
  });
  const answer = await doWork({ Subject: 'zz' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.Reply, 'Contoso', 'a step sets the output argument');
  assert.deepEqual(seen, [
    [20, null],
    [40, 'zz'],
  ]);
  assert.equal(await account(), 'zz');
  assert.deepEqual(await contacts(), ['zz']);
  assert.deepEqual(await skipped(), []);
});

test('a step that fails rolls back the steps before it', async (t) => {
  const { doWork, seen, contacts } = await host(t, {
    bound: write('Create', 'contact', 'lastname', 'Subject') + write('Create', 'x_unknown', 'x_name', 'Subject'),
  });
  const answer = await doWork({ Subject: 'zz' });
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.deepEqual(await contacts(), []);
  assert.deepEqual(seen, [[20, null]], 'PostOperation is not reached');
});

test('the steps of an unbound action run without a record', async (t) => {
  const { request, contacts } = await host(t, { unbound: write('Create', 'contact', 'lastname', 'Subject') });
  const answer = await request('POST', 'x_Tally', { Subject: 'unbound' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(await contacts(), ['unbound']);
});

test('one step outside the subset leaves the whole main operation out, with the reason', async (t) => {
  const { doWork, seen, contacts, skipped } = await host(t, {
    bound: write('Create', 'contact', 'lastname', 'Subject') + '<mxswa:InventedStep DisplayName="AssignValueStep1" />',
  });
  assert.equal((await doWork({ Subject: 'zz' })).status, 200);
  assert.deepEqual(await contacts(), []);
  assert.deepEqual(
    seen.map(([stage]) => stage),
    [20, 40],
  );
  const [notice, ...more] = await skipped();
  assert.deepEqual(more, []);
  assert.match(notice.message, /x_DoWork.*InventedStep/);
});

test('a step that uses an argument holding rows is not run', async (t) => {
  const { doWork, contacts, skipped } = await host(t, { bound: write('Create', 'contact', 'lastname', 'Rows') });
  assert.equal((await doWork({})).status, 200);
  assert.deepEqual(await contacts(), []);
  assert.match((await skipped())[0].message, /argument Rows/);
});

test('an unused argument that is named like a table, a column or a step does not stop the steps', async (t) => {
  const { request, contacts, skipped } = await host(t, { unbound: write('Create', 'contact', 'lastname', 'Subject') });
  assert.equal((await request('POST', 'x_Tally', { Subject: 'zz' })).status, 200);
  assert.deepEqual(await contacts(), ['zz']);
  assert.deepEqual(await skipped(), []);
});

const WHO = 'c0c00000-0000-4000-8000-000000000077';
const CONTACT = 'Microsoft.Dynamics.CRM.contact';
const referenceTo = (variable) =>
  nameTo(variable)
    .replace('Attribute="name"', 'Attribute="primarycontactid"')
    .replace('Value="x:String"', 'Value="mxs:EntityReference"');

test('a step reads a row argument in every form of the Web API and answers one as a row of its table', async (t) => {
  const { request, doWork } = await host(t, {
    bound: write('Update', 'account', 'primarycontactid', 'Who') + referenceTo('OWho'),
  });
  assert.equal((await request('POST', 'contacts', { contactid: WHO, lastname: 'who' })).status, 204);
  for (const Who of [
    { '@odata.type': CONTACT, contactid: WHO },
    { '@odata.type': `#${CONTACT}`, contactid: WHO },
    { '@odata.type': CONTACT, id: WHO },
    { '@odata.id': `contacts(${WHO})` },
  ]) {
    const { status, body } = await doWork({ Who });
    assert.equal(status, 200, JSON.stringify([Who, body]));
    assert.equal(body.OWho['@odata.type'], `#${CONTACT}`);
    assert.equal(body.OWho.contactid, WHO);
    const read = await request('GET', `accounts(${ACCOUNT})?$select=_primarycontactid_value`);
    assert.equal(read.body._primarycontactid_value, WHO);
    assert.equal((await doWork({ Who: null })).body.OWho, null, 'no value clears the column and answers none');
  }
  const keyless = await doWork({ Who: { '@odata.type': CONTACT, lastname: 'who' } });
  assert.deepEqual([keyless.status, keyless.body.error.code], [400, '0x80060888']);
  const unknown = await doWork({ Who: { '@odata.type': 'Microsoft.Dynamics.CRM.x_unknown', x_unknownid: WHO } });
  assert.ok(unknown.status >= 400 && unknown.status < 500, JSON.stringify(unknown.body));
  const missing = await doWork({ Who: { '@odata.type': CONTACT, contactid: ACCOUNT } });
  assert.equal(missing.status, 400, 'a row that does not exist is still refused');
});

test('a synchronous SDK call passes and answers a row argument as an EntityReference', async (t) => {
  const { request } = await host(t, {
    bound: write('Update', 'account', 'primarycontactid', 'Who') + referenceTo('OWho'),
    extra: synchronousExecute
      .replace(
        'Subject: inputs.Subject',
        `Who: { $type: 'EntityReference', logicalName: 'contact', id: '${WHO}', name: null }`,
      )
      .replace('answer.outputs.values.Reply', 'JSON.stringify(answer.outputs.values.OWho)'),
  });
  assert.equal((await request('POST', 'contacts', { contactid: WHO, lastname: 'who' })).status, 204);
  const { status, body } = await request('POST', 'x_Tally', {});
  assert.equal(status, 200, JSON.stringify(body));
  const { $type, logicalName, id } = JSON.parse(body.Reply);
  assert.deepEqual({ $type, logicalName, id }, { $type: 'EntityReference', logicalName: 'contact', id: WHO });
});

test('a pack handler reads and answers a row argument in the form of the Web API', async (t) => {
  const { request } = await host(t, {
    extra: `, customApis: { x_Tally: ({ inputs }) => ({ outputs: { Reply: inputs.Who.logical_name + ' ' + inputs.Who.id, OWho: { '@odata.type': '${CONTACT}', contactid: '${WHO}' } } }) }`,
  });
  const { body } = await request('POST', 'x_Tally', { Who: { '@odata.type': CONTACT, contactid: ACCOUNT } });
  assert.equal(body.Reply, `contact ${ACCOUNT}`);
  assert.equal(body.OWho.contactid, WHO);
});

test('a pack handler of the message replaces the steps', async (t) => {
  const { doWork, contacts, skipped } = await host(t, {
    bound: write('Create', 'contact', 'lastname', 'Subject'),
    extra: `, customApis: { x_DoWork: () => ({ outputs: { Reply: 'pack' } }) }`,
  });
  assert.equal((await doWork({ Subject: 'zz' })).body.Reply, 'pack');
  assert.deepEqual(await contacts(), []);
  assert.deepEqual(await skipped(), []);
});

// An SDK Execute whose caller cannot wait: a handler that calls the organization service synchronously, as a plug-in on
// the synchronous record pipeline does.
const synchronousExecute = `, customApis: { x_Tally: ({ api, inputs }) => {
  const caller = api.store.tableRows('systemuser').find((row) => row.applicationid);
  const service = localOrganizationService(api.store, { userId: caller.systemuserid, evidence: 'Invented caller',
    grants: [{ message: 'x_DoWork', operations: ['execute'] }, { entity: 'account', operations: ['read'] }] });
  const answer = service.executeMessageSync('x_DoWork', { entity: 'account', id: '${ACCOUNT}' },
    { $type: 'ParameterCollection', values: { Subject: inputs.Subject } });
  return { outputs: { Reply: answer.outputs.values.Reply ?? 'none' } };
} }`;

test('a synchronous SDK call runs the steps before it returns', async (t) => {
  const { request, seen, skipped, contacts } = await host(t, {
    bound:
      write('Update', 'account', 'accountnumber', 'Subject') +
      write('Create', 'contact', 'lastname', 'Subject') +
      nameTo('Reply'),
    extra: synchronousExecute,
  });
  const answer = await request('POST', 'x_Tally', { Subject: 'sync' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.Reply, 'Contoso', 'the call answers the output a step sets');
  assert.deepEqual(seen, [
    [20, null],
    [40, 'sync'],
  ]);
  assert.deepEqual(await contacts(), ['sync']);
  assert.deepEqual(await skipped(), []);
});

test('a step that fails in a synchronous SDK call rolls back the steps before it', async (t) => {
  const { request, seen, contacts } = await host(t, {
    bound: write('Create', 'contact', 'lastname', 'Subject') + write('Create', 'x_unknown', 'x_name', 'Subject'),
    extra: synchronousExecute,
  });
  const answer = await request('POST', 'x_Tally', { Subject: 'sync' });
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.match(answer.body.error.message, /x_unknown/);
  assert.deepEqual(seen, [[20, null]], 'PostOperation is not reached');
  assert.deepEqual(await contacts(), []);
});

test('a synchronous SDK call of steps that send an e-mail runs the plug-in steps and reports the reason', async (t) => {
  const { request, doWork, seen, contacts, skipped } = await host(t, {
    bound:
      write('Create', 'contact', 'lastname', 'Subject') +
      newEntity('email') +
      `<mxswa:SendEmail Entity="${entity('Created', 'email#Temp')}" EntityId="{x:Null}" />`,
    extra: synchronousExecute,
  });
  const answer = await request('POST', 'x_Tally', { Subject: 'sync' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(await contacts(), []);
  assert.deepEqual(
    seen.map(([stage]) => stage),
    [20, 40],
  );
  assert.match((await skipped())[0].message, /x_DoWork.*sends an e-mail/);
  const awaited = await doWork({ Subject: 'awaited' });
  assert.equal(awaited.status, 200, JSON.stringify(awaited.body));
  assert.deepEqual(await contacts(), ['awaited'], 'a call that can wait runs every step');
  assert.equal((await skipped()).length, 1);
});

const startChild = `<mxswa:StartChildWorkflow DisplayName="ChildWorkflowStep1" EntityId="${entity('Input', 'primaryEntity').replace(/\]$/, '.Id]')}" EntityName="account" InputParameters="[Parameters]" WorkflowId="${action(3)}" />`;
const childSteps = nameTo('Number') + write('Update', 'account', 'accountnumber', 'Number');

test('a synchronous SDK call runs a real-time child workflow of the steps', async (t) => {
  const { request, skipped, account } = await host(t, {
    bound: startChild,
    child: childSteps,
    extra: synchronousExecute,
  });
  const answer = await request('POST', 'x_Tally', { Subject: 'sync' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(await account(), 'Contoso');
  assert.deepEqual(await skipped(), []);
});

test('a synchronous SDK call leaves out steps whose child workflow a pack handler runs', async (t) => {
  const { request, doWork, skipped, contacts } = await host(t, {
    bound: write('Create', 'contact', 'lastname', 'Subject') + startChild,
    child: childSteps,
    extra: `${synchronousExecute}, workflows: { '${action(3)}': async () => ({ message: 'pack' }) }`,
  });
  const answer = await request('POST', 'x_Tally', { Subject: 'sync' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(await contacts(), []);
  assert.match((await skipped())[0].message, /pack handler of the child workflow/);
  const awaited = await doWork({ Subject: 'awaited' });
  assert.equal(awaited.status, 200, JSON.stringify(awaited.body));
  assert.deepEqual(await contacts(), ['awaited'], 'a call that can wait runs every step');
});
