// @test-kind contract: record requests of others commit while a flow run waits for a service, a pack handler or a retry, and the actions of a run never wait for the run itself (mirage/docs/operations.md, Services that call back)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CASE,
  OTHER,
  callbackHost,
  dataverse,
  post,
  reply,
  request as triggers,
} from './support/flow-callback-host.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000e1',
  WAITING = '77777777-7777-4777-8777-0000000000e2',
  PACK = '77777777-7777-4777-8777-0000000000e3',
  APART = '77777777-7777-4777-8777-0000000000e7';
const created = { Own: ['Succeeded'] };
const definitions = (origin) => ({
  // The run writes a row, then waits for two services at once.
  [FLOW]: {
    triggers,
    actions: {
      Own: dataverse('UpdateOnlyRecord', { entityName: 'x_cases', recordId: CASE, 'item/x_name': 'of the run' }),
      Call: post(`${origin}/@{triggerBody()?['call']}`, created),
      Twin: post(`${origin}/twin`, created),
      Reply: { ...reply('Call'), runAfter: { Call: ['Succeeded'], Twin: ['Succeeded'] } },
    },
  },
  [WAITING]: {
    triggers,
    actions: {
      Pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Second' } } },
      Call: post(`${origin}/resumed`, { Pause: ['Succeeded'] }),
    },
  },
  [PACK]: {
    triggers,
    actions: {
      Call: {
        type: 'OpenApiConnection',
        inputs: {
          host: { apiId: '/providers/Microsoft.PowerApps/apis/x_service', operationId: 'Work' },
          parameters: {},
        },
      },
      Reply: reply('Call'),
    },
  },
  // The run takes an autonumber and stores a file, and the service it calls then does the same on other rows.
  [APART]: {
    triggers,
    actions: {
      Own: dataverse('CreateRecord', { entityName: 'x_cases', 'item/x_name': 'numbered by the run' }),
      File: dataverse(
        'UpdateEntityFileImageFieldContent',
        {
          entityName: 'x_cases',
          recordId: CASE,
          fileImageFieldName: 'x_file',
          'x-ms-file-name': 'run.txt',
          item: Buffer.from('of the run').toString('base64'),
        },
        created,
      ),
      Call: post(`${origin}/apart`, { File: ['Succeeded'] }),
      Late: dataverse(
        'CreateRecord',
        { entityName: 'x_cases', 'item/x_name': 'numbered late' },
        { Call: ['Succeeded'] },
      ),
      Reply: reply('Late'),
    },
  },
});

// A run that waits for itself would hold its host for good, so each test ends on its own.
const LIMIT = { timeout: 60_000 };

test('a service that a flow run calls writes back before it answers', LIMIT, async (t) => {
  const { service, seen, api, write, run, names, runs } = await callbackHost(t, definitions);

  // Two parallel calls. The service sees what the run wrote before it called; all keep their rows.
  let visible;
  service.commit = async () => {
    visible = await names();
    seen.push(await write('of the service'));
  };
  service.twin = async () => {
    seen.push(await write('of the twin'));
  };
  assert.equal((await run(FLOW, { call: 'commit' })).status, 200);
  assert.deepEqual(seen.splice(0), [204, 204]);
  assert.ok(visible.includes('of the run'), 'the service sees the row that the run changed');
  assert.deepEqual(await names(), ['of the run', 'of the service', 'of the twin']);

  // The run fails, and the row of the service stays.
  delete service.twin;
  service.fail = async () => {
    seen.push(await write('of the failed call'));
    return 404;
  };
  assert.ok((await run(FLOW, { call: 'fail' })).status >= 400);
  assert.deepEqual(seen.splice(0), [204]);
  assert.ok((await names()).includes('of the failed call'));

  // A write of somebody else does not wait for a retry either.
  let attempt = 0;
  const refused = Promise.withResolvers(),
    written = Promise.withResolvers();
  service.retry = async () => {
    if (++attempt > 1) return written.promise;
    setImmediate(refused.resolve);
    return 503;
  };
  const retrying = run(FLOW, { call: 'retry' });
  await refused.promise;
  assert.equal(await write('during the retry wait'), 204);
  written.resolve(200);
  assert.equal((await retrying).status, 200);
  assert.equal(attempt, 2);

  // Both change the same row, the service last: its change stays, and the run goes on.
  await api('PATCH', `x_cases(${CASE})`, { x_name: 'before' });
  service.same = async () => {
    seen.push((await api('PATCH', `x_cases(${CASE})`, { x_name: 'by the service' })).status);
  };
  const changed = await run(FLOW, { call: 'same' });
  assert.deepEqual(seen.splice(0), [204]);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const row = await (await api('GET', `x_cases(${CASE})`)).json();
  assert.equal(row.x_name, 'by the service');
  assert.deepEqual(runs().sort(), ['Failed', 'Succeeded', 'Succeeded', 'Succeeded']);
});

test('a pack connector and a resumed run let others write as well', LIMIT, async (t) => {
  const { service, seen, write, run, names } = await callbackHost(t, definitions);
  assert.equal((await run(PACK)).status, 200);
  assert.deepEqual(seen.splice(0), [204]);

  const called = Promise.withResolvers();
  service.resumed = async () => called.resolve(await write('of the resumed call').catch((error) => error));
  assert.equal((await run(WAITING)).status, 202);
  assert.equal(await called.promise, 204);
  assert.deepEqual(await names(), ['before', 'of the pack handler', 'of the resumed call']);
});

test('a run and the service it calls both take an autonumber and store a file', LIMIT, async (t) => {
  const { service, seen, api, write, run } = await callbackHost(t, definitions);
  service.apart = async () => {
    seen.push(await write('numbered by the service'));
    const upload = await api('PATCH', `x_notes(${OTHER})/x_file`, 'of the service', {
      'content-type': 'application/octet-stream',
      'x-ms-file-name': 'service.txt',
    });
    seen.push(upload.status);
  };
  const answer = await run(APART);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(seen, [204, 204]);
  const rows = (await (await api('GET', 'x_cases?$select=x_name,x_number&$orderby=x_number')).json()).value;
  assert.deepEqual(
    rows.filter((row) => row.x_number).map((row) => [row.x_name, row.x_number]),
    [
      ['numbered by the run', 'N-1000'],
      ['numbered by the service', 'N-1001'],
      ['numbered late', 'N-1002'],
    ],
  );
  const file = async (address) => (await api('GET', `${address}/x_file/$value`)).text();
  assert.equal(await file(`x_cases(${CASE})`), 'of the run');
  assert.equal(await file(`x_notes(${OTHER})`), 'of the service');
  assert.equal(await write('numbered after'), 204);
  assert.equal((await api('GET', "x_cases?$filter=x_number eq 'N-1003'").then((r) => r.json())).value.length, 1);
});
