// @test-kind unproven: local model of synchronous web hook steps inside the write transaction; no native capture cited
// Webhook RemoteExecutionContext transaction flags (dataverse-webhooks.mjs remoteExecutionContext): IsInTransaction comes from
// the pipeline's transaction state, Mode from the delivery. A PreValidation step outside an existing transaction does not
// participate, PreOperation and PostOperation steps participate, asynchronous steps never do. An asynchronous PostOperation
// step has Mode 1; RemoteExecutionContext.IsExecutingOffline is true only for the offline Outlook client.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { serviceEndpointDelivery } from '../lib/dataverse-webhooks.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { widgetApi, wireRegisteredSteps } from './support/service-endpoint-pipeline.mjs';

const WIDGET = 'bbbbbbbb-0000-4000-8000-000000000073';
const ENDPOINT = 'cccccccc-0000-4000-8000-000000000073';
const STEPS = [
  [10, 0, 'dddddddd-0000-4000-8000-000000000710'],
  [20, 0, 'dddddddd-0000-4000-8000-000000000720'],
  [40, 0, 'dddddddd-0000-4000-8000-000000000740'],
  [40, 1, 'dddddddd-0000-4000-8000-000000000741'],
];

/** A loopback endpoint that hands each request to `answer(body, res)`; its URL. */
async function endpoint(t, answer) {
  const receiver = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => answer(JSON.parse(Buffer.concat(chunks).toString('utf8')), res));
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        receiver.close(resolve);
        receiver.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${receiver.address().port}/hook`;
}

test('IsInTransaction and Mode follow the pipeline stage, its transaction and the delivery mode', async (t) => {
  const received = [];
  // after hooks run in registration order, so this one runs while the API may still hold keep-alive sockets to it.
  const url = await endpoint(t, (body, res) => {
    received.push(body);
    res.writeHead(200);
    res.end();
  });

  const { store, api, messageId, filterId } = await widgetApi('x');
  await store.create(
    'serviceendpoint',
    {
      serviceendpointid: ENDPOINT,
      name: 'Invented hook',
      url,
      authtype: 5,
      contract: 8,
      authvalue: '',
    },
    { admin: true },
  );
  for (const [stage, mode, id] of STEPS) {
    await store.create(
      'sdkmessageprocessingstep',
      {
        sdkmessageprocessingstepid: id,
        name: `Invented step ${stage}/${mode}`,
        sdkmessageid: messageId,
        sdkmessagefilterid: filterId,
        eventhandler: { id: ENDPOINT, logical_name: 'serviceendpoint' },
        stage,
        mode,
        rank: 1,
        statecode: 0,
        supporteddeployment: 0,
      },
      { admin: true },
    );
  }
  const webhooks = serviceEndpointDelivery(store);
  const runner = wireRegisteredSteps(store, webhooks);
  ownedFixture(t).add(async () => {
    await runner.close();
    await api.close();
  });

  await store.create('x_widget', { x_widgetid: WIDGET, x_name: 'Invented' }, { admin: true });
  await runner.drain();
  const flags = Object.fromEntries(
    received.map((body) => [`${body.Stage}/${body.Mode}`, [body.IsInTransaction, body.IsExecutingOffline]]),
  );
  assert.deepEqual(flags, {
    '10/0': [false, false], // PreValidation, no transaction yet
    '20/0': [true, false], // synchronous PreOperation, inside the transaction
    '40/0': [true, false], // synchronous PostOperation, inside the transaction
    '40/1': [false, false], // asynchronous, after commit
  });
});

const ITEMS = [1, 2, 3].map((n) => `aaaaaaaa-0000-4000-8000-00000000007${n}`);
/** Three rows whose Create and Update wait for a web hook, and whose reads run a step; `answer` is that of the endpoint. */
async function hookedItems(t, answer) {
  const url = await endpoint(t, (body, res) => answer(body, res));
  const f = await contractModuleFixture(t, {
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: { x_name: { dataverseType: 'nvarchar' } },
      },
    },
    tables: {
      x_item: ITEMS.map((x_itemid) => ({ x_itemid, x_name: 'old', versionnumber: 5 })),
      serviceendpoint: [
        { serviceendpointid: ENDPOINT, name: 'Contoso hook', url, authtype: 5, contract: 8, authvalue: '' },
      ],
    },
    extension: { name: 'hooked-items', install() {} },
  });
  const step = (message, n, delivery) => ({
    id: `dddddddd-0000-4000-8000-00000000075${n}`,
    name: `Contoso ${message}`,
    enabled: true,
    entity: 'x_item',
    message,
    stage: 40,
    rank: 1,
    mode: 0,
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
    ...delivery,
  });
  const code = { typeName: 'Contoso.Reads', assemblyId: 'contoso' };
  const steps = [
    ...['Create', 'Update'].map((message, n) => step(message, n, { serviceEndpointId: ENDPOINT })),
    ...['Retrieve', 'RetrieveMultiple'].map((message, n) => step(message, n + 2, code)),
  ];
  const handlers = new Map(steps.slice(2).map(({ id }) => [id, () => undefined]));
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  const rename = async (n, x_name) => (await f.request('PATCH', `/x_items(${ITEMS[n]})`, { x_name })).status;
  const one = async (n) => (await (await f.request('GET', `/x_items(${ITEMS[n]})?$select=x_name`)).json()).x_name;
  const all = async () =>
    (await (await f.request('GET', '/x_items?$select=x_name&$orderby=x_itemid')).json()).value.map((row) => row.x_name);
  const batch = (...items) =>
    f.request('POST', '/$batch', {
      requests: items.map(([n, x_name], index) => ({
        id: String(index + 1),
        method: 'PATCH',
        url: `x_items(${ITEMS[n]})`,
        headers: { 'content-type': 'application/json' },
        body: { x_name },
        atomicityGroup: 'g',
      })),
    });
  return { ...f, rename, one, all, batch };
}
const nameOf = ({ InputParameters }) =>
  InputParameters.find(({ key }) => key === 'Target').value.Attributes.find(({ key }) => key === 'x_name').value;

// @test-kind contract: while a synchronous web hook step waits, other requests see and change the committed rows, as beside a CLR step (mirage/docs/dataverse-plugins.md, Service callbacks during CLR execution)
test(
  'a write that waits for its web hook shows its rows to no one and holds up no one',
  { timeout: 20_000 },
  async (t) => {
    let open;
    const both = new Promise((resolve) => (open = resolve));
    let entered;
    const inside = new Promise((resolve) => (entered = resolve));
    const { rename, one, all } = await hookedItems(t, async (body, res) => {
      const name = nameOf(body);
      entered();
      // The endpoint answers the first writer only when the second one has reached it.
      if (name === 'refused') await both;
      else open();
      res.writeHead(name === 'refused' ? 500 : 200);
      res.end();
    });
    const refused = rename(0, 'refused');
    await inside;
    assert.deepEqual([await one(0), await all()], ['old', ['old', 'old', 'old']]);
    assert.equal(await rename(1, 'kept'), 200);
    assert.equal(await refused, 400);
    assert.deepEqual([await one(0), await all()], ['old', ['old', 'kept', 'old']]);
  },
);

// @test-kind contract: a web hook calls the organization back during its step; a change of the row that waits fails the waiting writer with 409 (mirage/docs/dataverse-plugins.md)
test('a web hook reads and writes the organization before it answers', { timeout: 20_000 }, async (t) => {
  const seen = [];
  const site = await hookedItems(t, async (body, res) => {
    const name = nameOf(body);
    if (name === 'outer') seen.push(await site.one(0), await site.rename(1, 'inner'));
    if (name === 'conflict') seen.push(await site.rename(2, 'first'));
    res.writeHead(200);
    res.end();
  });
  assert.equal(await site.rename(0, 'outer'), 200);
  assert.deepEqual(seen.splice(0), ['old', 200]);
  assert.deepEqual(await site.all(), ['outer', 'inner', 'old']);
  assert.equal(await site.rename(2, 'conflict'), 409);
  assert.deepEqual(seen, [200]);
  assert.deepEqual(await site.all(), ['outer', 'inner', 'first']);
});

/** `begun` resolves once a request waits for a row, with the end of that wait; `held()` tells whether one did. */
function rowWait(t, store) {
  const { claimRow } = store,
    waits = Promise.withResolvers();
  let held = false;
  t.mock.method(store, 'claimRow', function (...row) {
    const wait = claimRow.apply(this, row);
    if (wait) {
      held = true;
      waits.resolve({
        end: wait.then(
          () => 'goes on',
          (error) => error.code,
        ),
      });
    }
    return wait;
  });
  return { begun: waits.promise, held: () => held };
}

// @test-kind contract: a change set that a web hook sends back, and the hook of a write that a hook made, are answered at once as well (mirage/docs/dataverse-plugins.md)
test(
  'a change set of a web hook, and a hook behind a hook, never wait for the writer',
  { timeout: 20_000 },
  async (t) => {
    const seen = [];
    const site = await hookedItems(t, async (body, res) => {
      const name = nameOf(body);
      if (name === 'set')
        seen.push((await (await site.batch([1, 'of the set'], [0, 'of the set'])).text()).includes('204'));
      if (name === 'first') seen.push(['second', await site.rename(1, 'second')]);
      if (name === 'second') seen.push(['third', await site.rename(2, 'third')]);
      res.writeHead(200);
      res.end();
    });
    const wait = rowWait(t, site.store);
    assert.equal(await site.rename(0, 'set'), 409);
    assert.deepEqual(seen.splice(0), [true]);
    assert.deepEqual(await site.all(), ['of the set', 'of the set', 'old']);
    // The hook of the second write changes the row of the first writer.
    assert.equal(await site.rename(2, 'first'), 409);
    assert.deepEqual(seen, [
      ['third', 200],
      ['second', 200],
    ]);
    assert.deepEqual(await site.all(), ['of the set', 'second', 'third']);
    assert.equal(wait.held(), false);
  },
);

// @test-kind contract: a page in a browser is no service that calls back, so its change of the row waits for the web hook and both are kept (mirage/docs/dataverse-plugins.md)
test('a change that a page sends while a web hook is asked waits for it', { timeout: 20_000 }, async (t) => {
  const asked = Promise.withResolvers(),
    answers = Promise.withResolvers();
  const site = await hookedItems(t, async (body, res) => {
    if (nameOf(body) === 'first') {
      asked.resolve();
      await answers.promise;
    }
    res.writeHead(200);
    res.end();
  });
  const wait = rowWait(t, site.store);
  const first = site.rename(0, 'first');
  await asked.promise;
  const page = site.request('PATCH', `/x_items(${ITEMS[0]})`, { x_name: 'page' }, { origin: site.server.origin });
  await wait.begun;
  answers.resolve();
  assert.deepEqual([await first, (await page).status], [200, 200]);
  assert.deepEqual(await site.all(), ['page', 'old', 'old']);
});

// @test-kind contract: a request that waits for a row ends with the listener it came in by, and writes nothing later
test('closing the service ends a request that waits for a row', { timeout: 20_000 }, async (t) => {
  const asked = Promise.withResolvers(),
    answers = Promise.withResolvers();
  const site = await hookedItems(t, async (body, res) => {
    asked.resolve();
    await answers.promise;
    res.writeHead(200);
    res.end();
  });
  const wait = rowWait(t, site.store);
  const first = site.rename(0, 'first').catch(() => 'closed');
  await asked.promise;
  const page = site
    .request('PATCH', `/x_items(${ITEMS[0]})`, { x_name: 'page' }, { origin: site.server.origin })
    .catch(() => 'closed');
  const { end } = await wait.begun;
  await site.server.close();
  await Promise.all([first, page]);
  // The web hook has not answered yet.
  assert.equal(await end, 'HostEnded');
  answers.resolve();
  await site.store.transact(() => {});
  assert.equal(site.store.tableRows('x_item')[0].x_name, 'first');
});
