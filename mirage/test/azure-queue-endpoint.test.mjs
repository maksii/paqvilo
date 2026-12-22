// @test-kind contract: the local Queue endpoint's REST contract (https://learn.microsoft.com/rest/api/storageservices/queue-service-rest-api) over synthetic messages shared with the flow Queues connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

const code = (reply) => reply.headers['x-ms-error-code'];
const value = (reply, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(reply.text)?.[1];
const message = (text) => ({ body: `<QueueMessage><MessageText>${text}</MessageText></QueueMessage>` });

test('a message is sent, peeked, received, updated and deleted', async (t) => {
  const clock = fixedClock();
  const { queue } = await startEndpoints(t, { clock });
  assert.equal((await queue('PUT', '/orders')).status, 201);
  const sent = await queue('POST', '/orders/messages', message('a &amp; b'));
  assert.equal(sent.status, 201);
  assert.ok(value(sent, 'MessageId') && value(sent, 'PopReceipt') && value(sent, 'TimeNextVisible'));
  assert.equal(Date.parse(value(sent, 'ExpirationTime')) - Date.parse(value(sent, 'InsertionTime')), 7 * 86_400_000);
  const peeked = await queue('GET', '/orders/messages?peekonly=true');
  assert.deepEqual([value(peeked, 'MessageText'), value(peeked, 'PopReceipt')], ['a &amp; b', undefined]);

  const got = await queue('GET', '/orders/messages?visibilitytimeout=30');
  assert.deepEqual([value(got, 'MessageText'), value(got, 'DequeueCount')], ['a &amp; b', '1']);
  const at = (reply, receipt) =>
    `/orders/messages/${value(got, 'MessageId')}?popreceipt=${encodeURIComponent(receipt)}${reply}`;
  const updated = await queue('PUT', at('&visibilitytimeout=0', value(got, 'PopReceipt')), message('changed'));
  assert.equal(updated.status, 204);
  assert.ok(updated.headers['x-ms-time-next-visible']);
  const later = await queue('GET', '/orders/messages');
  assert.deepEqual([value(later, 'MessageText'), value(later, 'DequeueCount')], ['changed', '2']);
  clock.advance(60_000);
  const removed = await queue('DELETE', at('', value(later, 'PopReceipt')));
  assert.equal(removed.status, 204, 'the last receipt still deletes after the visibility timeout');
  assert.match((await queue('GET', '/orders/messages')).text, /<QueueMessagesList \/>/);
});

// @test-kind observation: statuses and error codes recorded from Azure Queue Storage with its .NET client on 2026-12-22.
test('conflicts, receipts and limits answer as the service does', async (t) => {
  const { queue } = await startEndpoints(t);
  const create = (owner) => queue('PUT', '/orders', { headers: { 'x-ms-meta-owner': owner } });
  assert.equal((await create('a')).status, 201);
  assert.equal((await create('a')).status, 204);
  const other = await create('b');
  assert.deepEqual([other.status, code(other)], [409, 'QueueAlreadyExists']);
  await queue('POST', '/orders/messages', message('x'));
  const first = await queue('GET', '/orders/messages?visibilitytimeout=1');
  const at = (receipt) => `/orders/messages/${value(first, 'MessageId')}?popreceipt=${receipt}`;
  await queue('PUT', `${at(value(first, 'PopReceipt'))}&visibilitytimeout=5`, message('y'));
  for (const [reply, status, expected] of [
    [queue('DELETE', at(value(first, 'PopReceipt'))), 404, 'MessageNotFound'],
    [queue('DELETE', at('nonsense')), 400, 'PopReceiptMismatch'],
    [queue('GET', '/orders/messages?numofmessages=33'), 400, 'OutOfRangeQueryParameterValue'],
    [queue('POST', '/orders/messages', message('x'.repeat(65_537))), 413, 'RequestBodyTooLarge'],
    [queue('POST', '/none/messages', message('x')), 404, 'QueueNotFound'],
  ]) {
    const answer = await reply;
    assert.deepEqual([answer.status, code(answer)], [status, expected]);
  }
});

test('queues list in pages, keep metadata and share their messages with flows', async (t) => {
  const connectorId = 'shared_azurequeues';
  const parameters = { account: 'contosofiles', queue: 'orders' };
  const { queue, providers } = await startEndpoints(t, {
    connections: { [connectorId]: { provider: 'azure-queues', connector: connectorId, settings: { parameters } } },
  });
  await queue('PUT', '/orders', { headers: { 'x-ms-meta-owner': 'Contoso' } });
  await queue('PUT', '/returns');
  const page = await queue('GET', '/?comp=list&maxresults=1&include=metadata');
  assert.deepEqual([value(page, 'Name'), value(page, 'owner')], ['orders', 'Contoso']);
  const next = await queue('GET', `/?comp=list&maxresults=1&marker=${value(page, 'NextMarker')}`);
  assert.equal(value(next, 'Name'), 'returns');
  const { connectors } = providers;
  await connectors.invoke({
    connectorId,
    operationId: 'PutMessage_V2',
    connection: connectors.resolve({ connectorId, connectionId: connectorId }),
    parameters: { storageAccountName: 'contosofiles', queueName: 'orders', message: 'from a flow' },
  });
  assert.equal((await queue('GET', '/orders?comp=metadata')).headers['x-ms-approximate-messages-count'], '1');
  assert.equal(value(await queue('GET', '/orders/messages'), 'MessageText'), 'from a flow');
  await queue('POST', '/orders/messages', message('again'));
  assert.equal((await queue('DELETE', '/orders/messages')).status, 204);
  assert.equal((await queue('DELETE', '/orders')).status, 204);
  assert.equal((await queue('GET', '/orders?comp=metadata')).status, 404);
});

// @test-kind compatibility: an XML parser reads a raw carriage return as a line feed (https://www.w3.org/TR/xml/#sec-line-ends), so an answer writes it as a reference. Not compared with Azure Queue Storage.
test('carriage returns of a message reach a client that parses the answer', async (t) => {
  const { queue, store } = await startEndpoints(t);
  await queue('PUT', '/lines');
  await queue('POST', '/lines/messages', message('a&#xD;&#xA;b&#13;c'));
  await queue('POST', '/lines/messages', message('a\r\nb\rc')); // as the .NET client writes it
  assert.deepEqual(
    Object.values(store.state.simulator.azureQueues)[0].map((row) => row.text),
    ['a\r\nb\rc', 'a\r\nb\rc'],
  );
  for (const reply of [
    await queue('GET', '/lines/messages?peekonly=true&numofmessages=2'),
    await queue('GET', '/lines/messages?numofmessages=2'),
  ]) {
    assert.equal(reply.text.split('<MessageText>a&#xD;\nb&#xD;c</MessageText>').length, 3, reply.text);
    assert.ok(!reply.text.includes('\r'));
  }
  // Released Azure clients for Node.js do not decode the reference. They get the raw character and read it as a line feed.
  await queue('POST', '/lines/messages', message('{&#xD;&#xA;note: &amp;#xD; }'));
  const node = await queue('GET', '/lines/messages', {
    headers: { 'user-agent': 'azsdk-js-azure-storage-queue/12.29.0 core-rest-pipeline/1.22.0 Node/22.0.0' },
  });
  assert.equal(value(node, 'MessageText'), '{\r\nnote: &amp;#xD; }');
});

test('polling an empty queue does not save the state', async (t) => {
  const clock = fixedClock();
  const { queue, store } = await startEndpoints(t, { clock });
  await queue('PUT', '/orders');
  const save = store.save.bind(store);
  let saves = 0;
  store.save = (...args) => {
    saves += 1;
    return save(...args);
  };
  const empty = async () => {
    const reply = await queue('GET', '/orders/messages');
    assert.match(reply.text, /<QueueMessagesList \/>/);
    return saves;
  };
  assert.equal(await empty(), 0);
  await queue('POST', '/orders/messages?visibilitytimeout=10', message('later'));
  assert.equal(await empty(), 1, 'a hidden message changes nothing');
  clock.advance(10_000);
  const got = await queue('GET', '/orders/messages?visibilitytimeout=5');
  assert.equal(value(got, 'MessageText'), 'later');
  assert.equal(await empty(), 2);
  await queue('POST', '/orders/messages?messagettl=60&visibilitytimeout=30', message('expires'));
  clock.advance(5000);
  assert.equal(value(await queue('GET', '/orders/messages'), 'DequeueCount'), '2', 'visible again');
  assert.equal(code(await queue('GET', '/none/messages')), 'QueueNotFound');
  assert.equal(code(await queue('GET', '/orders/messages?numofmessages=0')), 'OutOfRangeQueryParameterValue');
  // A receive that arrives while a flow's transaction adds a message waits for it.
  await queue('PUT', '/busy');
  const [key] = Object.keys(store.state.simulator.azureQueues).filter((name) => name.endsWith('/busy'));
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const flow = store.transact(async () => {
    started.resolve();
    await finish.promise;
    const row = { id: 'invented', text: 'from a flow', inserted: 0, visible: 0, expires: clock.now() + 1000 };
    store.state.simulator.azureQueues[key].push(row);
  });
  await started.promise;
  const pending = store.transactionPending.bind(store);
  store.transactionPending = () => {
    finish.resolve(); // the request has arrived
    return pending();
  };
  const waiting = queue('GET', '/busy/messages');
  await flow;
  assert.equal(value(await waiting, 'MessageText'), 'from a flow');
});
