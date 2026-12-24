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
  // A receive that arrives while a transaction runs answers at once, from what is committed.
  await queue('PUT', '/busy');
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const running = store.transact(async () => {
    started.resolve();
    await finish.promise;
  });
  await started.promise;
  assert.match((await queue('GET', '/busy/messages')).text, /<QueueMessagesList \/>/);
  await queue('POST', '/busy/messages', message('beside it'));
  assert.equal(value(await queue('GET', '/busy/messages'), 'MessageText'), 'beside it');
  finish.resolve();
  await running;
});

test('a request that changes nothing in a queue commits nothing', async (t) => {
  const clock = fixedClock();
  const { queue, store } = await startEndpoints(t, { clock });
  const create = () => queue('PUT', '/orders', { headers: { 'x-ms-meta-owner': 'Contoso' } });
  const receive = (query = '') => queue('GET', `/orders/messages${query}`);
  assert.equal((await create()).status, 201);
  const unchanged = async (run) => {
    const revision = store.dataRevision();
    const reply = await run();
    assert.equal(store.dataRevision(), revision);
    return reply;
  };
  const empty = async () => assert.match((await unchanged(receive)).text, /<QueueMessagesList \/>/);
  await empty();
  assert.equal((await unchanged(create)).status, 204);
  assert.equal((await unchanged(() => queue('DELETE', '/orders/messages'))).status, 204);
  for (const [query, expected] of [
    ['?numofmessages=33', [400, 'OutOfRangeQueryParameterValue']],
    ['?visibilitytimeout=0', [400, 'OutOfRangeQueryParameterValue']],
  ]) {
    const refused = await unchanged(() => receive(query));
    assert.deepEqual([refused.status, code(refused)], expected);
  }
  const missing = await unchanged(() => queue('GET', '/none/messages'));
  assert.deepEqual([missing.status, code(missing)], [404, 'QueueNotFound']);

  await queue('POST', '/orders/messages?messagettl=60', message('x'));
  assert.equal(value(await receive('?visibilitytimeout=30'), 'DequeueCount'), '1');
  await empty(); // the message is hidden
  clock.advance(31_000);
  assert.equal(value(await receive('?visibilitytimeout=60'), 'DequeueCount'), '2', 'it is visible again');
  await empty();
  clock.advance(31_000);
  assert.match((await receive()).text, /<QueueMessagesList \/>/);
  assert.deepEqual(Object.values(store.state.simulator.azureQueues), [[]], 'the expired message left the state');
  await empty();
});

test('a request beside a running transaction is judged by what is committed and commits only its own change', async (t) => {
  const { queue, store } = await startEndpoints(t, { clock: fixedClock() });
  await queue('PUT', '/orders');
  /** Sends a request while a transaction that did change() waits; the transaction ends after the answer. */
  async function during(change, send, { fails = false } = {}) {
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const running = store.transact(
      async () => {
        change((store.state.simulator ??= {}));
        started.resolve();
        await finish.promise;
        if (fails) throw new Error('invented failure');
      },
      { tracked: true },
    );
    running.catch(() => {});
    await started.promise;
    const { revision } = store;
    const reply = await send();
    const commits = store.revision - revision;
    finish.resolve();
    if (fails) await assert.rejects(running, /invented failure/);
    else await running;
    return { reply, commits };
  }
  const row = (simulator) => (simulator.marker = 'from the transaction');
  const received = await during(row, () => queue('GET', '/orders/messages'));
  assert.match(received.reply.text, /<QueueMessagesList \/>/);
  const cleared = await during(row, () => queue('DELETE', '/orders/messages'));
  const created = await during(row, () => queue('PUT', '/orders'));
  assert.deepEqual([cleared.reply.status, created.reply.status], [204, 204]);
  assert.deepEqual([received.commits, cleared.commits, created.commits], [0, 0, 0]);

  // A queue that is only in the open transaction does not exist for a request, and its own one stays after a rollback.
  const [key] = Object.keys(store.state.simulator.azureQueues);
  const named = (name) => key.replace('orders', name);
  const undone = await during(
    (simulator) => (simulator.azureQueues[named('undone')] = []),
    () => queue('GET', '/undone/messages'),
    { fails: true },
  );
  assert.deepEqual([undone.reply.status, code(undone.reply), undone.commits], [404, 'QueueNotFound', 0]);
  const made = await during(row, () => queue('PUT', '/made'), { fails: true });
  assert.deepEqual([made.reply.status, made.commits], [201, 1]);
  assert.deepEqual(Object.keys(store.state.simulator.azureQueues), [key, named('made')]);
});

test('two receivers of one message never both get it', async (t) => {
  const { queue } = await startEndpoints(t);
  await queue('PUT', '/orders');
  await queue('POST', '/orders/messages', message('x'));
  const replies = await Promise.all(Array.from({ length: 6 }, () => queue('GET', '/orders/messages')));
  assert.equal(replies.filter((reply) => value(reply, 'MessageText') === 'x').length, 1);
});
