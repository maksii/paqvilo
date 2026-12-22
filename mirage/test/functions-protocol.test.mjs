// @test-kind compatibility: proto3 and gRPC framing of the Azure Functions worker protocol (azure-functions-language-worker-protobuf), AMQP 1.0 message sections, and ASP.NET Core route templates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMessage, encodeMessage } from '../lib/functions-protobuf.mjs';
import { grpcMessages, startFunctionsRpc } from '../lib/functions-rpc.mjs';
import {
  amqp,
  dataBody,
  decodeAmqpMap,
  decodeAmqpMessage,
  encodeAmqpMessage,
  messageBody,
} from '../lib/functions-amqp.mjs';
import { findRoute, routeTemplate } from '../lib/functions-routes.mjs';
import { outputMessages } from '../lib/functions-host.mjs';
import { crashSummary } from '../lib/functions-worker.mjs';

test('protobuf messages use the published field numbers and skip unknown fields', () => {
  const init = encodeMessage('StreamingMessage', { requestId: 'r', workerInitRequest: { hostVersion: '4' } });
  assert.equal(init.toString('hex'), '0a01728a01030a0134');
  const unknown = Buffer.from('f80701' + 'fa0702aabb', 'hex'); // Field 127: a varint, then bytes.
  assert.equal(decodeMessage('StreamingMessage', Buffer.concat([unknown, init])).workerInitRequest.hostVersion, '4');
  const data = { bytes: Buffer.alloc(0) };
  assert.equal(
    decodeMessage('TypedData', encodeMessage('TypedData', data)).bytes.length,
    0,
    'an empty value keeps its kind',
  );
  const response = {
    statusCode: '201',
    headers: { a: '1', b: 'é' },
    cookies: [{ name: 'c', value: 'd', maxAge: { value: 1.5 }, secure: { value: true } }],
  };
  const read = decodeMessage('RpcHttp', encodeMessage('RpcHttp', response));
  assert.deepEqual({ ...read.headers }, response.headers);
  assert.deepEqual([read.cookies[0].maxAge.value, read.cookies[0].secure.value], [1.5, true]);
  for (const value of [-5, 7])
    assert.equal(Number(decodeMessage('TypedData', encodeMessage('TypedData', { int: value })).int), value);
});

test('gRPC messages are read however the transport cuts them', () => {
  const frames = Buffer.from('0000000003616263' + '0000000000' + '000000000164', 'hex');
  for (const size of [1, 4, 6, frames.length]) {
    const received = [];
    const receive = grpcMessages((bytes) => received.push(bytes.toString()));
    for (let at = 0; at < frames.length; at += size) receive(frames.subarray(at, at + size));
    assert.deepEqual(received, ['abc', '', 'd'], String(size));
  }
  assert.throws(() => grpcMessages(() => {})(Buffer.from('010000000161', 'hex')), /Compressed/);
});

test('an AMQP message keeps the types of its values', () => {
  const message = {
    ttl: 60_000,
    deliveryCount: 2,
    properties: {
      messageId: amqp('string', 'm'),
      contentType: amqp('symbol', 'text/plain'),
      sessionId: amqp('string', 's'),
    },
    applicationProperties: {
      int: amqp('int', -3),
      long: amqp('long', 2 ** 40),
      double: amqp('double', 1.5),
      flag: amqp('boolean', true),
      when: amqp('timestamp', 1_700_000_000_000),
      long_text: amqp('string', 'x'.repeat(300)),
      // A uuid has no type of its own here and keeps its bytes.
      id: amqp('raw', Buffer.from('98' + '11'.repeat(16), 'hex')),
    },
    annotations: { 'x-opt-sequence-number': amqp('long', 4) },
    body: Buffer.concat([dataBody(Buffer.from('a')), dataBody(Buffer.from('b'))]),
  };
  const read = decodeAmqpMessage(encodeAmqpMessage(message));
  assert.deepEqual({ ...read.applicationProperties }, message.applicationProperties);
  assert.deepEqual({ ...read.annotations }, message.annotations);
  assert.deepEqual(read.properties, message.properties);
  assert.equal(read.ttl, 60_000);
  assert.equal(messageBody(read).toString(), 'ab');
  assert.deepEqual(
    { ...decodeAmqpMap(Buffer.from('c10603a10161' + '5407', 'hex').fill(2, 2, 3)) },
    { a: amqp('int', 7) },
  );
  assert.throws(() => decodeAmqpMessage(encodeAmqpMessage(message).subarray(0, 40)), /Truncated/);
});

test('route templates match as ASP.NET Core routing does', () => {
  const cases = [
    ['orders/{id:int}', '/orders/7', { id: '7' }],
    ['orders/{id:int}', '/orders/x', null],
    ['orders/{id:int?}', '/orders', {}],
    ['orders/{id=5}', '/orders', { id: '5' }],
    ['files/{*rest}', '/files/a/b%20c', { rest: 'a/b c' }],
    ['files/{*rest}', '/files/a%2Fb', { rest: 'a%2Fb' }],
    ['files/{name}.{ext}', '/files/a.txt', { name: 'a', ext: 'txt' }],
    [String.raw`codes/{code:regex(^\\d{{2}}$)}`.replaceAll('\\\\', '\\'), '/codes/12', { code: '12' }],
    ['a/{x:length(2,3)}/{y:range(1,9)}', '/A/abc/9', { x: 'abc', y: '9' }],
    ['a/{x:guid}', '/a/not-a-guid', null],
    ['a/b', '/a/b/c', null],
  ];
  for (const [template, at, expected] of cases)
    assert.deepEqual(routeTemplate(template).match(at), expected, template + ' ' + at);
  assert.throws(() => routeTemplate('a/{x:invented}'), /Unknown route constraint "invented"/);
  const routes = ['{*all}', 'orders/{id}', 'orders/{id:int}', 'orders/new'].map((item) => ({
    template: routeTemplate(item),
    methods: item === 'orders/new' ? ['GET'] : [],
  }));
  const chosen = (method, at) => findRoute(routes, method, at).route.template.template;
  assert.equal(chosen('GET', '/orders/new'), 'orders/new');
  assert.equal(chosen('POST', '/orders/new'), 'orders/{id}');
  assert.equal(chosen('GET', '/orders/3'), 'orders/{id:int}');
  assert.equal(chosen('GET', '/other/path'), '{*all}');
});

test('an output value becomes one message, an array one per element', () => {
  const bodies = (data) =>
    outputMessages(data).map((item) => [messageBody(item).toString(), item.properties.contentType.value]);
  assert.deepEqual(bodies({ string: 'a' }), [['a', 'text/plain']]);
  assert.deepEqual(bodies({ json: '{"a":1}' }), [['{"a":1}', 'application/json']]);
  assert.deepEqual(bodies({ json: '["a",null,{"b":2}]' }), [
    ['a', 'text/plain'],
    ['{"b":2}', 'application/json'],
  ]);
  assert.deepEqual(bodies({ bytes: Buffer.from('b') }), [['b', 'application/octet-stream']]);
  assert.deepEqual(
    [outputMessages(undefined), outputMessages({ string: '' }), outputMessages({ json: 'null' })],
    [[], [], []],
  );
});

// @test-kind contract: a crashed worker is explained by its unhandled exception, without stack frames.
test('a crash summary names the exception', () => {
  const output = 'info: starting\nUnhandled exception. System.Exception: bad\n ---> Inner: cause\n   at A.B()\n';
  assert.equal(crashSummary(output), 'Unhandled exception. System.Exception: bad\n ---> Inner: cause');
  assert.equal(crashSummary('1\n2\n3\n4\n5\n6\n'), '2\n3\n4\n5\n6');
});

// @test-kind security: a second or unknown worker cannot take over the event stream, and unknown calls are refused.
test('the endpoint refuses unknown workers and calls', async (t) => {
  const { default: http2 } = await import('node:http2');
  const offered = [];
  const rpc = await startFunctionsRpc({ onWorker: (id) => (offered.push(id), null) });
  t.after(() => rpc.close());
  const session = http2.connect(`http://127.0.0.1:${rpc.port}`);
  session.on('error', () => {});
  t.after(() => session.destroy());
  const call = (at, body) =>
    new Promise((resolve) => {
      const stream = session.request({ ':method': 'POST', ':path': at });
      let status;
      stream.on('response', (headers) => (status = headers['grpc-status']));
      stream.on('error', () => {}).on('close', () => resolve([status, stream.rstCode]));
      stream.resume();
      stream[body.length ? 'write' : 'end'](body);
    });
  const start = encodeMessage('StreamingMessage', { startStream: { workerId: 'other' } });
  const prefix = Buffer.from([0, 0, 0, 0, start.length]);
  const [, code] = await call('/AzureFunctionsRpcMessages.FunctionRpc/EventStream', Buffer.concat([prefix, start]));
  assert.deepEqual([offered, code], [['other'], http2.constants.NGHTTP2_REFUSED_STREAM]);
  assert.equal((await call('/Unknown/Call', Buffer.alloc(0)))[0], '12');
});
