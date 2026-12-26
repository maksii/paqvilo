// The listening side of AMQP 1.0 on loopback TCP: SASL, one connection state machine, sessions, link credit, multi-frame
// transfers and dispositions. What an address means is the caller's `attach` (service-bus-endpoint.mjs). Uses the codec of
// amqp-client.mjs, which names the specification parts.
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import {
  AMQP_HEADER,
  array,
  CODE,
  described,
  encoded,
  frame,
  rawItems,
  readFrame,
  SASL_HEADER,
  sym,
  ubyte,
  uint,
  ulong,
  ushort,
} from './amqp-client.mjs';
import { errorValue, ServiceBusError } from './service-bus-errors.mjs';

const MAX_FRAME = 65_536;
const SESSION_WINDOW = 5000; // transfer frames a peer may send before the next flow
const LINK_CREDIT = 1000; // messages a sending peer may have in progress on one link
const MAX_CONNECTIONS = 512;
const MIN_HEARTBEAT_MS = 500;
const LINGER_MS = 2000; // how long a peer may keep its own side open once this side has ended

// Delivery counts and transfer ids are serial numbers that wrap at 32 bits, so their difference is a signed 32-bit number.
const signed32 = (value) => Int32Array.of(value)[0];

export const ACCEPTED = described(CODE.accepted, []);
const rejected = (error) => described(CODE.rejected, [errorValue(error)]);

/** A link on which the peer sends: every complete delivery goes to handlers.receive(payload, format), in order. */
class IncomingLink {
  partial = null;
  work = Promise.resolve();
  constructor(session, fields, handlers) {
    Object.assign(this, { session, handle: fields.handle, handlers, received: 0, granted: 0, open: 0 });
  }
  grant() {
    if (this.granted - this.received > LINK_CREDIT / 2) return;
    this.granted = this.received + LINK_CREDIT - this.open;
    this.session.flow({ handle: this.handle, deliveryCount: this.received, credit: this.granted - this.received });
  }
  transfer([, deliveryId, , format, settled, more, , , , aborted], payload) {
    this.partial ??= { deliveryId, format, settled: false, size: 0, chunks: [] };
    const delivery = this.partial;
    delivery.settled ||= settled === true;
    delivery.size += payload.length;
    if (delivery.size > this.handlers.maxMessageSize) return this.refuse(delivery);
    delivery.chunks.push(payload);
    if (more && !aborted) return;
    this.partial = null;
    this.received = (this.received + 1) >>> 0;
    if (aborted) return this.grant();
    this.open += 1;
    this.work = this.work.then(() => this.process(delivery));
  }
  // Some clients wait for the outcome of the message and do not read it from the end of the link.
  refuse({ deliveryId, settled }) {
    const error = new ServiceBusError('MessageTooLarge', 'The message is larger than the link accepts.');
    if (!settled) this.session.disposition({ receiver: true, id: deliveryId, state: rejected(error) });
    this.fail(error);
  }
  async process({ deliveryId, format, settled, chunks }) {
    let state;
    try {
      state = (await this.handlers.receive(Buffer.concat(chunks), format)) ?? ACCEPTED;
    } catch (error) {
      state = rejected(error);
    }
    this.open -= 1;
    if (!settled) this.session.disposition({ receiver: true, id: deliveryId, state });
    this.grant();
  }
  detached() {
    this.handlers.close?.();
  }
  fail(error) {
    this.session.drop(this, error);
  }
}

/** A link on which this side sends; `credit` is what the peer granted and has not been used. */
class OutgoingLink {
  constructor(session, fields, handlers) {
    Object.assign(this, { session, handle: fields.handle, handlers, sent: 0, credit: 0 });
    this.settled = handlers.settled === true;
    this.settling = null; // the outcomes that the caller still stores
    this.ended = false; // the peer can use the handle again for another link
  }
  /** Sends one message. context comes back to handlers.settle(context, state, rawState) with the peer's outcome. */
  send(payload, { tag, context = null }) {
    if (this.ended) return;
    this.credit -= 1;
    this.sent = (this.sent + 1) >>> 0;
    this.session.transfer(this, payload, tag, context);
  }
  async onFlow([, , , , , deliveryCount, linkCredit, , drain, echo]) {
    if (linkCredit == null) return;
    this.credit = Math.max(0, signed32((deliveryCount ?? 0) + linkCredit - this.sent));
    await this.handlers.credit?.(drain === true);
    if (this.ended) return;
    if (drain) {
      // Credit that found no message is consumed, which tells the peer that nothing more is coming (transport 2.6.7).
      this.sent = (this.sent + this.credit) >>> 0;
      this.credit = 0;
    }
    if (drain || echo)
      this.session.flow({ handle: this.handle, deliveryCount: this.sent, credit: this.credit, drain: drain === true });
  }
  detached() {
    this.ended = true;
    for (const [id, delivery] of this.session.unsettled) if (delivery.link === this) this.session.unsettled.delete(id);
    this.handlers.close?.(this.settling);
  }
  /** Ends the link from this side, for example when the lock of its session is lost. */
  fail(error) {
    this.session.drop(this, error);
  }
}

/** The peer's handle while the caller still decides about its attach. A detach, or the end of the session, ends the wait. */
class PendingLink {
  /** refused(): answers the attach without a link, which a peer needs before it can read a detach. */
  constructor(refused) {
    this.refused = refused;
    this.waiting = new AbortController();
    this.flow = null;
  }

  onFlow(fields) {
    this.flow = fields;
  }
  detached() {
    this.waiting.abort();
  }
}

class Session {
  constructor(connection, channel, begin) {
    Object.assign(this, { connection, channel, links: new Map(), unsettled: new Map(), waiting: [] });
    this.nextIncoming = begin[1] ?? 0;
    this.nextOutgoing = 0; // counts transfer frames; nextDelivery counts messages
    this.nextDelivery = 0;
    this.remoteWindow = begin[2] ?? 0;
    this.sinceFlow = 0;
    this.ended = false;
  }
  // A peer uses the channel of an ended session again, so an outcome that is stored later must not go to its next session.
  send(performative, payload) {
    if (!this.ended) this.connection.send(frame(0, this.channel, performative, payload));
  }
  flow({ handle, deliveryCount, credit, drain = false } = {}) {
    this.sinceFlow = 0;
    const link = handle === undefined ? [] : [uint(handle), uint(deliveryCount), uint(credit), null, drain];
    this.send(
      described(CODE.flow, [
        uint(this.nextIncoming),
        uint(SESSION_WINDOW),
        uint(this.nextOutgoing),
        uint(SESSION_WINDOW),
        ...link,
      ]),
    );
  }
  disposition({ receiver, id, state }) {
    this.send(described(CODE.disposition, [receiver, uint(id), uint(id), true, state]));
  }
  attach(body) {
    const fields = attachFields(body);
    if (this.links.has(fields.handle)) throw new ServiceBusError('HandleInUse', 'The link handle is in use.');
    const answer = (accepted) => {
      const { name, handle, sending, sendSettle, receiveSettle, source, target } = fields;
      this.send(
        described(CODE.attach, [
          name,
          uint(handle),
          sending,
          sendSettle,
          receiveSettle,
          accepted ? (accepted.source ?? source) : null,
          accepted ? target : null,
          null,
          null,
          sending ? null : uint(0),
          accepted?.maxMessageSize ? ulong(accepted.maxMessageSize) : null,
          ...(accepted?.properties ? [null, null, accepted.properties] : []),
        ]),
      );
    };
    const refuse = (error) => {
      answer(null);
      this.send(described(CODE.detach, [uint(fields.handle), true, errorValue(error)]));
      this.links.set(fields.handle, null); // the peer's detach still refers to it
    };
    const accept = (handlers, flow = null) => {
      // `sending` is the peer's role: it sends, so this side receives.
      const link = new (fields.sending ? IncomingLink : OutgoingLink)(this, fields, handlers);
      this.links.set(fields.handle, link);
      answer(handlers);
      handlers.attached?.(link);
      link.grant?.();
      return flow && link.onFlow(flow);
    };
    const pending = new PendingLink(() => answer(null));
    let handlers;
    try {
      const { signal } = pending.waiting;
      handlers = this.connection.server.attach({ connection: this.connection, ...fields.link, signal });
    } catch (error) {
      return refuse(error);
    }
    if (typeof handlers.then !== 'function') return accept(handlers);
    this.links.set(fields.handle, pending);
    // Once the peer has gone, its detach is answered and what it was given goes back.
    const waits = () => this.links.get(fields.handle) === pending;
    return handlers.then(
      (value) => (waits() ? accept(value, pending.flow) : value?.close?.()),
      (error) => waits() && refuse(error),
    );
  }
  /** Ends one link with an error; the peer's detach and frames it already sent still refer to the handle. */
  drop(link, error) {
    if (this.links.get(link.handle) !== link) return;
    this.send(described(CODE.detach, [uint(link.handle), true, errorValue(error)]));
    this.links.set(link.handle, null);
    link.detached();
  }
  detach([handle, closed]) {
    const link = this.links.get(handle);
    this.links.delete(handle);
    if (!link) return;
    link.refused?.();
    link.detached();
    const reply = () => this.send(described(CODE.detach, [uint(handle), closed === true]));
    // A client that closes a receiver still waits for the outcomes it sent before.
    if (link.settling) link.settling.then(reply, reply);
    else reply();
  }
  onFlow(fields) {
    // Transfer ids are serial numbers of 32 bits, so only their difference is signed; a window may be 2^32 - 1.
    this.remoteWindow = signed32((fields[0] ?? 0) - this.nextOutgoing) + (fields[1] ?? 0);
    this.release();
    if (fields[4] != null) return this.links.get(fields[4])?.onFlow?.(fields);
    if (fields[9]) this.flow();
    return undefined;
  }
  onTransfer(fields, payload) {
    this.nextIncoming = (this.nextIncoming + 1) >>> 0;
    this.sinceFlow += 1;
    if (this.sinceFlow > SESSION_WINDOW / 2) this.flow();
    const link = this.links.get(fields[0]);
    if (link instanceof IncomingLink) link.transfer(fields, payload);
  }
  // Frames beyond the peer's session window wait for its next flow (transport 2.5.6).
  release() {
    while (!this.ended && this.waiting.length && this.remoteWindow > 0) {
      this.remoteWindow -= 1;
      this.connection.send(this.waiting.shift());
    }
  }
  transfer(link, payload, tag, context) {
    const id = this.nextDelivery,
      room = this.connection.maxFrame - 512; // the performative, whose tag has at most 32 bytes
    this.nextDelivery = (id + 1) >>> 0;
    if (!link.settled) this.unsettled.set(id, { link, context });
    for (let at = 0; at === 0 || at < payload.length; at += room) {
      const more = at + room < payload.length;
      const head = [uint(link.handle), ...(at ? [null, null, null] : [uint(id), tag, uint(0)]), link.settled, more];
      this.waiting.push(frame(0, this.channel, described(CODE.transfer, head), payload.subarray(at, at + room)));
      this.nextOutgoing = (this.nextOutgoing + 1) >>> 0;
    }
    this.release();
  }
  onDisposition(body) {
    const [receiver, first, last = first, settled, state] = body.value;
    if (!receiver || (!state && !settled)) return undefined;
    const rawState = state ? rawItems(body.raw)[4] : null;
    // They are taken now: the peer may detach the link while the first outcomes are stored.
    const deliveries = [...this.unsettled].filter(([id]) => id >= first && id <= (last ?? first));
    for (const [id] of deliveries) this.unsettled.delete(id);
    const done = this.settle(deliveries, { settled, state, rawState });
    for (const link of new Set(deliveries.map(([, delivery]) => delivery.link)))
      link.settling = Promise.all([link.settling, done]).then(() => undefined); // not a list that holds the earlier ones
    return done;
  }
  async settle(deliveries, { settled, state, rawState }) {
    for (const [id, { link, context }] of deliveries) {
      let outcome = state;
      try {
        if (state) outcome = (await link.handlers.settle?.(context, state, rawState)) ?? state;
      } catch (error) {
        outcome = rejected(error);
      }
      if (!settled) this.disposition({ receiver: false, id, state: outcome });
    }
  }
  close() {
    this.ended = true;
    for (const link of this.links.values()) link?.detached();
    this.links.clear();
  }
}

// attach: name, handle, role, snd-settle-mode, rcv-settle-mode, source, target, ... (transport 2.7.3). The reply repeats the
// peer's own source and target bytes, so filters and capabilities keep their types.
function attachFields({ value, raw }) {
  const items = rawItems(raw),
    optional = (item) => (item ? encoded(item) : null);
  const [name, handle, role, sendSettle, receiveSettle, source, target] = value,
    properties = value[13];
  const address = (terminus) => (terminus?.value?.[0] == null ? null : String(terminus.value[0]));
  const filters = source?.value?.[7]; // a filter's value can be null, so its name decides
  const isMap = (item) => item !== null && typeof item === 'object';
  return {
    name,
    handle,
    sending: role === false,
    sendSettle: sendSettle == null ? null : ubyte(sendSettle),
    receiveSettle: receiveSettle == null ? null : ubyte(receiveSettle),
    source: optional(items[5]),
    target: optional(items[6]),
    link: {
      name: String(name),
      sending: role === false,
      settled: sendSettle === 1,
      source: address(source),
      target: address(target),
      filters: isMap(filters) ? filters : {},
      rawSource: items[5],
      properties: isMap(properties) ? properties : {},
      coordinator: target?.descriptor === CODE.coordinator,
    },
  };
}

class Connection {
  constructor(server, socket) {
    Object.assign(this, { server, socket, sessions: new Map(), input: Buffer.alloc(0), phase: 'header' });
    this.maxFrame = MAX_FRAME;
    this.identity = null;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.read(chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(this.linger);
      this.ended();
    });
  }
  send(bytes) {
    if (!this.closed) this.socket.write(bytes);
  }
  ended() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.server.connections.delete(this);
  }
  /** Ends this side after the bytes written so far. The peer still receives them, but cannot keep the socket open for long. */
  finish(bytes) {
    this.socket.end(bytes);
    this.linger = setTimeout(() => this.socket.destroy(), LINGER_MS);
    this.linger.unref();
    this.ended();
  }
  /** Ends the connection with an AMQP close; a peer that is not past SASL only sees the socket close. */
  fail(error) {
    if (this.closed) return;
    if (this.phase === 'open') this.send(frame(0, 0, described(CODE.close, [errorValue(error)])));
    this.finish();
  }
  read(chunk) {
    if (this.closed) return;
    this.input = this.input.length ? Buffer.concat([this.input, chunk]) : chunk;
    try {
      while (!this.closed && this.step());
    } catch (error) {
      this.fail(error instanceof ServiceBusError ? error : new ServiceBusError('Framing', 'Malformed AMQP data.'));
    }
  }
  step() {
    if (this.phase === 'header') return this.header();
    const next = readFrame(this.input, MAX_FRAME);
    if (!next) return false;
    this.input = this.input.subarray(next.size);
    if (!next.performative) return true;
    if (this.phase === 'sasl') this.sasl(next);
    else this.performative(next);
    return true;
  }
  header() {
    if (this.input.length < 8) return false;
    const header = this.input.subarray(0, 8);
    this.input = this.input.subarray(8);
    // SASL comes first; the AMQP layer opens only on a connection it accepted.
    if (!header.equals(this.identity ? AMQP_HEADER : SASL_HEADER)) {
      this.finish(this.identity ? AMQP_HEADER : SASL_HEADER); // the version this side speaks (transport 2.2)
      return false;
    }
    this.send(header);
    this.phase = this.identity ? 'open' : 'sasl';
    if (!this.identity)
      this.send(frame(1, 0, described(CODE.saslMechanisms, [array(this.server.mechanisms.map((name) => sym(name)))])));
    return true;
  }
  sasl({ performative }) {
    if (performative.descriptor !== CODE.saslInit) throw new ServiceBusError('NotAllowed', 'Expected sasl-init.');
    const [mechanism, response] = performative.value;
    this.identity = this.server.authenticate(String(mechanism), response ?? Buffer.alloc(0));
    this.send(frame(1, 0, described(CODE.saslOutcome, [ubyte(this.identity ? 0 : 1)])));
    if (this.identity) this.phase = 'header';
    else this.finish();
  }
  open([, , maxFrame, , idleTimeout]) {
    this.maxFrame = Math.min(MAX_FRAME, Math.max(maxFrame ?? MAX_FRAME, 1024));
    if (idleTimeout) {
      const every = Math.max(MIN_HEARTBEAT_MS, idleTimeout / 2);
      this.heartbeat = setInterval(() => this.send(frame(0, 0, encoded(Buffer.alloc(0)))), every);
      this.heartbeat.unref();
    }
    this.send(frame(0, 0, described(CODE.open, [this.server.id, null, uint(MAX_FRAME), ushort(1023)])));
  }
  performative({ channel, performative: { descriptor, value }, raw, payload }) {
    if (descriptor === CODE.open) return this.open(value);
    if (descriptor === CODE.close) {
      this.send(frame(0, 0, described(CODE.close, [])));
      return this.finish();
    }
    if (descriptor === CODE.begin) {
      this.sessions.set(channel, new Session(this, channel, value));
      const window = uint(SESSION_WINDOW);
      return this.send(frame(0, channel, described(CODE.begin, [ushort(channel), uint(0), window, window])));
    }
    const session = this.sessions.get(channel);
    if (!session) throw new ServiceBusError('NotAllowed', 'The session is not open.');
    if (descriptor === CODE.end) {
      session.close();
      this.sessions.delete(channel);
      return this.send(frame(0, channel, described(CODE.end, [])));
    }
    if (descriptor === CODE.detach) return session.detach(value);
    if (descriptor === CODE.transfer) return session.onTransfer(value, payload);
    let pending;
    if (descriptor === CODE.attach) pending = session.attach({ value, raw });
    else if (descriptor === CODE.flow) pending = session.onFlow(value);
    else if (descriptor === CODE.disposition) pending = session.onDisposition({ value, raw });
    return pending?.catch?.((error) => this.fail(error));
  }
}

/**
 * Listens on a loopback address. mechanisms: SASL names; authenticate(mechanism, response) returns the connection's identity
 * or null; attach({ connection, name, sending, settled, source, target, filters, properties, rawSource, coordinator, signal })
 * returns the link's handlers, or a promise of them, or throws an error of service-bus-errors.mjs. filters are the source's
 * filters by name; rawSource is the peer's source as it sent it; coordinator marks a transaction controller; signal ends a
 * wait whose peer has gone.
 *   peer sends:    { maxMessageSize, receive(payload, format) → outcome or nothing (accepted) }
 *   peer receives: { settled, credit(drain), settle(context, state, rawState) → outcome }
 *   either:        { attached(link), close(settling), source, properties }: source and properties, when given, go into the attach
 * reply; settling resolves when the outcomes the peer sent before are stored. A link's fail(error) ends it from this side.
 */
export async function listenAmqp({ host = '127.0.0.1', port = 0, mechanisms, authenticate, attach }) {
  const state = { id: `paqvilo-${randomUUID()}`, mechanisms, authenticate, attach, connections: new Set() };
  const sockets = new Set(); // until they have closed, which is later than their connection's end
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    state.connections.add(new Connection(state, socket));
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    port: server.address().port,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const connection of state.connections)
        connection.fail(new ServiceBusError('Closing', 'The local runtime is closing.'));
      // Each has ended its side: it goes once its last frame is written, at the latest after LINGER_MS.
      for (const socket of sockets) socket.destroySoon();
      await closed;
    },
  };
}
