// @test-kind unproven: local model of an original asynchronous plug-in step sending BulkDeleteRequest (Learn BulkDeleteRequest, https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.bulkdeleterequest: Execute answers BulkDeleteResponse.JobId and the deletion runs as a system job); no native capture of the job's timing is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';

const ADMIN = '77200000-0000-4000-8000-000000000001';
const STEP = '77200000-0000-4000-8000-0000000000a1';

// The request as Learn's BulkDeleteRequest example sends it; the step stores the answered JobId on its target.
const SOURCE = `using System;using Microsoft.Xrm.Sdk;using Microsoft.Xrm.Sdk.Query;using Microsoft.Crm.Sdk.Messages;
namespace Invented {public sealed class Cleanup:IPlugin {public void Execute(IServiceProvider p){
var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));
var s=((IOrganizationServiceFactory)p.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(c.UserId);
var target=(Entity)c.InputParameters["Target"];
var query=new QueryExpression("x_item");query.Criteria.AddCondition("x_group",ConditionOperator.Equal,target.GetAttributeValue<string>("x_group"));
var response=(BulkDeleteResponse)s.Execute(new BulkDeleteRequest{QuerySet=new[]{query},StartDateTime=DateTime.Now,RecurrencePattern=string.Empty,
SendEmailNotification=false,JobName="Invented cleanup",ToRecipients=new Guid[0],CCRecipients=new Guid[0]});
var update=new Entity("x_trigger",target.Id);update["x_job"]=response.JobId.ToString();s.Update(update);}}}`;

// @test-kind observation: one hosted Dataverse environment, 2026-12-05, a plug-in step that sent BulkDeleteRequest and read its job rows back, each case run twice: a StartDateTime 120 s ahead gave asyncoperation.postponeuntil and bulkdeleteoperation.nextrun equal to StartDateTime truncated to whole seconds with both rows statecode 1 / statuscode 10, and the job then went 0/0, 2/20, 3/30 once due; a StartDateTime of now gave the same truncated time with both rows 0/0; no StartDateTime gave null in both columns and 0/0
test(
  'an original asynchronous step sends BulkDeleteRequest, gets its JobId and the job deletes the matches',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-bulk-delete-clr-'));
    let backend, organization;
    ownedFixture(t).add(async () => {
      await backend?.close();
      await organization?.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const sdk = clrSdk(),
      proxy = path.join(path.dirname(sdk), 'Microsoft.Crm.Sdk.Proxy.dll'),
      source = path.join(root, 'Cleanup.cs'),
      assembly = path.join(root, 'Cleanup.dll');
    await fs.writeFile(source, SOURCE);
    compileClr(source, assembly, { references: [sdk, proxy, 'System.Runtime.Serialization.dll'] });
    const state = emptyState();
    for (const [table, fields] of [
      ['x_item', { x_name: { dataverseType: 'nvarchar' }, x_group: { dataverseType: 'nvarchar' } }],
      ['x_trigger', { x_group: { dataverseType: 'nvarchar' }, x_job: { dataverseType: 'nvarchar' } }],
    ]) {
      state.mappings[table] = {
        logicalName: table,
        entitySet: table + 's',
        idColumn: table + 'id',
        ownership: 'UserOwned',
        fields,
      };
      state.tables[table] = [];
    }
    // The step sends StartDateTime = DateTime.Now (wall time) and the job keeps it in whole seconds, so the fixed clock
    // starts a second before the wall time: the job's time is later than the clock, and it runs once the clock passes it.
    const clock = fixedClock(Date.now() - 1000);
    const store = await new DataStore({ state, clock }).init();
    const scheduler = createScheduler({ clock, manual: true });
    organization = await createOrganizationRuntime({
      store,
      clock,
      scheduler,
      settings: dataverseSettings({
        enabled: true,
        users: [
          {
            objectId: ADMIN,
            domainname: 'admin@invented.test',
            fullname: 'Invented admin',
            roles: ['System Administrator'],
          },
        ],
      }),
    });
    const admin = store.tableRows('systemuser').find((row) => row.fullname === 'Invented admin').systemuserid;
    const runtime = await prepareClrRuntime({
      trust: 'execute-local-assembly',
      root,
      assembly: 'Cleanup.dll',
      typeName: 'Invented.Cleanup',
      sdkRoot: path.dirname(sdk),
      sdkAssembly: path.basename(sdk),
      cacheRoot: path.join(root, 'cache'),
      serviceProfile: { userId: admin, evidence: 'Invented bulk delete step', grants: [] },
      persistentHost: true,
      context: { initiatingUserId: admin, organizationId: admin, businessUnitId: admin },
    });
    const steps = [
      {
        id: STEP,
        entity: 'x_trigger',
        message: 'Create',
        stage: 40,
        mode: 1,
        typeName: 'Invented.Cleanup',
        enabled: true,
        rank: 1,
        assemblyId: 'invented',
        supportedDeployment: 0,
        filteringAttributes: [],
        images: [],
      },
    ];
    const handlers = new Map(),
      runtimes = new Map([[STEP, runtime]]),
      descriptors = new Map([[STEP, runtime.descriptor]]);
    const items = pluginCatalogue({
      plugins: { steps },
      handlers,
      runtimes,
      descriptors,
      overrides: { ['plugin-step:' + STEP]: { mode: 'clr' } },
    });
    backend = await createOrganizationBackend({
      store,
      scheduler,
      items: () => items,
      handlers,
      runtimes,
      descriptors,
    });
    const as = { admin: true, systemUserId: admin };
    for (const [name, group] of [
      ['first', 'old'],
      ['second', 'old'],
      ['kept', 'new'],
    ])
      await store.create('x_item', { x_name: name, x_group: group }, as);
    const trigger = await store.create('x_trigger', { x_group: 'old' }, as);
    await scheduler.runDue();
    await backend.settle();
    const jobs = store.tableRows('asyncoperation');
    const stepJob = jobs.find((row) => row.operationtype !== 13);
    assert.equal(stepJob.statuscode, 30, String(stepJob.message ?? stepJob.friendlymessage));
    const jobId = store.tableRows('x_trigger').find((row) => row.x_triggerid === trigger.x_triggerid).x_job;
    const bulk = jobs.find((row) => row.asyncoperationid === jobId);
    assert.ok(bulk, 'the answered JobId names the Bulk Delete system job');
    assert.equal(bulk.operationtype, 13);
    assert.equal(bulk.name, 'Invented cleanup');
    assert.deepEqual([bulk.statecode, bulk.statuscode], [1, 10], 'the job waits for its StartDateTime');
    assert.match(bulk.postponeuntil, /:\d\d\.000Z$/, 'StartDateTime in whole seconds');
    assert.equal(store.tableRows('x_item').length, 3, 'the request only queues the job');
    await scheduler.advance(60_000);
    await backend.settle();
    const done = store.tableRows('asyncoperation').find((row) => row.asyncoperationid === jobId);
    assert.equal(done.statuscode, 30, String(done.message));
    assert.deepEqual(
      store.tableRows('x_item').map((row) => row.x_name),
      ['kept'],
    );
  },
);
