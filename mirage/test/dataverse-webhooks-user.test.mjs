// @test-kind unproven: which system user a change without a request caller reports is a local model (modifiedby, else SYSTEM)
// Web hook contexts of writes no Dataverse user sends (administration, pack rules, scheduled flows, data packs): every frame
// still names a user and a business unit. One in-process loopback receiver; invented table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { serviceEndpointDelivery } from '../lib/dataverse-webhooks.mjs';
import { widgetApi, wireRegisteredSteps } from './support/service-endpoint-pipeline.mjs';

const WIDGET = 'bbbbbbbb-0000-4000-8000-000000000041';
const ENDPOINT = 'cccccccc-0000-4000-8000-000000000041';

test('a write without a request user reports the user of modifiedby, else SYSTEM, with its business unit', async (t) => {
  const bodies = [];
  const receiver = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver.close());
  const { store, api, messageId, filterId } = await widgetApi('contoso');
  const url = `http://127.0.0.1:${receiver.address().port}/hook`;
  await store.create(
    'serviceendpoint',
    { serviceendpointid: ENDPOINT, name: 'Invented hook', url, authtype: 5, contract: 8, authvalue: '' },
    { admin: true },
  );
  const updateMessage = store.tableRows('sdkmessage').find((row) => row.name === 'Update').sdkmessageid;
  const updateFilter = store
    .tableRows('sdkmessagefilter')
    .find(
      (row) => row.sdkmessageid === updateMessage && row.primaryobjecttypecode === 'contoso_widget',
    ).sdkmessagefilterid;
  let step = 0;
  for (const [message, filter] of [
    [messageId, filterId],
    [updateMessage, updateFilter],
  ])
    for (const mode of [0, 1])
      await store.create(
        'sdkmessageprocessingstep',
        {
          sdkmessageprocessingstepid: `dddddddd-0000-4000-8000-00000000004${++step}`,
          name: `Invented step ${step}`,
          sdkmessageid: message,
          sdkmessagefilterid: filter,
          eventhandler: { id: ENDPOINT, logical_name: 'serviceendpoint' },
          stage: 40,
          mode,
          rank: 1,
          statecode: 0,
          supporteddeployment: 0,
        },
        { admin: true },
      );
  const runner = wireRegisteredSteps(store, serviceEndpointDelivery(store));
  t.after(async () => {
    await runner.close();
    await api.close();
  });

  const users = store.tableRows('systemuser');
  const system = users.find((row) => row.fullname === 'SYSTEM');
  const userFacts = async (write) => {
    bodies.length = 0;
    await write();
    await runner.drain();
    const frames = [];
    for (const body of bodies) for (let frame = body; frame; frame = frame.ParentContext) frames.push(frame);
    assert.deepEqual(
      [...new Set(bodies.map((body) => body.Mode))].sort((a, b) => a - b),
      [0, 1],
    );
    return new Set(frames.map((frame) => [frame.InitiatingUserId, frame.UserId, frame.BusinessUnitId].join()));
  };
  const expected = (user) =>
    new Set([[user.systemuserid, user.systemuserid, user.businessunitid.id ?? user.businessunitid].join()]);

  // No modifiedby to read: the platform's own SYSTEM user.
  assert.deepEqual(
    await userFacts(() =>
      store.create('contoso_widget', { contoso_widgetid: WIDGET, contoso_name: 'a' }, { admin: true }),
    ),
    expected(system),
  );

  // The row names who changed it last; the administration keeps that stamp, so the context names the same user.
  const clerk = {
    systemuserid: 'eeeeeeee-0000-4000-8000-000000000041',
    fullname: 'Invented Clerk',
    businessunitid: system.businessunitid,
  };
  await store.transact(() => {
    store.state.tables.systemuser.push(clerk);
    store.state.tables.contoso_widget[0].modifiedby = { id: clerk.systemuserid, logical_name: 'systemuser' };
  });
  assert.deepEqual(
    await userFacts(() => store.update('contoso_widget', WIDGET, { contoso_name: 'b' }, { admin: true })),
    expected(clerk),
  );
});
