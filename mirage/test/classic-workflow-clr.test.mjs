// @test-kind contract: registered Solution CodeActivity runs under the trusted CLR policy with local SDK services
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { settleCommittedWork } from '../lib/committed-work.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { clrHostPoolStatus } from '../lib/plugin-clr.mjs';
import { workflowAssemblies } from '../lib/clr-workflow-assemblies.mjs';
import { classicWorkflowReadiness } from '../lib/dataverse-workflows.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { assemblyXml, pluginFixture, pluginId } from './plugin-fixture.mjs';

const source = `using System;
using System.Activities;
using Microsoft.Xrm.Sdk;
using Microsoft.Xrm.Sdk.Workflow;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class FormatCodeActivity : CodeActivity {
    [Input("Raw")] public InArgument<string> Raw { get; set; }
    [Output("Formatted")] public OutArgument<string> Formatted { get; set; }
    protected override void Execute(CodeActivityContext context) {
      var workflow = context.GetExtension<IWorkflowContext>();
      var factory = context.GetExtension<IOrganizationServiceFactory>();
      var service = factory.CreateOrganizationService(workflow.UserId);
      var row = service.Retrieve(workflow.PrimaryEntityName, workflow.PrimaryEntityId, new Microsoft.Xrm.Sdk.Query.ColumnSet("fx_title"));
      var raw = Raw.Get(context);
      if (row.GetAttributeValue<string>("fx_title") != raw || workflow.WorkflowMode != (raw=="deferred" ? 0 : 1) || workflow.WorkflowCategory != 0)
          throw new InvalidPluginExecutionException("Incorrect workflow context");
      context.GetExtension<ITracingService>().Trace("Formatting");
      if (raw=="refuse") throw new InvalidPluginExecutionException("Declined");
      Formatted.Set(context, raw.ToUpperInvariant());
    }
  }
}`;
const xaml = `<Activity xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
 <mxswa:Workflow><Sequence>
 <mxswa:GetEntityProperty EntityName="fx_widget" Entity='[InputEntities("primaryEntity")]' Attribute="fx_title" Value="[Title]" />
 <mxswa:ActivityReference AssemblyQualifiedName="Invented.WidgetRules.FormatCodeActivity, Invented.WidgetRules, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null">
 <mxswa:ActivityReference.Arguments>
   <InArgument x:TypeArguments="x:String" x:Key="Raw">[Title]</InArgument>
   <OutArgument x:TypeArguments="x:String" x:Key="Formatted">[Code]</OutArgument>
 </mxswa:ActivityReference.Arguments>
 </mxswa:ActivityReference>
 <Assign To='[CreatedEntities("temp")]' Value='[New Entity("fx_widget")]' />
 <Assign To='[CreatedEntities("temp").Id]' Value='[InputEntities("primaryEntity").Id]' />
 <mxswa:SetEntityProperty EntityName="fx_widget" Entity='[CreatedEntities("temp")]' Attribute="fx_note" Value="[Code]" />
 <mxswa:UpdateEntity EntityName="fx_widget" Entity='[CreatedEntities("temp")]' />
 </Sequence></mxswa:Workflow></Activity>`;

test(
  'a registered CodeActivity reads its triggering row and passes output to the next step',
  { skip: CLR_SKIP },
  async (t) => {
    const { dir, portal, solution, app: base } = await pluginFixture(t);
    const initial = base.store.snapshot();
    await base.close();
    await fs.rm(path.join(solution, 'SdkMessageProcessingSteps'), { recursive: true });
    await fs.writeFile(
      path.join(solution, 'PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml'),
      assemblyXml.replace('.Validate', '.FormatCodeActivity'),
    );
    const workflows = path.join(solution, 'Workflows');
    await fs.mkdir(workflows);
    await fs.writeFile(path.join(workflows, 'Format.xaml'), xaml);
    await fs.writeFile(
      path.join(workflows, 'Format.xaml.data.xml'),
      `<Workflow WorkflowId="{${pluginId(90)}}" Name="Format"><XamlFileName>/Workflows/Format.xaml</XamlFileName><Type>1</Type><Category>0</Category><Mode>1</Mode><TriggerOnCreate>1</TriggerOnCreate><PrimaryEntity>fx_widget</PrimaryEntity><StateCode>1</StateCode></Workflow>`,
    );
    const builds = path.join(dir, 'builds');
    await fs.mkdir(builds);
    const file = path.join(dir, 'Format.cs');
    await fs.writeFile(file, source);
    compileClr(file, path.join(builds, 'Invented.WidgetRules.dll'), {
      references: [
        clrSdk(),
        ...workflowAssemblies(),
        'System.Activities.dll',
        'System.Xaml.dll',
        'System.Runtime.Serialization.dll',
      ],
    });
    for (const [uploadedAssemblies, pluginAssemblyBuilds, expected] of [
      ['clr', builds, 'xaml'],
      ['placeholder', builds, 'placeholder'],
      ['clr', undefined, 'placeholder'],
    ]) {
      const app = await createSimulator({
        sourceDir: portal,
        solutionRoots: [solution],
        projectRoot: dir,
        initial: structuredClone(initial),
        watch: false,
        pluginAssemblyBuilds,
        uploadedAssemblies,
      });
      ownedFixture(t).add(() => app.close());
      const readiness = classicWorkflowReadiness(app.store, { uploadedAssemblies }).find(
        (item) => item.key === 'classic-workflow:' + pluginId(90),
      );
      assert.equal(readiness?.mode, expected, JSON.stringify(readiness));
      const create = (title) =>
        fetch(app.url + '/_api/fx_widgets', {
          method: 'POST',
          headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
          body: JSON.stringify({ fx_title: title }),
        });
      const response = await create('mixed');
      assert.equal(response.status, 204, await response.text());
      const row = app.store.tableRows('fx_widget').at(-1);
      if (expected === 'xaml') {
        assert.equal(row.fx_note, 'MIXED');
        const denied = await create('refuse');
        assert.equal(denied.status, 400, await denied.text());
        assert.equal(app.store.tableRows('fx_widget').length, 1);
      } else {
        assert.match(readiness.reason, /FormatCodeActivity/);
        assert.equal(row.fx_note ?? null, null);
      }
      const definition = app.store.tableRows('workflow').find((item) => item.workflowid === pluginId(90));
      definition.mode = 0;
      const background = await create('deferred');
      assert.equal(background.status, 204, await background.text());
      await settleCommittedWork(app.store, []);
      const job = app.store.tableRows('asyncoperation').find((item) => item.name === 'Format');
      assert.equal(job?.statuscode, expected === 'xaml' ? 30 : 32, job?.friendlymessage ?? job?.message);
      assert.equal(app.store.tableRows('fx_widget').at(-1).fx_note ?? null, expected === 'xaml' ? 'DEFERRED' : null);
      assert.equal(clrHostPoolStatus().length, expected === 'xaml' ? 1 : 0);
      await app.close();
      assert.deepEqual(clrHostPoolStatus(), []);
    }
  },
);
