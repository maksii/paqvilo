// @test-kind contract: which requests commit beside a waiting flow run, and how a run that a row, a schedule or another flow starts is seen, cancelled and ended while it waits (mirage/docs/operations.md, Services that call back)
import test from 'node:test';
import assert from 'node:assert/strict';
import { CASE, CONNECTOR, callbackHost, dataverse, post, reply, request } from './support/flow-callback-host.mjs';
import { entityValue, execute, pair, str } from './support/soap-requests.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';

const id = (n) => `77777777-7777-4777-8777-0000000000${n}`;
const CUSTOM = id('d1'),
  AUTOMATIC = id('d2'),
  SCHEDULED = id('d3'),
  PARENT = id('d4'),
  CHILD = id('d5'),
  LOOP = id('d6'),
  PERFORMED = id('d7');
const own = dataverse('UpdateOnlyRecord', { entityName: 'x_cases', recordId: CASE, 'item/x_name': 'of the run' });
const created = { Own: ['Succeeded'] };
// The run waits longer than a client: a request that waits for the run fails instead of holding the test.
const LIMIT = { timeout: 60_000 };
const until = async (check, what) => {
  const end = Date.now() + 20_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const ran = (runs) => runs.map(({ status, errorCode }) => [status, errorCode]);

test(
  'the Web API, a change set, SOAP and the portal answer while a run waits for a custom connector',
  LIMIT,
  async (t) => {
    const flows = () => ({
      [CUSTOM]: {
        triggers: request,
        actions: {
          Own: own,
          Call: {
            type: 'OpenApiConnection',
            runAfter: created,
            inputs: {
              host: { apiId: `/providers/Microsoft.PowerApps/apis/${CONNECTOR}`, operationId: 'Work' },
              parameters: {},
            },
          },
          Reply: reply('Call'),
        },
      },
    });
    const { sim, service, api, authorization, write, run, names } = await callbackHost(t, flows, { portal: true });
    const signal = () => AbortSignal.timeout(10_000);
    const portal = (body) =>
      fetch(`${sim.url}/_api/x_cases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: sim.csrf },
        body: JSON.stringify(body),
        signal: signal(),
      });
    const seen = {};
    service.connector = async () => {
      seen.webApi = await write('web api');
      const batch = [
        '--b',
        'Content-Type: multipart/mixed;boundary=c',
        '',
        '--c',
        'Content-Type: application/http',
        'Content-Transfer-Encoding: binary',
        'Content-ID: 1',
        '',
        'POST /api/data/v9.2/x_cases HTTP/1.1',
        'Content-Type: application/json',
        '',
        '{"x_name":"change set"}',
        '--c--',
        '--b--',
        '',
      ].join('\r\n');
      const answer = await api('POST', '$batch', batch, { 'content-type': 'multipart/mixed;boundary=b' });
      seen.changeSet = /HTTP\/1\.1 (\d+)/.exec(await answer.text())?.[1];
      const soap = await fetch(`${sim.dataverse.origin}/XRMServices/2011/Organization.svc/web`, {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'text/xml; charset=utf-8',
          SOAPAction: `${NS.svc}/IOrganizationService/Execute`,
        },
        body: execute('CreateRequest', 'Create', [
          pair('Target', entityValue('x_case', [pair('x_name', str('soap'))])),
        ]),
        signal: signal(),
      });
      seen.soap = soap.status;
      seen.portal = (await portal({ x_name: 'portal' })).status;
    };
    const answer = await run(CUSTOM);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(seen, { webApi: 204, changeSet: '204', soap: 200, portal: 204 });
    assert.deepEqual(await names(), ['change set', 'of the run', 'portal', 'soap', 'web api']);
  },
);

const outer = (origin) => ({
  [PARENT]: {
    triggers: request,
    actions: {
      Own: own,
      Child: { type: 'Workflow', runAfter: created, inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
      Reply: reply('Child'),
    },
  },
  [CHILD]: {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
    actions: {
      Row: dataverse('CreateRecord', { entityName: 'x_cases', 'item/x_name': 'of the child' }),
      Call: post(`${origin}/child`, { Row: ['Succeeded'] }),
      Reply: reply('Call'),
    },
  },
  [LOOP]: {
    triggers: request,
    actions: {
      Own: own,
      // Beside the loop: a file, whose write is in progress when the loop starts to wait.
      File: dataverse(
        'UpdateEntityFileImageFieldContent',
        {
          entityName: 'x_cases',
          recordId: CASE,
          fileImageFieldName: 'x_file',
          'x-ms-file-name': 'a.txt',
          item: 'YQ==',
        },
        created,
      ),
      Each: {
        type: 'Foreach',
        foreach: [1, 2, 3],
        runAfter: created,
        actions: {
          Call: post(`${origin}/loop`),
          Row: dataverse(
            'CreateRecord',
            { entityName: 'x_cases', 'item/x_name': "@concat('loop ', item())" },
            { Call: ['Succeeded'] },
          ),
        },
      },
      Reply: { ...reply('Each'), runAfter: { Each: ['Succeeded'], File: ['Succeeded'] } },
    },
  },
});

test(
  'a service that a child flow or a loop calls writes back, and a child can be cancelled while it waits',
  LIMIT,
  async (t) => {
    const { service, api, write, run, runs, names } = await callbackHost(t, outer);
    const seen = [];
    service.child = async () => void seen.push(await write('beside the child'));
    service.loop = async () => void seen.push(await write('beside the loop'));
    assert.equal((await run(PARENT)).status, 200);
    const looped = await run(LOOP);
    assert.equal(looped.status, 200, JSON.stringify(looped.body));
    assert.deepEqual(seen, [204, 204, 204, 204]);
    assert.deepEqual(await names(), [
      ...Array(1).fill('beside the child'),
      ...Array(3).fill('beside the loop'),
      'loop 1',
      'loop 2',
      'loop 3',
      'of the child',
      'of the run',
    ]);

    let cancelled;
    service.child = async () => {
      cancelled = await api('POST', `workflows(${CHILD})/Microsoft.Dynamics.CRM.CancelAllCloudFlowRuns`, {});
    };
    assert.ok((await run(PARENT)).status >= 400);
    assert.equal(cancelled.status, 204);
    assert.deepEqual(runs().slice(-2).sort(), ['Cancelled', 'Failed']);
  },
);

const row = {
  row: {
    type: 'OpenApiConnectionWebhook',
    inputs: {
      host: {
        apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
        operationId: 'SubscribeWebhookTrigger',
      },
      parameters: {
        'subscriptionRequest/message': 1,
        'subscriptionRequest/entityname': 'x_note',
        'subscriptionRequest/scope': 4,
      },
    },
  },
};
const performed = {
  action: {
    type: 'OpenApiConnectionWebhook',
    inputs: {
      host: {
        apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
        operationId: 'BusinessEventsTrigger',
      },
      parameters: { catalog: 'x_invented', category: 'x_events', entityname: 'none', sdkmessagename: 'x_Notify' },
    },
  },
};
const automatic = (origin) => ({
  [AUTOMATIC]: { triggers: row, actions: { Own: own, Call: post(`${origin}/automatic`, created) } },
  [PERFORMED]: { triggers: performed, actions: { Own: own, Call: post(`${origin}/automatic`, created) } },
});

for (const [title, flow, start] of [
  ['a row', AUTOMATIC, ['POST', 'x_notes', {}]],
  ['a performed action', PERFORMED, ['POST', 'x_Notify', {}]],
])
  test(
    `a run that ${title} starts lets others write, is listed while it waits and can be cancelled`,
    LIMIT,
    async (t) => {
      const { sim, service, api, admin, write, names } = await callbackHost(t, automatic);
      const seen = {};
      service.automatic = async () => {
        seen.write = await write('of the service');
        seen.runs = ran((await admin('/flow-runs')).body);
        seen.cancel = (
          await api('POST', `workflows(${flow})/Microsoft.Dynamics.CRM.CancelAllCloudFlowRuns`, {})
        ).status;
      };
      assert.equal((await api(...start)).status, 204);
      const list = async () => (await admin('/flow-runs')).body;
      await until(async () => ['Cancelled', 'Failed', 'Succeeded'].includes((await list())[0]?.status), 'the run ends');
      assert.deepEqual(seen, { write: 204, runs: [['Running', null]], cancel: 204 });
      assert.deepEqual(ran(await list()), [['Cancelled', null]]);
      assert.deepEqual(await names(), ['of the run', 'of the service']);
      await sim.store.scheduler.drain();
      assert.equal(sim.store.tableRows('asyncoperation').filter((job) => job.statecode === 0).length, 0);
    },
  );

test('a run that a row or a schedule starts goes on after its service changed the same row', LIMIT, async (t) => {
  const { sim, service, api, admin } = await callbackHost(t, (origin) => ({
    ...automatic(origin),
    [SCHEDULED]: {
      triggers: { tick: { type: 'Recurrence', recurrence: { frequency: 'Second', interval: 2 } } },
      actions: { Own: own, Call: post(`${origin}/scheduled`, created) },
    },
  }));
  const changed = { automatic: [], scheduled: [] };
  const change = (name) => async () => {
    const answer = await api('PATCH', `x_cases(${CASE})`, { x_name: `${name} ${changed[name].length}` });
    changed[name].push(answer.status);
  };
  service.automatic = change('automatic');
  service.scheduled = change('scheduled');
  const list = async () => (await admin('/flow-runs')).body;
  const ended = async (processId) =>
    (await list()).filter((run) => run.processId === processId && run.status !== 'Running');
  await until(async () => (await ended(SCHEDULED)).length, 'the scheduled run ends');
  await admin(`/operations/${encodeURIComponent(`cloud-flow:${SCHEDULED}`)}`, {
    method: 'PATCH',
    body: { mode: 'mock' },
  });
  await until(async () => (await list()).every((run) => run.status !== 'Running'), 'no run is left');
  assert.deepEqual(ran(await ended(SCHEDULED))[0], ['Succeeded', null]);
  assert.equal(changed.scheduled[0], 204);

  assert.equal((await api('POST', 'x_notes', {})).status, 204);
  await until(async () => (await ended(AUTOMATIC)).length, 'the automatic run ends');
  await sim.store.scheduler.drain();
  assert.deepEqual(changed.automatic, [204], 'the service was called once');
  assert.deepEqual(ran(await ended(AUTOMATIC)), [['Succeeded', null]]);
  assert.equal(sim.store.tableRows('asyncoperation').filter((job) => job.statecode === 0).length, 0);
  assert.equal((await (await api('GET', `x_cases(${CASE})`)).json()).x_name, 'automatic 0');
});
