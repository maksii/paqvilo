// @test-kind contract: a peer of the local AMQP listener that never ends its side of the connection (a suspended process, a half-open client) neither blocks the runtime's shutdown nor keeps one of the listener's connections.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { AMQP_HEADER, CODE, described, frame, readFrame, SASL_HEADER, sym, uint } from '../lib/amqp-client.mjs';
import { listenAmqp } from '../lib/amqp-server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const GUARD_MS = 15_000; // hang guard only
const login = (password) => frame(1, 0, described(CODE.saslInit, [sym('PLAIN'), Buffer.from(password)]));
const opened = [SASL_HEADER, login('right'), AMQP_HEADER, frame(0, 0, described(CODE.open, ['client', '127.0.0.1']))];
const guarded = (work, what) => {
  let timer;
  const guard = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`Hangs: ${what}`)), GUARD_MS)));
  return Promise.race([work, guard]).finally(() => clearTimeout(timer));
};

async function listener(t) {
  const server = await listenAmqp({
    mechanisms: ['PLAIN'],
    authenticate: (_mechanism, response) => (response.toString() === 'right' ? {} : null),
    attach: () => ({}),
  });
  const clients = [];
  let closing = null;
  const close = () => (closing ??= server.close());
  // The clients go first, so a listener that waits for one of them fails its test and does not block the file.
  ownedFixture(t).add(() => {
    for (const client of clients) client.destroy();
    return close();
  });
  return { port: server.port, close, clients };
}
/** A client that keeps its side open. received() is everything it got once the listener has ended its own side. */
async function halfOpen({ port, clients }, bytes) {
  const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  clients.push(socket);
  const chunks = [];
  socket.on('error', () => {}).on('data', (chunk) => chunks.push(chunk));
  const ended = new Promise((resolve) => socket.on('end', resolve));
  await new Promise((resolve) => socket.on('connect', resolve));
  for (const part of bytes) socket.write(part);
  return {
    socket,
    chunks,
    received: () => guarded(ended, 'the listener ends its side').then(() => Buffer.concat(chunks)),
  };
}
/** The performatives in what a client received; the protocol headers between them are left out. */
function performatives(bytes) {
  const found = [];
  while (bytes.length) {
    if (bytes.subarray(0, 4).toString() === 'AMQP') bytes = bytes.subarray(8);
    else {
      const item = readFrame(bytes, 1024 * 1024);
      if (item.performative) found.push(item.performative);
      bytes = bytes.subarray(item.size);
    }
  }
  return found;
}

const refused = {
  'bytes that are not AMQP': [['GET / HTTP/1.1\r\n\r\n'], (bytes) => assert.deepEqual(bytes, SASL_HEADER)],
  'a failed login': [
    [SASL_HEADER, login('wrong')],
    (bytes) => {
      const last = performatives(bytes).at(-1);
      assert.deepEqual([last.descriptor, last.value[0]], [CODE.saslOutcome, 1]);
    },
  ],
  'an AMQP close': [
    [...opened, frame(0, 0, described(CODE.close, []))],
    (bytes) => assert.equal(performatives(bytes).at(-1).descriptor, CODE.close),
  ],
  'a malformed frame': [
    [...opened, Buffer.from('ffffffff02010000', 'hex')],
    (bytes) => {
      const last = performatives(bytes).at(-1);
      assert.equal(last.descriptor, CODE.close);
      assert.ok(last.value[0], 'the close names the error');
    },
  ],
};
for (const [name, [bytes, check]] of Object.entries(refused))
  test(`the listener closes after ${name} from a peer that keeps its side open`, async (t) => {
    const server = await listener(t);
    const client = await halfOpen(server, bytes);
    check(await client.received());
    await assert.doesNotReject(guarded(server.close(), 'close()'));
  });

test('open connections hear that the runtime closes and do not hold it', async (t) => {
  const server = await listener(t);
  const client = await halfOpen(server, opened);
  while (!performatives(Buffer.concat(client.chunks)).some(({ descriptor }) => descriptor === CODE.open))
    await new Promise((resolve) => client.socket.once('data', resolve));
  await guarded(server.close(), 'close()');
  assert.equal(performatives(await client.received()).at(-1).descriptor, CODE.close);
});

test('a refused peer loses its connection while the listener runs on', async (t) => {
  const server = await listener(t);
  const { socket, received } = await halfOpen(server, ['GET / HTTP/1.1\r\n\r\n']);
  await received();
  // A half-open client learns that its peer is gone when it writes.
  const gone = new Promise((resolve) => socket.on('close', resolve));
  const writing = setInterval(() => socket.write('x'), 50);
  const lost = guarded(gone, 'the connection of a refused peer').finally(() => clearInterval(writing));
  await assert.doesNotReject(lost);
});

test('a peer that has stopped reading does not hold the listener', async (t) => {
  const server = await listener(t);
  const client = await halfOpen(server, opened);
  while (!performatives(Buffer.concat(client.chunks)).some(({ descriptor }) => descriptor === CODE.open))
    await new Promise((resolve) => client.socket.once('data', resolve));
  client.socket.pause();
  // Each begin is answered: more answers than the system buffers for a peer that does not read them.
  const begin = frame(0, 0, described(CODE.begin, [null, uint(0), uint(1), uint(1)]));
  const many = Buffer.concat(Array.from({ length: 20_000 }, () => begin));
  for (let i = 0; i < 15; i++) if (!client.socket.write(many)) await guarded(once(client.socket, 'drain'), 'the peer');
  await assert.doesNotReject(guarded(server.close(), 'close()'));
});

// @test-kind contract: AMQP 1.0 transport 2.5.1: a peer can begin a new session on the channel of an ended one, which must not hear of the earlier session's deliveries.
test('an outcome that is stored after its session has ended is not sent to the next session on the channel', async (t) => {
  let stored, asked;
  const storing = new Promise((resolve) => (stored = resolve)),
    settling = new Promise((resolve) => (asked = resolve));
  const attach = () => ({
    attached: (link) => link.send(Buffer.from('x'), { tag: Buffer.from('1') }),
    async settle() {
      asked();
      await storing;
    },
  });
  const server = await listenAmqp({ mechanisms: ['PLAIN'], authenticate: () => ({}), attach });
  ownedFixture(t).add(() => server.close());
  const begin = frame(0, 1, described(CODE.begin, [null, uint(0), uint(100), uint(100)]));
  const terminus = (code) => described(code, ['orders']);
  const receiver = described(CODE.attach, ['r', uint(0), true, 0, 0, terminus(CODE.source), terminus(CODE.target)]);
  const accept = described(CODE.disposition, [true, uint(0), uint(0), false, described(CODE.accepted, [])]);
  const client = await halfOpen({ port: server.port, clients: [] }, [
    ...opened,
    begin,
    frame(0, 1, receiver),
    frame(0, 1, accept),
  ]);
  await guarded(settling, 'the outcome reaches the handler');
  for (const part of [frame(0, 1, described(CODE.end, [])), begin]) client.socket.write(part);
  const seen = (code) => performatives(Buffer.concat(client.chunks)).filter((item) => item.descriptor === code);
  while (seen(CODE.begin).length < 2) await new Promise((resolve) => client.socket.once('data', resolve));
  stored();
  client.socket.write(frame(0, 0, described(CODE.close, [])));
  assert.deepEqual(
    performatives(await client.received()).filter((item) => item.descriptor === CODE.disposition),
    [],
  );
});

// @test-kind contract: a receiver link can settle messages for days, so what it keeps to answer its detach must not grow with them.
test('a link keeps nothing of the outcomes that are stored', async (t) => {
  let closed;
  const closing = new Promise((resolve) => (closed = resolve));
  const attach = () => ({
    attached(link) {
      for (const tag of ['1', '2', '3']) link.send(Buffer.from('x'), { tag: Buffer.from(tag) });
    },
    settle: async () => {},
    close: closed,
  });
  const server = await listenAmqp({ mechanisms: ['PLAIN'], authenticate: () => ({}), attach });
  ownedFixture(t).add(() => server.close());
  const terminus = (code) => described(code, ['orders']);
  const accept = (id) => described(CODE.disposition, [true, uint(id), uint(id), false, described(CODE.accepted, [])]);
  await halfOpen({ port: server.port, clients: [] }, [
    ...opened,
    frame(0, 1, described(CODE.begin, [null, uint(0), uint(100), uint(100)])),
    frame(0, 1, described(CODE.attach, ['r', uint(0), true, 0, 0, terminus(CODE.source), terminus(CODE.target)])),
    ...[0, 1, 2].map((id) => frame(0, 1, accept(id))),
    frame(0, 1, described(CODE.detach, [uint(0), true])),
  ]);
  // A promise cannot resolve to a promise, so what it resolves to is wrapped.
  const settling = guarded(closing, 'the end of the link').then((value) => value);
  assert.equal(await settling, undefined);
});
