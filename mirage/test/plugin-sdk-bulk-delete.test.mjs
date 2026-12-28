// @test-kind unproven: local model of a plug-in's SDK BulkDeleteRequest (Learn BulkDeleteRequest, https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.bulkdeleterequest: Execute queues an asynchronous bulk delete system job and answers BulkDeleteResponse.JobId; prvBulkDelete, read and delete rights are required); no native capture of the job's timing or per-row failure handling is cited
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';

const ADMIN = '77100000-0000-4000-8000-000000000001',
  PLAIN = '77100000-0000-4000-8000-000000000002';
const START = Date.parse('2026-11-02T08:00:00.000Z');

async function organization(t, { steps = [], handlers = new Map() } = {}) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    ownership: 'UserOwned',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_group: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_item = [];
  const clock = fixedClock(START);
  const store = await new DataStore({ state, clock }).init();
  const scheduler = createScheduler({ clock, manual: true });
  const runtime = await createOrganizationRuntime({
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
        { objectId: PLAIN, domainname: 'plain@invented.test', fullname: 'Invented plain', roles: ['Basic User'] },
      ],
    }),
  });
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const backend = await createOrganizationBackend({ store, scheduler, items: () => items, handlers });
  ownedFixture(t).add(async () => {
    await backend.close();
    await runtime.close();
  });
  const userId = (name) => store.tableRows('systemuser').find((row) => row.fullname === name).systemuserid;
  for (const [name, group] of [
    ['first', 'old'],
    ['second', 'old'],
    ['third', 'old'],
    ['kept', 'new'],
  ])
    await store.create(
      'x_item',
      { x_name: name, x_group: group },
      { admin: true, systemUserId: userId('Invented admin') },
    );
  // IOrganizationService.Execute(BulkDeleteRequest) as a plug-in sends it: QuerySet is a QueryExpression[].
  const bulkDelete = (runAs, { group = 'old', start } = {}) =>
    store.withOperationContext(
      () =>
        dispatchSdkCall({
          store,
          profile: { userId: runAs, evidence: 'Invented bulk delete step', grants: [] },
          invokingUserId: runAs,
          initiatingUserId: runAs,
          message: {
            method: 'Execute',
            userId: runAs,
            arguments: [
              {
                $type: 'OrganizationRequest',
                requestName: 'BulkDelete',
                parameters: {
                  $type: 'ParameterCollection',
                  values: {
                    QuerySet: {
                      $type: 'SdkArray',
                      elementType: 'QueryExpression',
                      values: [
                        {
                          $type: 'QueryExpression',
                          entityName: 'x_item',
                          columnSet: { allColumns: false, columns: [] },
                          criteria: {
                            operatorName: 'And',
                            conditions: [{ attributeName: 'x_group', operatorName: 'Equal', values: [group] }],
                            filters: [],
                          },
                          linkEntities: [],
                          orders: [],
                        },
                      ],
                    },
                    JobName: 'Invented cleanup',
                    SendEmailNotification: false,
                    ToRecipients: { $type: 'GuidArray', values: [] },
                    CCRecipients: { $type: 'GuidArray', values: [] },
                    RecurrencePattern: '',
                    ...(start ? { StartDateTime: { $type: 'DateTime', value: start } } : {}),
                  },
                },
              },
            ],
          },
        }),
      { fresh: true },
    );
  const names = () =>
    store
      .tableRows('x_item')
      .map((row) => row.x_name)
      .sort();
  return { store, scheduler, backend, userId, bulkDelete, names };
}

test('a plug-in SDK BulkDeleteRequest answers its JobId and deletes the matches as a later system job', async (t) => {
  const { store, scheduler, backend, userId, bulkDelete, names } = await organization(t);
  const response = await bulkDelete(userId('Invented admin'));
  assert.equal(response.responseName, 'BulkDelete');
  const jobId = response.results.JobId?.value;
  assert.match(jobId ?? '', /^[0-9a-f-]{36}$/);
  const job = () => store.tableRows('asyncoperation').find((row) => row.asyncoperationid === jobId);
  assert.equal(job().operationtype, 13);
  assert.equal(job().name, 'Invented cleanup');
  assert.equal(job().statecode, 0);
  assert.equal(job().ownerid?.id ?? job().ownerid, userId('Invented admin'));
  assert.deepEqual(names(), ['first', 'kept', 'second', 'third'], 'the request only queues the job');
  await scheduler.runDue();
  await backend.settle();
  assert.deepEqual(names(), ['kept']);
  assert.equal(job().statecode, 3);
  assert.equal(job().statuscode, 30, job().message);
  const operation = store.tableRows('bulkdeleteoperation').find((row) => row.asyncoperationid === jobId);
  assert.equal(operation.successcount, 3);
  assert.equal(operation.failurecount, 0);
});

// @test-kind observation: one hosted Dataverse environment, 2026-12-05, a plug-in step that sent BulkDeleteRequest and read its job rows back, each case run twice: a StartDateTime 120 s ahead gave asyncoperation.postponeuntil and bulkdeleteoperation.nextrun equal to StartDateTime truncated to whole seconds with both rows statecode 1 / statuscode 10, and the job then went 0/0, 2/20, 3/30 once due; a StartDateTime of now gave the same truncated time with both rows 0/0; no StartDateTime gave null in both columns and 0/0
test('a plug-in SDK BulkDeleteRequest keeps its StartDateTime on both job rows, and a later one waits for it', async (t) => {
  const { store, scheduler, backend, userId, bulkDelete, names } = await organization(t);
  const admin = userId('Invented admin');
  const rows = (response) => {
    const jobId = response.results.JobId.value;
    const job = store.tableRows('asyncoperation').find((row) => row.asyncoperationid === jobId);
    const operation = store.tableRows('bulkdeleteoperation').find((row) => row.asyncoperationid === jobId);
    return [
      [job.postponeuntil, job.statecode, job.statuscode],
      [operation.nextrun, operation.statecode, operation.statuscode],
    ];
  };
  const whole = (ms) => new Date(ms).toISOString();
  const later = await bulkDelete(admin, { start: new Date(START + 60_750).toISOString() });
  const waiting = [whole(START + 60_000), 1, 10];
  assert.deepEqual(rows(later), [waiting, waiting], 'whole seconds, Suspended and Waiting until then');
  // Queries that match nothing: only the rows of these two jobs are read.
  const now = await bulkDelete(admin, { group: 'none', start: new Date(START + 250).toISOString() });
  assert.deepEqual(rows(now), [
    [whole(START), 0, 0],
    [whole(START), 0, 0],
  ]);
  const past = await bulkDelete(admin, { group: 'none', start: new Date(START - 3_600_000).toISOString() });
  assert.deepEqual(rows(past)[0], [whole(START - 3_600_000), 0, 0], 'a time already past is kept as well');
  const none = await bulkDelete(admin, { group: 'none' });
  assert.deepEqual(rows(none), [
    [null, 0, 0],
    [null, 0, 0],
  ]);
  await scheduler.runDue();
  await backend.settle();
  assert.equal(names().length, 4);
  assert.deepEqual(rows(later), [waiting, waiting], 'not before its StartDateTime');
  assert.deepEqual(rows(now)[0].slice(1), [3, 30]);
  await scheduler.advance(60_000);
  await backend.settle();
  assert.deepEqual(names(), ['kept']);
  const done = [whole(START + 60_000), 3, 30];
  assert.deepEqual(rows(later), [done, done]);
});

// @test-kind observation: one hosted Dataverse environment, 2026-12-05, two runs of a plug-in step sending BulkDeleteRequest over three rows of which a Delete plug-in refused one: the job ended statecode 3 / statuscode 30 with successcount 2 and failurecount 1, and bulkdeletefailure held two rows for the refused record, both with its regardingobjectid, the job, the operation and orderedqueryindex 0: one with errordescription "1 record(s) failed to be deleted. Error: <the plug-in message>" and errornumber -2147220891, one with the fixed "One or more records consistently failed to be deleted" text and errornumber -2147187659; read without an order, so the order of the two rows is not established, and only one failed record per job was measured
test('a row the job cannot delete is recorded as a failure and the other matches are still deleted', async (t) => {
  const handlers = new Map([
    [
      'Invented.KeepSecond',
      ({ previous }) => {
        if (previous?.x_name === 'second') throw new Error('Invented refusal of the second row');
      },
    ],
  ]);
  const steps = [
    {
      id: '77100000-0000-4000-8000-0000000000a1',
      entity: 'x_item',
      message: 'Delete',
      stage: 10,
      mode: 0,
      typeName: 'Invented.KeepSecond',
      enabled: true,
      rank: 1,
      assemblyId: 'invented',
      supportedDeployment: 0,
      filteringAttributes: [],
      images: [],
    },
  ];
  const { store, scheduler, backend, userId, bulkDelete, names } = await organization(t, { steps, handlers });
  const jobId = (await bulkDelete(userId('Invented admin'))).results.JobId.value;
  await scheduler.runDue();
  await backend.settle();
  assert.deepEqual(names(), ['kept', 'second']);
  const job = store.tableRows('asyncoperation').find((row) => row.asyncoperationid === jobId);
  assert.deepEqual([job.statecode, job.statuscode], [3, 30], 'a row failure does not fail the job');
  const operation = store.tableRows('bulkdeleteoperation').find((row) => row.asyncoperationid === jobId);
  assert.equal(operation.successcount, 2);
  assert.equal(operation.failurecount, 1);
  const failures = store.tableRows('bulkdeletefailure').filter((row) => row.asyncoperationid === jobId);
  const second = store.tableRows('x_item').find((row) => row.x_name === 'second').x_itemid;
  const common = {
    asyncoperationid: jobId,
    bulkdeleteoperationid: operation.bulkdeleteoperationid,
    regardingobjectid: { id: second, logical_name: 'x_item' },
    orderedqueryindex: 0,
  };
  assert.deepEqual(
    failures.map(({ bulkdeletefailureid, name, ...row }) => row),
    [
      {
        errornumber: -2147220891,
        errordescription: '1 record(s) failed to be deleted. Error: Invented refusal of the second row',
        ...common,
      },
      {
        errornumber: -2147187659,
        errordescription:
          'One or more records consistently failed to be deleted. Please check errors, fix (if any user errors and engage Microsoft Support if needed help) and try this action again in dark hours for best results.',
        ...common,
      },
    ],
  );
});

test('a plug-in SDK BulkDeleteRequest without prvBulkDelete is refused and queues nothing', async (t) => {
  const { store, userId, bulkDelete, names } = await organization(t);
  await assert.rejects(
    async () => bulkDelete(userId('Invented plain')),
    (error) => /prvBulkDelete/.test(error.message),
  );
  assert.equal(store.tableRows('asyncoperation').filter((row) => row.operationtype === 13).length, 0);
  assert.equal(names().length, 4);
});

test('a bulk delete job queued inside a transaction that rolls back never exists', async (t) => {
  const { store, scheduler, backend, userId, bulkDelete, names } = await organization(t);
  await assert.rejects(
    store.transact(async () => {
      await bulkDelete(userId('Invented admin'));
      throw new Error('Invented rollback after the request');
    }),
    /Invented rollback/,
  );
  await scheduler.runDue();
  await backend.settle();
  assert.equal(store.tableRows('asyncoperation').filter((row) => row.operationtype === 13).length, 0);
  assert.equal(names().length, 4);
});
