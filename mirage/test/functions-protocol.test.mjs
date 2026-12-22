// @test-kind compatibility: proto3 and gRPC framing of the Azure Functions worker protocol (azure-functions-language-worker-protobuf), AMQP 1.0 message sections, and ASP.NET Core route templates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMessage, encodeMessage, typedData } from '../lib/functions-protobuf.mjs';
import { grpcMessages, startFunctionsRpc } from '../lib/functions-rpc.mjs';
import {
  amqp,
  dataBody,
  decodeAmqpMap,
  decodeAmqpMessage,
  encodeAmqpMessage,
  jsonValue,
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

test('protocol integers keep their value or are refused', () => {
  const sent = (type, name, value) => decodeMessage(type, encodeMessage(type, { [name]: value }))[name];
  const long = 2n ** 63n;
  const cases = [
    // sint64: small negative numbers are small on the wire, and a value beyond 2^53 stays exact as a BigInt.
    ['TypedData', 'int', 0, '3000'],
    ['TypedData', 'int', -1, '3001'],
    ['TypedData', 'int', 1, '3002'],
    ['TypedData', 'int', Number.MAX_SAFE_INTEGER],
    ['TypedData', 'int', Number.MIN_SAFE_INTEGER],
    ['TypedData', 'int', 2n ** 53n + 1n],
    ['TypedData', 'int', long - 1n, '30feffffffffffffffff01'],
    ['TypedData', 'int', -long, '30ffffffffffffffffff01'],
    ['Duration', 'seconds', -1, '08ffffffffffffffffff01'],
    ['Duration', 'seconds', long - 1n],
    ['Duration', 'nanos', 500_000_000, '1080cab5ee01'],
    ['Duration', 'nanos', -(2 ** 31)],
    // A fraction has a field of its own.
    ['TypedData', 'double', 2.5, '390000000000000440'],
    ['TypedData', 'double', -1e300],
  ];
  for (const [type, name, value, hex] of cases) {
    assert.strictEqual(sent(type, name, value), value, `${type}.${name} ${value}`);
    if (hex) assert.equal(encodeMessage(type, { [name]: value }).toString('hex'), hex, `${type}.${name} ${value}`);
  }
  const list = [1n - long, -1, 0, 7];
  assert.deepEqual(decodeMessage('CollectionSInt64', encodeMessage('CollectionSInt64', { sint64: list })).sint64, list);
  for (const [type, name, value] of [
    ['TypedData', 'int', 2.5],
    ['TypedData', 'int', NaN],
    ['TypedData', 'int', Infinity],
    ['TypedData', 'int', '7'],
    ['TypedData', 'int', long],
    ['TypedData', 'int', -long - 1n],
    ['Duration', 'nanos', 2 ** 31],
  ])
    assert.throws(() => sent(type, name, value), {
      name: 'RangeError',
      message: `${type}.${name} needs a whole number of ${name === 'nanos' ? 32 : 64} bits.`,
    });
});

test('trigger data and metadata map to the kinds that the Functions host uses', () => {
  const cases = [
    [null, {}],
    ['', { string: '' }],
    ['é', { string: 'é' }],
    [Buffer.from([0, 255]), { bytes: Buffer.from([0, 255]) }],
    [2.5, { double: 2.5 }],
    [-0.1, { double: -0.1 }],
    [0, { json: '0' }],
    [-7, { json: '-7' }],
    [Number.MAX_SAFE_INTEGER, { json: '9007199254740991' }],
    [2n ** 63n - 1n, { json: '9223372036854775807' }],
    [-(2n ** 63n), { json: '-9223372036854775808' }],
    [true, { json: 'true' }],
    [false, { json: 'false' }],
    [[1, 2n ** 60n, null], { json: '[1,1152921504606846976,null]' }],
    [{ a: { b: 2.5 } }, { json: '{"a":{"b":2.5}}' }],
  ];
  for (const [value, expected] of cases) {
    const data = typedData(value);
    assert.deepEqual(data, expected);
    const [name] = Object.keys(expected);
    const read = decodeMessage('TypedData', encodeMessage('TypedData', data));
    assert.deepEqual(name ? read[name] : read, name ? expected[name] : {});
  }
});

test('application properties of every AMQP type reach a function as JSON', () => {
  const raw = (hex) => amqp('raw', Buffer.from(hex, 'hex'));
  const described = (name, value) =>
    amqp('described', { descriptor: amqp('symbol', 'com.microsoft:' + name), value: amqp('long', value) });
  const epoch = 621_355_968_000_000_000n;
  const cases = [
    [amqp('null', null), 'null'],
    [amqp('boolean', false), 'false'],
    [amqp('int', -(2 ** 31)), '-2147483648'],
    [amqp('long', 2 ** 40), '1099511627776'],
    [amqp('long', -(2n ** 63n)), '-9223372036854775808'],
    [amqp('ulong', 2n ** 64n - 1n), '18446744073709551615'],
    [amqp('float', Math.fround(1.1)), '1.1'],
    [amqp('double', 0.1), '0.1'],
    [amqp('double', -2), '-2.0'],
    [amqp('double', 1e300), '1e+300'],
    [amqp('double', NaN), '"NaN"'],
    [amqp('double', -Infinity), '"-Infinity"'],
    [amqp('timestamp', 1_700_000_000_123), '"2023-11-14T22:13:20.123Z"'],
    [amqp('timestamp', -1), '"1969-12-31T23:59:59.999Z"'],
    [amqp('binary', Buffer.from([0, 255])), '"AP8="'],
    [amqp('string', 'é"'), String.raw`"é\""`],
    [amqp('list', [amqp('int', 1), amqp('long', 2n ** 60n)]), '[1,1152921504606846976]'],
    [amqp('map', [[amqp('string', 'a'), amqp('double', 1.5)]]), '{"a":1.5}'],
    // decimal128 as the .NET client writes 12.34, -0.05 and 7; then uuid and char.
    [raw('94303c00000000000000000000000004d2'), '12.34'],
    [raw('94b03c0000000000000000000000000005'), '-0.05'],
    [raw('9430400000000000000000000000000007'), '7'],
    // The other widths, an exponent above zero and what JSON has no number for.
    [raw('74318004d2'), '12.34'],
    [raw('8431800000000004d2'), '12.34'],
    [raw('9430420000000000000000000000000005'), '5e1'],
    [raw('947c000000000000000000000000000000'), '"NaN"'],
    [raw('94f8000000000000000000000000000000'), '"-Infinity"'],
    [raw('98' + '00112233445566778899aabbccddeeff'), '"00112233-4455-6677-8899-aabbccddeeff"'],
    [raw('7300000041'), '"A"'],
    // .NET ticks of a DateTimeOffset and a TimeSpan.
    [described('datetime-offset', epoch + 17_000_000_000_000_000n), '"2023-11-14T22:13:20.000Z"'],
    [described('timespan', 936_610_010_000), '"1.02:01:01.0010000"'],
    [described('timespan', -5_000_000), '"-00:00:00.5000000"'],
    [described('uri', 7), '7'],
  ];
  for (const [value, expected] of cases)
    assert.equal(JSON.stringify(jsonValue(value)), expected, `${value.type} ${expected}`);
  // The properties arrive in this form from a real encoder and decoder too.
  const applicationProperties = Object.fromEntries(cases.map(([value], index) => ['p' + index, value]));
  const read = decodeAmqpMessage(
    encodeAmqpMessage({ properties: {}, annotations: {}, applicationProperties, body: dataBody(Buffer.alloc(0)) }),
  );
  for (const [index, [, expected]] of cases.entries())
    assert.equal(JSON.stringify(jsonValue(read.applicationProperties['p' + index])), expected, 'p' + index);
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
  assert.deepEqual(bodies({ stream: Buffer.from('s') }), [['s', 'application/octet-stream']]);
  assert.deepEqual(bodies({ json: '[9223372036854775807,2.50,{"id":-9223372036854775808}]' }), [
    ['9223372036854775807', 'application/json'],
    ['2.50', 'application/json'],
    ['{"id":-9223372036854775808}', 'application/json'],
  ]);
  assert.deepEqual(bodies({ int: 0 }), [['0', 'application/json']]);
  assert.deepEqual(bodies({ collectionDouble: { double: [1.5, -2] } }), [
    ['1.5', 'application/json'],
    ['-2', 'application/json'],
  ]);
  assert.deepEqual(bodies({ collectionSint64: { sint64: [2n ** 60n] } }), [
    ['1152921504606846976', 'application/json'],
  ]);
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

// @test-kind security: what a local program can send to the worker's endpoint without being its worker is bounded.
test('messages over the size limit are refused before they are read', async (t) => {
  const large = Buffer.from('00ffffffff', 'hex');
  assert.throws(
    () =>
      grpcMessages(
        () => {},
        () => 1024,
      )(large),
    /too large/,
  );
  const { default: http2 } = await import('node:http2');
  const rpc = await startFunctionsRpc({ onWorker: () => assert.fail('no worker is offered') });
  t.after(() => rpc.close());
  const session = http2.connect(`http://127.0.0.1:${rpc.port}`);
  session.on('error', () => {});
  t.after(() => session.destroy());
  const stream = session.request({ ':method': 'POST', ':path': '/AzureFunctionsRpcMessages.FunctionRpc/EventStream' });
  stream.on('error', () => {}).resume();
  stream.write(large);
  await new Promise((resolve) => stream.once('close', resolve));
  assert.equal(stream.rstCode, http2.constants.NGHTTP2_PROTOCOL_ERROR);
});
