// @test-kind contract: a custom process action is a callable message (https://learn.microsoft.com/power-apps/developer/data-platform/workflow-custom-actions); the Solution, plug-ins and rows are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { clrId, clrSolution } from './support/clr-solution.mjs';
import { write } from './support/designer-steps.mjs';
import { execute, refValue, pair, str } from './support/soap-requests.mjs';

const ACCOUNT = clrId(70),
  OWNER = clrId(71);
const DO_WORK = clrId(50),
  TALLY = clrId(51),
  DRAFT = clrId(52);
const BOUND_FLOW = clrId(60),
  UNBOUND_FLOW = clrId(61);
const messageId = (n) => `33333333-3333-4333-8333-33333333350${n}`;

const action = (id, name, { sdk, table = 'account', state = 1 }) => ({
  [`solution/Workflows/${name}-${id}.xaml.data.xml`]: `<Workflow WorkflowId="{${id}}" Name="${name}"><Type>1</Type><StateCode>${state}</StateCode><Category>3</Category><PrimaryEntity>${table}</PrimaryEntity><UniqueName>${name}</UniqueName><SdkMessageId>{${messageId(sdk)}}</SdkMessageId></Workflow>`,
});
const argument = (name, type, direction, required, target = false) =>
  `<x:Property Name="${name}" Type="${direction === 'Input' ? 'In' : 'Out'}Argument(${type})"><x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="${required}" /><mxsw:ArgumentTargetAttribute Value="${target}" /><mxsw:ArgumentDirectionAttribute Value="${direction}" /><mxsw:ArgumentEntityAttribute Value="" /></x:Property.Attributes></x:Property>`;
const xaml = (steps = '') =>
  `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsw="clr-namespace:Microsoft.Xrm.Sdk.Workflow;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:scg="clr-namespace:System.Collections.Generic;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members><x:Property Name="InputEntities" Type="InArgument(scg:IDictionary(x:String, mxs:Entity))" />${argument('Subject', 'x:String', 'Input', 'True')}${argument('Times', 'x:Int32', 'Input', 'False')}${argument('Target', 'mxs:EntityReference', 'Input', 'True', true)}${argument('Reply', 'x:String', 'Output', 'False')}</x:Members><mxswa:Workflow>${steps}</mxswa:Workflow></Activity>`;

const flow = (id, name, operationId, parameters) => ({
  [`solution/Workflows/${name}.json`]: JSON.stringify({
    properties: {
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
        actions: {
          Act: {
            type: 'OpenApiConnection',
            runAfter: {},
            inputs: {
              host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps', operationId },
              parameters,
            },
          },
          Reply: {
            type: 'Response',
            runAfter: { Act: ['Succeeded', 'Failed'] },
            inputs: { statusCode: 200, body: { status: "@actions('Act')['status']", outputs: "@outputs('Act')" } },
          },
        },
      },
    },
  }),
  [`solution/Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${id}}" Name="${name}" Category="5" StateCode="1" JsonFileName="/Workflows/${name}.json" />`,
});
const flowProfile = {
  userId: OWNER,
  evidence: 'Invented flow owner',
  grants: [
    { entity: 'account', operations: ['read'] },
    { message: 'x_DoWork', operations: ['execute'] },
    { message: 'x_Tally', operations: ['execute'] },
  ],
};

const source = `
  // Leaves one contact per run, named by the message, stage and mode it ran in.
  public class Mark : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var target = ctx.InputParameters.Contains("Target") ? ((EntityReference)ctx.InputParameters["Target"]).Id.ToString() : "none";
    svc.Create(new Entity("contact") { Attributes = { { "lastname", ctx.MessageName + "/" + ctx.Stage + "/" + ctx.Mode }, { "description", target } } });
  } }
  public class Repeat : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var times = (int)ctx.InputParameters["Times"];
    ctx.OutputParameters["Reply"] = string.Concat(Enumerable.Repeat((string)ctx.InputParameters["Subject"], times == 0 ? 1 : times));
  } }
  // Calls both actions through IOrganizationService.Execute.
  public class Caller : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var target = (Entity)ctx.InputParameters["Target"];
    if (target.GetAttributeValue<string>("description") != "execute") return;
    svc.Execute(new OrganizationRequest("x_DoWork") { Parameters = { { "Target", new EntityReference("account", target.Id) } } });
    var answer = svc.Execute(new OrganizationRequest("x_Tally") { Parameters = { { "Subject", "ab" }, { "Times", 3 } } });
    svc.Update(new Entity("account", target.Id) { Attributes = { { "accountnumber", (string)answer.Results["Reply"] } } });
  } }`;

async function host(t, { steps: designerSteps, handlers = '' } = {}) {
  const { app, call, soap } = await clrSolution(t, {
    source,
    types: ['Mark', 'Repeat', 'Caller'],
    steps: [
      { n: 20, type: 'Mark', message: { id: messageId(1) }, entity: 'account', stage: 10 },
      { n: 21, type: 'Mark', message: { id: messageId(1) }, entity: 'account', stage: 20 },
      { n: 22, type: 'Mark', message: { id: messageId(1) }, entity: 'account', stage: 40 },
      { n: 23, type: 'Mark', message: { id: messageId(1) }, entity: 'account', stage: 40, mode: 1 },
      { n: 24, type: 'Repeat', message: { id: messageId(2) }, entity: 'none' },
      { n: 25, type: 'Mark', message: { id: messageId(3) }, entity: 'account' },
      { n: 26, type: 'Caller', entity: 'account' },
    ],
    files: {
      'solution/Other/Solution.xml':
        '<ImportExportXml><SolutionManifest><UniqueName>ContosoPlugins</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
      ...action(DO_WORK, 'DoWork', { sdk: 1 }),
      ...action(TALLY, 'Tally', { sdk: 2, table: 'none' }),
      [`solution/Workflows/Tally-${TALLY}.xaml`]: xaml(designerSteps),
      ...action(DRAFT, 'Draft', { sdk: 3, state: 0 }),
      ...flow(BOUND_FLOW, 'Bound', 'PerformBoundAction', {
        entityName: 'accounts',
        recordId: ACCOUNT,
        actionName: 'Microsoft.Dynamics.CRM.x_DoWork',
      }),
      ...flow(UNBOUND_FLOW, 'Unbound', 'PerformUnboundAction', { actionName: 'x_Tally', 'item/Subject': 'hi' }),
      'pack.mjs': `import { localOrganizationService } from '${new URL('../lib/local-organization-service.mjs', import.meta.url)}';
        export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented', matches: () => true, presets: () => ({}),
        flowIdentities: ${JSON.stringify({ [BOUND_FLOW]: flowProfile, [UNBOUND_FLOW]: flowProfile })}${handlers} };`,
    },
  });
  const request = async (method, suffix, body) => {
    const response = await call(method, suffix, body);
    const text = await response.text();
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const sim = async (method, suffix, body) => {
    const response = await fetch(app.url + '/_sim/api' + suffix, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await request('POST', 'accounts', { accountid: ACCOUNT, name: 'Contoso' })).status, 204);
  const marks = async () =>
    (await request('GET', 'contacts?$select=lastname,description')).body.value.map((row) => row.lastname).sort();
  const diagnostics = async () => (await sim('GET', '/diagnostics')).body.diagnostics;
  return { origin: app.dataverse.origin, request, soap, sim, marks, diagnostics };
}
const until = async (read, done) => {
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const bound = (name) => `accounts(${ACCOUNT})/Microsoft.Dynamics.CRM.${name}`;
const ALL_STAGES = ['x_DoWork/10/0', 'x_DoWork/20/0', 'x_DoWork/40/0', 'x_DoWork/40/1'];

test('a bound custom process action runs its steps of every stage once and answers 204', async (t) => {
  const { request, marks } = await host(t);
  const answer = await request('POST', bound('x_DoWork'), {});
  assert.equal(answer.status, 204, JSON.stringify(answer.body));
  assert.deepEqual(await until(marks, (names) => names.length >= 4), ALL_STAGES);
  const rows = (await request('GET', 'contacts?$select=description')).body.value;
  assert.deepEqual([...new Set(rows.map((row) => row.description))], [ACCOUNT]);
  const target = { '@odata.id': `accounts(${ACCOUNT})` };
  assert.equal((await request('POST', bound('x_DoWork'), { Target: target })).status, 400, 'the URL names the record');
});

test('an unbound custom process action takes and answers the arguments of its XAML', async (t) => {
  const { request } = await host(t);
  const twice = await request('POST', 'x_Tally', { Subject: 'ab', Times: 2 });
  assert.equal(twice.status, 200, JSON.stringify(twice.body));
  assert.equal(twice.body.Reply, 'abab');
  assert.match(twice.body['@odata.context'], /#Microsoft\.Dynamics\.CRM\.x_TallyResponse$/);
  assert.equal((await request('POST', 'x_Tally', { Subject: 'ab' })).body.Reply, 'ab');
  assert.equal((await request('POST', 'x_Tally', { Times: 2 })).status, 400, 'a required argument is missing');
  assert.equal((await request('POST', 'x_Tally', { Subject: 'ab', Times: 'two' })).status, 400);
  const metadata = (await request('GET', '$metadata')).body;
  assert.match(
    metadata,
    /<Action Name="x_Tally"><Parameter Name="Subject" Type="Edm\.String" Nullable="false"[^>]*\/><Parameter Name="Times" Type="Edm\.Int32" \/><ReturnType Type="mscrm\.x_TallyResponse"/,
  );
  assert.match(metadata, /<Action Name="x_DoWork" IsBound="true"><Parameter Name="entity" Type="mscrm\.account"/);
  assert.doesNotMatch(metadata, /x_Draft/);
});

test('flow actions run a custom process action by its bare and its qualified name', async (t) => {
  const { origin, request, sim, marks } = await host(t);
  const owner = { systemuserid: OWNER, firstname: 'Flow', lastname: 'Owner', domainname: 'flow.owner@contoso.test' };
  const user = await request('POST', 'systemusers', owner);
  assert.equal(user.status, 204, JSON.stringify(user.body));
  const roles = (await request('GET', "roles?$select=roleid&$filter=name eq 'System Administrator'")).body.value;
  const assigned = await request('POST', `systemusers(${OWNER})/systemuserroles_association/$ref`, {
    '@odata.id': `${origin}/api/data/v9.2/roles(${roles[0].roleid})`,
  });
  assert.equal(assigned.status, 204, JSON.stringify(assigned.body));
  const run = async (processId) => {
    const operation = '/operations/' + encodeURIComponent('cloud-flow:' + processId);
    assert.equal((await sim('PATCH', operation, { mode: 'exported' })).status, 200);
    const answer = await sim('POST', '/flow-runs', { processId });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body.response.body;
  };
  const performed = await run(BOUND_FLOW);
  assert.equal(performed.status, 'Succeeded', JSON.stringify(performed));
  assert.deepEqual(await until(marks, (names) => names.length >= 4), ALL_STAGES);
  const tallied = await run(UNBOUND_FLOW);
  assert.deepEqual(tallied, { status: 'Succeeded', outputs: { statusCode: 200, body: { Reply: 'hi' } } });
});

test('a plug-in runs custom process actions through Execute', async (t) => {
  const { request, marks } = await host(t);
  const id = clrId(72);
  const created = await request('POST', 'accounts', { accountid: id, name: 'Caller', description: 'execute' });
  assert.equal(created.status, 204, JSON.stringify(created.body));
  assert.equal((await request('GET', `accounts(${id})?$select=accountnumber`)).body.accountnumber, 'ababab');
  assert.deepEqual(await until(marks, (names) => names.length >= 4), ALL_STAGES);
});

test('the SOAP Execute request runs custom process actions', async (t) => {
  const { soap, marks } = await host(t);
  const run = async (name, pairs) => {
    const response = await soap('Execute', execute('OrganizationRequest', name, pairs));
    return { status: response.status, text: await response.text() };
  };
  const worked = await run('x_DoWork', [pair('Target', refValue('account', ACCOUNT))]);
  assert.equal(worked.status, 200, worked.text);
  assert.deepEqual(await until(marks, (names) => names.length >= 4), ALL_STAGES);
  const tallied = await run('x_Tally', [pair('Subject', str('ab'))]);
  assert.match(tallied.text, /<b:key>Reply<\/b:key><b:value i:type="c:string"[^>]*>ab<\/b:value>/);
});

test('only an activated custom process action is a message; another name finds no segment', async (t) => {
  const { request, marks } = await host(t);
  const refused = async (name) => {
    const answer = await request('POST', bound(name), {});
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.error.code, '0x80060888');
  };
  const filters = async () =>
    (
      await request(
        'GET',
        "sdkmessagefilters?$select=primaryobjecttypecode&$filter=sdkmessageid/name eq 'x_Draft' and primaryobjecttypecode eq 'account'",
      )
    ).body.value.length;
  await refused('x_Nope');
  await refused('x_Draft');
  assert.equal(await filters(), 0);
  assert.equal((await request('PATCH', `workflows(${DRAFT})`, { statecode: 1, statuscode: 2 })).status, 204);
  assert.equal(await filters(), 1);
  assert.equal((await request('POST', bound('x_Draft'), {})).status, 204);
  assert.deepEqual(await marks(), ['x_Draft/40/0']);
  assert.equal((await request('PATCH', `workflows(${DRAFT})`, { statecode: 0, statuscode: 1 })).status, 204);
  await refused('x_Draft');
  assert.deepEqual(await marks(), ['x_Draft/40/0']);
});

test('a call of an action whose XAML holds designer steps reports that they were not run', async (t) => {
  const { request, diagnostics } = await host(t, {
    steps: '<mxswa:ActivityReference DisplayName="CreateStep1: Create" />',
  });
  assert.equal((await request('POST', 'x_Tally', { Subject: 'ab' })).status, 200);
  const skipped = (await diagnostics()).filter((item) => item.code === 'CUSTOM_PROCESS_ACTION_STEPS_SKIPPED');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].message, /x_Tally/);
});

const stepsSkipped = async (diagnostics) =>
  (await diagnostics()).filter((item) => item.code === 'CUSTOM_PROCESS_ACTION_STEPS_SKIPPED');
const contactOfSubject = write('Create', 'contact', 'lastname', 'Subject');
const lastNames = async (request, name) =>
  (await request('GET', `contacts?$select=lastname&$filter=lastname eq '${name}'`)).body.value.length;

test('an Execute call of a plug-in runs the designer steps of the action', async (t) => {
  const { request, diagnostics } = await host(t, { steps: contactOfSubject });
  const id = clrId(72);
  const created = await request('POST', 'accounts', { accountid: id, name: 'Caller', description: 'execute' });
  assert.equal(created.status, 204, JSON.stringify(created.body));
  assert.equal((await request('GET', `accounts(${id})?$select=accountnumber`)).body.accountnumber, 'ababab');
  assert.equal(await lastNames(request, 'ab'), 1);
  assert.deepEqual(await stepsSkipped(diagnostics), []);
});

test('an Execute call of a plug-in on the synchronous pipeline runs the designer steps too', async (t) => {
  // The handler writes synchronously, so the plug-in on that write and its own Execute call are synchronous as well.
  const id = clrId(73);
  const { request, diagnostics } = await host(t, {
    steps: contactOfSubject,
    handlers: `, customApis: { x_DoWork: ({ api }) => {
      if (api.store.tableRows('account').some((row) => row.accountid === '${id}')) return { outputs: {} };
      const caller = api.store.tableRows('systemuser').find((row) => row.applicationid);
      localOrganizationService(api.store, { userId: caller.systemuserid, evidence: 'Invented caller',
        grants: [{ entity: 'account', operations: ['create'] }] })
        .create('account', { accountid: '${id}', name: 'Caller', description: 'execute' });
      return { outputs: {} };
    } }`,
  });
  const answer = await request('POST', bound('x_DoWork'), {});
  assert.equal(answer.status, 204, JSON.stringify(answer.body));
  assert.equal((await request('GET', `accounts(${id})?$select=accountnumber`)).body.accountnumber, 'ababab');
  assert.equal(await lastNames(request, 'ab'), 1);
  assert.deepEqual(await stepsSkipped(diagnostics), []);
});

test('the SOAP Execute request runs the designer steps of the action', async (t) => {
  const { request, soap, diagnostics } = await host(t, { steps: contactOfSubject });
  const response = await soap('Execute', execute('OrganizationRequest', 'x_Tally', [pair('Subject', str('soap'))]));
  assert.equal(response.status, 200, await response.text());
  assert.equal(await lastNames(request, 'soap'), 1);
  assert.deepEqual(await stepsSkipped(diagnostics), []);
});
