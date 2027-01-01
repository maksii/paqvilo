// A Functions worker without .NET: the worker's side of the protocol, for tests of the local Functions host.
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { decodeMessage, encodeMessage } from '../../lib/functions-protobuf.mjs';

const option = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.env.FAKE_CHILD) {
  // A process that holds the output pipes, as one that a function started does. The test ends it by its ID.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    cwd: os.tmpdir(),
    detached: true, // on Windows too, it outlives this process
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.unref();
  fs.writeFileSync(process.env.FAKE_CHILD, String(child.pid));
}
// Waits until the text is written, so that it precedes the connection.
const print = (text) => new Promise((resolve) => process.stdout.write(text, resolve));
if (process.env.FAKE_PRINT) await print(process.env.FAKE_PRINT);
if (process.env.FAKE_PRINT_LINES) {
  const lines = Array.from({ length: Number(process.env.FAKE_PRINT_LINES) }, (_, at) => `line ${at}`.padEnd(100, '.'));
  await print(lines.join('\n') + '\n');
}
if (process.env.FAKE_IGNORE_STOP) process.on('SIGTERM', () => {});
if (process.env.FAKE_CRASH) {
  process.stderr.write(
    'Unhandled exception. Contoso.ConfigurationException: invented configuration error\n   at Program\n',
  );
  process.exit(7);
}
if (process.env.FAKE_SILENT) {
  // A worker that never connects.
  fs.writeFileSync(process.env.FAKE_SILENT, String(process.pid));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
const frame = (body) => {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(body.length, 1);
  return Buffer.concat([prefix, body]);
};
const session = http2.connect(option('--functions-uri'));
const stream = session.request({
  ':method': 'POST',
  ':path': '/AzureFunctionsRpcMessages.FunctionRpc/EventStream',
  'content-type': 'application/grpc',
  te: 'trailers',
});
stream.on('error', () => {});
session.on('error', () => {});
process.stdin.resume().once('end', () => process.exit(0));
const send = (message) => stream.write(frame(encodeMessage('StreamingMessage', message)));

/** A unary gRPC call; resolves to its status. */
const settle = (method, request) =>
  new Promise((resolve) => {
    const call = session.request({
      ':method': 'POST',
      ':path': '/Settlement/' + method,
      'content-type': 'application/grpc',
    });
    let status;
    call.on('response', (headers) => (status = headers['grpc-status'] ?? status));
    call.on('trailers', (headers) => (status = headers['grpc-status'] ?? status));
    call.on('close', () => resolve(Number(status)));
    call.resume().end(frame(encodeMessage('SettleRequest', request)));
  });

const ok = { status: 1 };
const log = [];
const held = [];
const out = (value) => ({ type: 'serviceBus', direction: 'Out', connection: 'Bus', ...value });
const bus = (value) => ({ name: 'message', type: 'serviceBusTrigger', direction: 'In', connection: 'Bus', ...value });
const http = (methods, route) => [
  { name: 'req', type: 'httpTrigger', direction: 'In', authLevel: 'Anonymous', methods, route },
  { name: '$return', type: 'http', direction: 'Out' },
];
const reply = (body, extra) => ({
  returnValue: { http: { statusCode: '200', headers: {}, body: { string: body }, ...extra } },
});

// Each function: its bindings, and what it answers to an invocation.
const FUNCTIONS = {
  Orders: [
    [...http(['get', 'post'], 'orders/{id:int}'), out({ name: 'sent', queueOrTopicName: '%Topic%' })],
    ({ http: request }, { triggerMetadata }) => ({
      ...reply(JSON.stringify({ ...request, body: request.body?.bytes?.toString(), id: triggerMetadata.id.string }), {
        statusCode: '202',
        headers: { 'x-invented': 'yes' },
        cookies: [{ name: 'order', value: 'a b', path: { value: '/api' }, httpOnly: { value: true }, sameSite: 1 }],
      }),
      outputData: [{ name: 'sent', data: { collectionString: { string: ['first', 'second'] } } }],
    }),
  ],
  Log: [http([], 'log'), () => reply(JSON.stringify(log))],
  Silent: [http(['get'], 'silent'), () => ({})],
  Fail: [http(['get'], 'fail'), () => ({ result: { status: 0, exception: { message: 'invented failure' } } })],
  Exit: [http(['get'], 'exit'), () => process.exit(9)],
  Headers: [
    http(['get'], 'headers'),
    ({ http: request }) =>
      reply('body', {
        statusCode: request.nullableQuery.status?.value ?? request.query.status ?? '200',
        headers: {
          'x-kept': 'yes',
          'content-length': '999',
          connection: 'x-hop',
          'x-hop': '1',
          'proxy-authenticate': 'x',
        },
      }),
  ],
  Print: [
    http(['post'], 'print'),
    ({ http: request }) => {
      const text = request.body.bytes.toString();
      process.stdout.write(text + '\n');
      if (!request.query.fail) return reply('printed');
      return { result: { status: 0, exception: { message: text } } };
    },
  ],
  Release: [http(['post'], 'release'), () => (held.splice(0).forEach((resume) => resume()), reply('released'))],
  Subscriber: [
    [bus({ topicName: '%Topic%', subscriptionName: 'all' })],
    (data, { triggerMetadata }) => void log.push(`all:${data.string}:${triggerMetadata.DeliveryCount.json}`),
  ],
  Filtered: [
    [bus({ topicName: 'topic', subscriptionName: 'filtered' })],
    (data) => void log.push('filtered:' + data.string),
  ],
  Batch: [
    [bus({ queueName: 'batch', cardinality: 'Many', dataType: 'Binary' })],
    (data) => void log.push('batch:' + data.collectionBytes.bytes.map(String).join('+')),
  ],
  Manual: [
    [bus({ queueName: 'manual', autoCompleteMessages: false })],
    async (data, { triggerMetadata }) => {
      const lockToken = triggerMetadata.LockToken.string;
      const count = Number(triggerMetadata.DeliveryCount.json);
      const status = await settle(count === 1 ? 'Abandon' : 'Complete', { lockToken });
      log.push(`manual:${count}:${status}:${await settle('Complete', { lockToken })}`);
    },
  ],
  Held: [[bus({ queueName: 'held' })], () => new Promise((resolve) => held.push(() => resolve(void log.push('held'))))],
  Poison: [[bus({ queueName: 'poison' })], () => (log.push('poison'), { result: { status: 0 } })],
  Timer: [
    [
      { name: 'timer', type: 'timerTrigger', direction: 'In', schedule: '%Schedule%' },
      out({ name: '$return', queueOrTopicName: 'batch' }),
    ],
    (data) => (log.push('timer:' + JSON.parse(data.json).IsPastDue), { returnValue: { json: '["a",{"b":1}]' } }),
  ],
  Off: [[bus({ queueName: 'off' })], () => {}],
  Blob: [[{ name: 'blob', type: 'blobTrigger', direction: 'In', path: 'x' }], () => {}],
};

async function invocation(requestId, request) {
  const [, run] = FUNCTIONS[request.functionId];
  const answer = (await run(request.inputData[0].data, request)) ?? {};
  send({
    requestId,
    invocationResponse: { invocationId: request.invocationId, result: ok, outputData: [], ...answer },
  });
}
function receive(message) {
  const { requestId } = message;
  if (message.workerInitRequest) {
    const capabilities = { RawHttpBodyBytes: 'True', RpcHttpBodyOnly: 'True' };
    send({ requestId, workerInitResponse: { capabilities, result: ok } });
  } else if (message.functionsMetadataRequest) {
    const functions = Object.entries(FUNCTIONS).map(([name, [bindings]]) => ({
      functionId: name,
      name,
      rawBindings: bindings.map((binding) => JSON.stringify(binding)),
    }));
    send({ requestId, functionMetadataResponse: { functions, result: ok } });
  } else if (message.functionLoadRequest)
    send({ requestId, functionLoadResponse: { functionId: message.functionLoadRequest.functionId, result: ok } });
  // Invocations run side by side, as in a real worker: one that is held must not keep the next message waiting. An
  // invocation that fails ends this process as an unhandled rejection.
  else if (message.invocationRequest) void invocation(requestId, message.invocationRequest);
  else if (message.workerTerminate) {
    if (process.env.FAKE_IGNORE_STOP) return;
    if (process.env.FAKE_LAST) process.stdout.write(process.env.FAKE_LAST);
    if (process.env.FAKE_TERMINATED)
      fs.writeFileSync(process.env.FAKE_TERMINATED, JSON.stringify(message.workerTerminate.gracePeriod));
    process.exit(0);
  }
}
let bytes = Buffer.alloc(0);
stream.on('data', (chunk) => {
  bytes = Buffer.concat([bytes, chunk]);
  while (bytes.length >= 5 && bytes.length >= 5 + bytes.readUInt32BE(1)) {
    const end = 5 + bytes.readUInt32BE(1);
    receive(decodeMessage('StreamingMessage', bytes.subarray(5, end)));
    bytes = bytes.subarray(end);
  }
});
send({ startStream: { workerId: option('--functions-worker-id') } });
