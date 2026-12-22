// @test-kind compatibility: a Web API action names a row by @odata.type and its key column and answers an EntityReference argument with the key column of its table (https://learn.microsoft.com/power-apps/developer/data-platform/webapi/use-web-api-actions); the SDK keeps EntityReference
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';

const POINT = clrId(50);
const FIRST = clrId(60);
const SECOND = clrId(61);
const CONTACT = 'Microsoft.Dynamics.CRM.contact';
const argument = (name, type, direction) =>
  `<x:Property Name="${name}" Type="${direction === 'Input' ? 'In' : 'Out'}Argument(${type})"><x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="False" /><mxsw:ArgumentDirectionAttribute Value="${direction}" /></x:Property.Attributes></x:Property>`;
const files = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>ContosoPlugins</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
  [`solution/Workflows/Point-${POINT}.xaml.data.xml`]: `<Workflow WorkflowId="{${POINT}}" Name="Point"><Type>1</Type><StateCode>1</StateCode><Category>3</Category><PrimaryEntity>none</PrimaryEntity><UniqueName>Point</UniqueName></Workflow>`,
  [`solution/Workflows/Point-${POINT}.xaml`]: `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsw="clr-namespace:Microsoft.Xrm.Sdk.Workflow;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members>${argument('Who', 'mxs:EntityReference', 'Input')}${argument('OWho', 'mxs:EntityReference', 'Output')}${argument('Reply', 'x:String', 'Output')}</x:Members><mxswa:Workflow></mxswa:Workflow></Activity>`,
};
const source = `
  // PreOperation replaces the row FIRST by SECOND; a later PostOperation step reads the output of the earlier one.
  public class Swap : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var who = ctx.InputParameters.Contains("Who") ? (EntityReference)ctx.InputParameters["Who"] : null;
    if (who != null && who.Id == new Guid("${FIRST}")) ctx.InputParameters["Who"] = new EntityReference("contact", new Guid("${SECOND}"));
  } }
  public class Answer : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var who = ctx.InputParameters.Contains("Who") ? (EntityReference)ctx.InputParameters["Who"] : null;
    if (who != null) ctx.OutputParameters["OWho"] = new EntityReference(who.LogicalName, who.Id);
  } }
  public class Read : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var who = ctx.OutputParameters.Contains("OWho") ? (EntityReference)ctx.OutputParameters["OWho"] : null;
    ctx.OutputParameters["Reply"] = who == null ? "none" : who.LogicalName + " " + who.Id;
  } }
  public class Caller : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var answer = (EntityReference)svc.Execute(new OrganizationRequest("x_Point") { ["Who"] = new EntityReference("contact", new Guid("${FIRST}")) })["OWho"];
    ((Entity)ctx.InputParameters["Target"])["description"] = answer.LogicalName + " " + answer.Id;
  } }`;

test('plug-in steps of an action read and answer a row argument', { skip: CLR_SKIP }, async (t) => {
  const { call } = await clrSolution(t, {
    source,
    files,
    types: ['Swap', 'Answer', 'Read', 'Caller'],
    steps: [
      { n: 20, type: 'Swap', message: 'x_Point', entity: 'none', stage: 20 },
      { n: 21, type: 'Answer', message: 'x_Point', entity: 'none', rank: 1 },
      { n: 22, type: 'Read', message: 'x_Point', entity: 'none', rank: 2 },
      { n: 23, type: 'Caller', entity: 'account', stage: 20 },
    ],
  });
  const point = async (body) => {
    const response = await call('POST', 'x_Point', body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  for (const Who of [
    { '@odata.type': CONTACT, contactid: SECOND },
    { '@odata.type': CONTACT, id: SECOND },
    { '@odata.type': `#${CONTACT}`, contactid: FIRST },
  ]) {
    const { OWho, Reply } = await point({ Who });
    assert.equal(Reply, `contact ${SECOND}`, JSON.stringify(Who));
    assert.deepEqual([OWho['@odata.type'], OWho.contactid], [`#${CONTACT}`, SECOND]);
  }
  const none = await point({});
  assert.deepEqual([none.OWho, none.Reply], [null, 'none']);
  const id = clrId(70);
  assert.equal((await call('POST', 'accounts', { accountid: id, name: 'Contoso' })).status, 204);
  const row = await (await call('GET', `accounts(${id})?$select=description`)).json();
  assert.equal(row.description, `contact ${SECOND}`, 'an Execute call keeps EntityReference both ways');
});
