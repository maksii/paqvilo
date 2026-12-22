// The gRPC endpoint a Functions worker connects to: HTTP/2 without TLS on loopback, one long-lived EventStream per worker
// and unary calls (message settlement, and the local Service Bus client of the startup hook).
import http2 from 'node:http2';
import { decodeMessage, encodeMessage } from './functions-protobuf.mjs';

const EVENT_STREAM = '/AzureFunctionsRpcMessages.FunctionRpc/EventStream';
const PREFIX = 5;
// What a connection may send before its worker is known, in one settlement call and in one post of the startup hook.
const MAX_GREETING = 64 * 1024;
const MAX_CALL = 1024 * 1024;
const MAX_POST = 64 * 1024 * 1024;
/** gRPC status codes this endpoint answers with. */
export const GRPC = Object.freeze({ OK: 0, UNKNOWN: 2, FAILED_PRECONDITION: 9, UNIMPLEMENTED: 12 });
export const grpcError = (code, message) => Object.assign(new Error(message), { grpcStatus: code });

function frame(body) {
  const prefix = Buffer.alloc(PREFIX);
  prefix.writeUInt32BE(body.length, 1);
  return Buffer.concat([prefix, body]);
}

/** Splits a gRPC byte stream into messages, however the transport cut it. limit() is the largest message taken now. */
export function grpcMessages(receive, limit = () => Infinity) {
  let chunks = [],
    size = 0,
    needed = PREFIX;
  const lengthOf = (bytes) => {
    const length = bytes.readUInt32BE(1);
    if (length > limit()) throw new Error('The gRPC message is too large.');
    return PREFIX + length;
  };
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size < needed) return;
    let bytes = Buffer.concat(chunks, size);
    while (bytes.length >= PREFIX) {
      const end = lengthOf(bytes);
      if (bytes.length < end) break;
      if (bytes[0] !== 0) throw new Error('Compressed gRPC messages are not supported.');
      receive(bytes.subarray(PREFIX, end));
      bytes = bytes.subarray(end);
    }
    chunks = [bytes];
    size = bytes.length;
    needed = size < PREFIX ? PREFIX : lengthOf(bytes);
  };
}

function eventStream(stream, onWorker, maxMessage) {
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': String(GRPC.OK) }));
  let worker = null;
  const connection = {
    send: (message) => stream.writable && stream.write(frame(encodeMessage('StreamingMessage', message))),
    end: () => stream.end(),
  };
  const receive = grpcMessages(
    (bytes) => {
      const message = decodeMessage('StreamingMessage', bytes);
      if (worker) worker.receive(message);
      else if (message.startStream) worker = onWorker(message.startStream.workerId, connection);
      if (!worker) stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
    },
    () => (worker ? maxMessage : MAX_GREETING),
  );
  stream.on('data', (chunk) => {
    try {
      receive(chunk);
    } catch (error) {
      worker?.failed(error);
      stream.close(http2.constants.NGHTTP2_PROTOCOL_ERROR);
    }
  });
  stream.on('error', () => {}); // 'close' follows and reports the lost connection.
  stream.once('close', () => worker?.closed());
}

async function bodyOf(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new Error('The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function unaryCall(stream, call) {
  let reply;
  try {
    if (!call) throw grpcError(GRPC.UNIMPLEMENTED, 'Not implemented by the local Functions host.');
    let request = Buffer.alloc(0);
    grpcMessages((bytes) => (request = Buffer.from(bytes)))(await bodyOf(stream, MAX_CALL));
    reply = await call(request);
  } catch (error) {
    stream.respond(
      {
        ':status': 200,
        'content-type': 'application/grpc',
        'grpc-status': String(error.grpcStatus ?? GRPC.UNKNOWN),
        'grpc-message': encodeURIComponent(error.message),
      },
      { endStream: true },
    );
    return;
  }
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': String(GRPC.OK) }));
  stream.end(frame(reply));
}

// Plain HTTP/2 posts of the startup hook's ServiceBusClient: an entity name in a header, bytes in, JSON out.
async function plainPost(stream, headers, post) {
  let status = 200,
    text;
  try {
    text = await post(decodeURIComponent(headers['x-entity'] ?? ''), await bodyOf(stream, MAX_POST));
  } catch (error) {
    status = 400;
    text = error.message;
  }
  stream.respond({ ':status': status, 'content-type': status === 200 ? 'application/json' : 'text/plain' });
  stream.end(text);
}

/**
 * Listens on an ephemeral loopback port. `onWorker(workerId, { send, end })` accepts a worker's event stream by returning
 * `{ receive(message), failed(error), closed() }`, or refuses it with null. `calls` maps a method path to a function from
 * the request bytes to the reply bytes; an error's `grpcStatus` selects the status the caller sees. `posts` maps a path to
 * a function from (entity, bytes) to a JSON text, for the startup hook. `maxMessage` bounds one message of the accepted worker.
 */
export async function startFunctionsRpc({ onWorker, calls = {}, posts = {}, maxMessage = Infinity }) {
  const sessions = new Set();
  const server = http2.createServer();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('error', () => {});
    session.once('close', () => sessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    const path = headers[':path'];
    if (path === EVENT_STREAM) return eventStream(stream, onWorker, maxMessage);
    stream.on('error', () => {});
    const call = Object.hasOwn(calls, path) ? calls[path] : null;
    const served = Object.hasOwn(posts, path) ? plainPost(stream, headers, posts[path]) : unaryCall(stream, call);
    return served.catch(() => stream.close());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const session of sessions) session.destroy();
      await closed;
    },
  };
}
