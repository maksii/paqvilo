// The optional arguments a caller leaves out of a custom process action, as the steps of its message receive them.
// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs): InputParameters of a custom process action called with its required argument only or with nulls, at stages 20 and 40, through the Web API and SOAP; the action, plug-in and names are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';
import { execute, pair, str } from './support/soap-requests.mjs';

const ACTION = clrId(50),
  MESSAGE = clrId(51);
// Argument name: its XAML type and what a plug-in reads when the caller leaves it out.
const ARGUMENTS = {
  Flag: ['x:Boolean', 'Boolean False'],
  Stamp: ['s:DateTime', 'DateTime 0001-01-01T00:00:00 Unspecified'],
  Amount: ['x:Decimal', 'Decimal 0'],
  Row: ['mxs:Entity', 'null'],
  Rows: ['mxs:EntityCollection', 'null'],
  Reference: ['mxs:EntityReference', 'null'],
  Ratio: ['x:Double', 'Double 0'],
  Count: ['x:Int32', 'Int32 0'],
  Cost: ['mxs:Money', 'null'],
  Choice: ['mxs:OptionSetValue', 'null'],
  Text: ['x:String', 'null'],
};
const NAMES = Object.keys(ARGUMENTS);
const argument = (name, type, required) =>
  `<x:Property Name="${name}" Type="InArgument(${type})"><x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="${required}" /><mxsw:ArgumentTargetAttribute Value="False" /><mxsw:ArgumentDirectionAttribute Value="Input" /><mxsw:ArgumentEntityAttribute Value="" /></x:Property.Attributes></x:Property>`;
const XAML = `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsw="clr-namespace:Microsoft.Xrm.Sdk.Workflow;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:s="clr-namespace:System;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members>${argument('Mark', 'x:String', 'True')}${NAMES.map((name) => argument(name, ARGUMENTS[name][0], 'False')).join('')}</x:Members><mxswa:Workflow /></Activity>`;

test(
  'the steps of a custom process action receive every optional argument a caller leaves out',
  { skip: CLR_SKIP },
  async (t) => {
    const { call, soap } = await clrSolution(t, {
      source: `
  public class Report : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    Func<object, string> text = value => value == null ? "null" : value is DateTime ? "DateTime " + ((DateTime)value).ToString("s") + " " + ((DateTime)value).Kind : value.GetType().Name + " " + value;
    var row = new Entity("contact"); row["lastname"] = ctx.InputParameters["Mark"] + "/" + ctx.Stage;
    row["description"] = string.Join(";", new[] { ${NAMES.map((name) => `"${name}"`).join(', ')} }.Select(name => name + "=" + (ctx.InputParameters.Contains(name) ? text(ctx.InputParameters[name]) : "absent")));
    svc.Create(row);
  } }`,
      types: ['Report'],
      steps: [20, 40].map((stage) => ({ n: stage, type: 'Report', message: { id: MESSAGE }, entity: 'none', stage })),
      files: {
        'solution/Other/Solution.xml':
          '<ImportExportXml><SolutionManifest><UniqueName>ContosoPlugins</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
        [`solution/Workflows/Report-${ACTION}.xaml.data.xml`]: `<Workflow WorkflowId="{${ACTION}}" Name="Report"><Type>1</Type><StateCode>1</StateCode><Category>3</Category><PrimaryEntity>none</PrimaryEntity><UniqueName>Report</UniqueName><SdkMessageId>{${MESSAGE}}</SdkMessageId></Workflow>`,
        [`solution/Workflows/Report-${ACTION}.xaml`]: XAML,
      },
    });
    const nulls = Object.fromEntries(NAMES.map((name) => [name, null]));
    const calls = {
      left: () => call('POST', 'x_Report', { Mark: 'left' }),
      nulls: () => call('POST', 'x_Report', { Mark: 'nulls', ...nulls }),
      soap: () => soap('Execute', execute('OrganizationRequest', 'x_Report', [pair('Mark', str('soap'))])),
    };
    const expected = NAMES.map((name) => `${name}=${ARGUMENTS[name][1]}`).join(';');
    for (const [mark, run] of Object.entries(calls)) {
      const answer = await run();
      assert.ok(answer.status < 300, `${mark}: ${answer.status} ${await answer.text()}`);
      const rows = await call(
        'GET',
        `contacts?$select=lastname,description&$filter=startswith(lastname,'${mark}/')&$orderby=lastname`,
      );
      assert.deepEqual(
        (await rows.json()).value.map((row) => [row.lastname, row.description]),
        [20, 40].map((stage) => [`${mark}/${stage}`, expected]),
        mark,
      );
    }
  },
);
