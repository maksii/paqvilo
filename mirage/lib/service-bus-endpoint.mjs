// A loopback Service Bus endpoint for the Azure SDKs: AMQP 1.0 with SASL PLAIN, MSSBCBS and ANONYMOUS, claims-based
// security ($cbs) with shared access signatures, and entity management requests, over the in-process broker.
// Protocol: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-protocol-guide
//           https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-request-response
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  array,
  CODE,
  decode,
  decodeMessage,
  encoded,
  encodeMessage,
  int,
  rawItems,
  sym,
  uuid,
} from './amqp-client.mjs';
import { ACCEPTED, listenAmqp } from './amqp-server.mjs';
import { failureOf, ServiceBusError } from './service-bus-errors.mjs';
import { amqpMessage, amendProperties, busMessage, rawEntries } from './service-bus-message.mjs';
import { sessionLost, sessionOperations, sessionReply, sessionRequest } from './service-bus-sessions.mjs';

export const SERVICE_BUS_KEY_NAME = 'RootManageSharedAccessKey';
// The standard tier's limit; the SDK sizes its batches by the max-message-size of the link.
const MAX_MESSAGE_SIZE = 256 * 1024;
const MAX_REQUEST_SIZE = 1024 * 1024; // a management request may carry a batch of scheduled messages
const BATCH_FORMAT = 0x80013700; // one transfer whose data sections each hold a message
const CBS = '$cbs';
const MANAGEMENT = '/$management';
/** A management operation of this endpoint only: whether the entities named in the request have work left, in one reading. */
export const ENTITY_STATE = 'com.paqvilo:entity-state';

const unauthorized = (message) => new ServiceBusError('Unauthorized', message);
const refusedToken = (message) => new ServiceBusError('AuthFailed', message);
const missing = (path) =>
  new ServiceBusError(
    'EntityNotFound',
    `The messaging entity '${path.slice(0, 200)}' could not be found. Declare it under providers.messaging.<id>.queues or .topics.`,
  );
const unsupported = (feature) =>
  new ServiceBusError('NotImplemented', `The local Service Bus endpoint does not support ${feature}.`);
const invalid = (message) => new ServiceBusError('InvalidRequest', message);
function sameText(a, b) {
  const left = Buffer.from(String(a)),
    right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A path without outer slashes. */
function trimSlashes(path) {
  let start = 0,
    end = path.length;
  while (path[start] === '/') start += 1;
  while (end > start && path[end - 1] === '/') end -= 1;
  return path.slice(start, end);
}
/** The path of an address, an audience or a signed resource (`sb://host/orders`). */
function pathOf(uri) {
  const scheme = /^[a-z][a-z0-9+.-]{0,30}:\/\//i.exec(uri)?.[0];
  if (!scheme) return trimSlashes(uri);
  const slash = uri.indexOf('/', scheme.length);
  return slash < 0 ? '' : trimSlashes(uri.slice(slash));
}
const resourcePath = (uri) => pathOf(String(uri)).toLowerCase();
const covers = (scope, path) => scope === '' || path === scope || path.startsWith(`${scope}/`);

/** Checks `SharedAccessSignature sr=...&sig=...&se=...&skn=...` → { scope, expires }; the signature covers `sr\nse`. */
function verifySharedAccessSignature(token, { keyName, key, now = Date.now() }) {
  const text = /^SharedAccessSignature (.+)$/.exec(String(token))?.[1];
  if (!text) throw refusedToken('The token is not a SharedAccessSignature.');
  const fields = new Map(
    text.split('&').map((part) => {
      const at = part.indexOf('=');
      return [part.slice(0, at), part.slice(at + 1)];
    }),
  );
  const resource = fields.get('sr') ?? '',
    expiry = fields.get('se') ?? '';
  const signature = createHmac('sha256', key).update(`${resource}\n${expiry}`, 'utf8').digest('base64');
  let given;
  try {
    given = [decodeURIComponent(fields.get('skn') ?? ''), decodeURIComponent(fields.get('sig') ?? '')];
  } catch {
    throw refusedToken('The token is malformed.');
  }
  if (!sameText(given[0], keyName) || !sameText(given[1], signature))
    throw refusedToken('The token has an invalid signature or key name.');
  const expires = Number(expiry) * 1000;
  if (Number.isNaN(expires) || expires <= now) throw refusedToken('The token has expired.');
  return { scope: resourcePath(decodeURIComponent(resource)), expires };
}

// A batch carries each message in a data section of its own; anything else is one message.
function messagesOf(payload, format) {
  if (format !== BATCH_FORMAT) return [payload];
  const messages = [];
  for (let at = 0; at < payload.length;) {
    const [section, next] = decode(payload, at);
    if (section.descriptor === CODE.data) messages.push(section.value);
    at = next;
  }
  return messages;
}

/** A lock token as a delivery tag: the .NET byte order of a GUID, which the SDK reads back. */
function lockTag(token) {
  const hex = Buffer.from(token.replaceAll('-', ''), 'hex');
  return Buffer.concat([
    Buffer.from(hex.subarray(0, 4)).reverse(),
    Buffer.from(hex.subarray(4, 6)).reverse(),
    Buffer.from(hex.subarray(6, 8)).reverse(),
    hex.subarray(8),
  ]);
}

/** The lock token of a session that this connection holds. */
function lockOf(identity, { entity }, sessionId) {
  for (const session of identity.sessions)
    if (session.entity === entity && session.sessionId === sessionId) return session.lockToken;
  throw sessionLost();
}
/** The newest link for a reply-to. A request that nobody could answer is refused before it changes anything. */
function replyReceiver(identity, replyTo) {
  const open = [...identity.replies].reverse(),
    wanted = replyTo == null ? null : String(replyTo);
  const receiver = open.find(({ target }) => target === wanted) ?? open.find(({ name }) => name === wanted);
  if (wanted === null || !receiver)
    throw invalid('The reply-to of the request is neither the target address nor the name of a receiver link.');
  return receiver;
}

/**
 * Starts the endpoint. broker: createServiceBusBroker(...). key: the shared access key of RootManageSharedAccessKey. clock: the
 * bus clock; a client sees lock and schedule times on its own (wall) clock.
 */
export async function startServiceBusEndpoint({ broker, key, clock = { now: Date.now }, host, port = 0 }) {
  const { bus } = broker;
  const keyName = SERVICE_BUS_KEY_NAME;
  const wireTime = (ms) => ms - clock.now() + Date.now();
  const busTime = (date) => date.getTime() - Date.now() + clock.now();

  function authenticate(mechanism, response) {
    if (mechanism === 'PLAIN') {
      const [, user, password] = response.toString('utf8').split('\0');
      return sameText(user ?? '', keyName) && sameText(password ?? '', key) ? newIdentity([{ scope: '' }]) : null;
    }
    // Both sign in without a claim; each entity then needs a token through $cbs.
    return mechanism === 'MSSBCBS' || mechanism === 'ANONYMOUS' ? newIdentity([]) : null;
  }
  const newIdentity = (grants) => ({ grants, replies: new Set(), sessions: new Set() });

  function authorize(identity, path) {
    const target = resourcePath(path);
    if (!identity.grants.some(({ scope, expires = Infinity }) => expires > Date.now() && covers(scope, target)))
      throw unauthorized('Unauthorized access. A token for this entity is required ($cbs put-token).');
  }

  function attach(request) {
    const { connection, name, sending, settled, source, target, coordinator } = request;
    if (coordinator) throw unsupported('transactions');
    const { identity } = connection;
    const address = String((sending ? target : source) ?? '');
    const lower = resourcePath(address);
    if (lower === CBS || lower.endsWith(MANAGEMENT))
      return requestLink({ identity, address: lower, sending, names: [target, name] });
    const entity = resolved(identity, address);
    if (sending) return senderLink(entity);
    if (entity.kind === 'topic')
      throw new ServiceBusError('NotAllowed', 'Receive from a subscription of the topic, not from the topic itself.');
    const session = sessionRequest(request);
    if (session) return sessionLink(identity, entity, { ...request, ...session });
    if (entity.sessions)
      throw new ServiceBusError(
        'NotAllowed',
        'The entity requires sessions, so a receiver without a session cannot be created on it.',
      );
    return receiverLink(entity, settled);
  }
  /** The entity at an address the connection has a token for; a token for `<entity>/$management` is enough to manage it. */
  function resolved(identity, address, { managing = false } = {}) {
    const path = pathOf(address);
    authorize(identity, managing ? path + MANAGEMENT : path);
    const entity = broker.resolve(path);
    if (!entity) throw missing(path);
    return entity;
  }

  // --- Sending
  function send(entity, payloads) {
    const messages = payloads.map((payload) => {
      const message = busMessage(payload);
      if (message.scheduledEnqueueTime) message.scheduledEnqueueTime = busTime(message.scheduledEnqueueTime);
      return message;
    });
    return broker.publish(entity.name, messages);
  }
  function senderLink(entity) {
    if (entity.deadLetter || entity.kind === 'subscription')
      throw new ServiceBusError('NotAllowed', 'Messages are sent to a queue or topic.');
    return {
      maxMessageSize: MAX_MESSAGE_SIZE,
      async receive(payload, format) {
        await send(entity, messagesOf(payload, format));
      },
    };
  }

  // --- Receiving
  const outgoing = (message, earlierDeliveries) => amqpMessage(message, { wireTime, earlierDeliveries });
  function receiverLink(entity, settled, session = null) {
    let link = null,
      consumer = null;
    return {
      settled,
      maxMessageSize: MAX_MESSAGE_SIZE,
      attached(value) {
        link = value;
        consumer = broker.consume(entity.entity, {
          mode: settled ? 'receiveAndDelete' : 'peekLock',
          amqp: true,
          session,
          onLost: () => link.fail(sessionLost()),
          wants: () => link.credit,
          deliver(message) {
            const tag = message.lockToken ? lockTag(message.lockToken) : Buffer.from(String(message.sequenceNumber));
            link.send(outgoing(message, message.deliveryCount - 1), { tag, context: message.lockToken });
          },
        });
      },
      async credit(drain) {
        consumer.wake();
        if (drain) await consumer.settled();
      },
      async settle(lockToken, state, rawState) {
        if (session && !bus.holdsSession(session.lockToken)) throw sessionLost();
        await settleDelivery(lockToken, state, rawState);
        // The outcome comes back, except that a client takes a rejected one as a failure to settle.
        return state.descriptor === CODE.rejected ? ACCEPTED : encoded(rawState);
      },
      close: async () => consumer?.close(),
    };
  }
  // The lock belongs to the link. When the link ends, the session is free again once its settlements are stored.
  async function sessionLink(identity, entity, { sessionId, waitMs, settled, signal, rawSource }) {
    const session = await broker.acceptSession(entity.entity, { sessionId, waitMs, signal });
    if (!session) return null; // the peer has gone
    const held = { ...session, entity: entity.entity };
    identity.sessions.add(held);
    const receiver = receiverLink(entity, settled, session);
    return {
      ...receiver,
      ...sessionReply({
        rawSource,
        sessionId: session.sessionId,
        lockedUntil: wireTime(Date.parse(session.lockedUntil)),
      }),
      close(settling) {
        identity.sessions.delete(held);
        const ending = endSession(receiver, session, settling).finally(() => sessionsEnding.delete(ending));
        sessionsEnding.add(ending);
      },
    };
  }
  const sessionsEnding = new Set(); // the runtime closes its store after them
  async function endSession(receiver, session, settling) {
    await Promise.allSettled([receiver.close(), settling]);
    await broker.releaseSession(session.lockToken);
  }
  // A request about messages names their session; without one it is about an entity, or a queue, that has none.
  const sessionLock = (identity, entity, body) =>
    body['session-id'] == null ? null : lockOf(identity, entity, body['session-id']);
  const changes = (map) => ({ amend: amendProperties(map && decode(map)[0] ? rawEntries(map) : []) });
  // How the SDK settles: accepted completes, rejected dead-letters, modified abandons or (undeliverable-here) defers.
  async function settleDelivery(lockToken, { descriptor, value }, rawState) {
    if (descriptor === CODE.accepted) return bus.complete(lockToken);
    if (descriptor === CODE.released) return broker.release(lockToken);
    if (descriptor === CODE.modified) {
      const options = changes(rawItems(rawState)[2]);
      return value[1] === true ? bus.defer(lockToken, options) : broker.release(lockToken, options);
    }
    if (descriptor !== CODE.rejected) throw invalid('Unsupported delivery outcome.');
    const error = rawItems(rawState)[0],
      info = error && decode(error)[0] ? rawItems(error)[2] : null;
    return deadLetter(lockToken, info && decode(info)[0] ? rawEntries(info) : []);
  }
  function deadLetter(lockToken, entries) {
    const text = (name) => {
      const entry = entries.find(([key]) => key === name);
      return entry ? (decode(entry[2])[0] ?? undefined) : undefined;
    };
    const rest = entries.filter(([key]) => key !== 'DeadLetterReason' && key !== 'DeadLetterErrorDescription');
    return bus.deadLetter(lockToken, {
      reason: text('DeadLetterReason'),
      description: text('DeadLetterErrorDescription'),
      amend: amendProperties(rest),
    });
  }

  // --- Requests ($cbs and <entity>/$management): the client attaches a sender for requests and a receiver for replies.
  // A request's reply-to is the target address of that receiver, or the name of its link where the client gives it no address.
  function requestLink({ identity, address, sending, names }) {
    if (!sending) {
      const waiting = [];
      let link = null;
      const flush = () => {
        while (waiting.length && link.credit > 0) link.send(waiting.shift(), { tag: Buffer.from('reply') });
      };
      const [target, name] = names;
      const receiver = {
        target,
        name,
        reply(payload) {
          waiting.push(payload);
          flush();
        },
      };
      return {
        settled: true,
        attached(value) {
          link = value;
          identity.replies.add(receiver);
        },
        credit: flush,
        close: () => void identity.replies.delete(receiver),
      };
    }
    return {
      maxMessageSize: MAX_REQUEST_SIZE,
      async receive(payload) {
        const request = requestOf(payload);
        const receiver = replyReceiver(identity, request.replyTo);
        const answer =
          address === CBS
            ? putToken(identity, request)
            : await manage(identity, address.slice(0, -MANAGEMENT.length), request);
        receiver.reply(encodeReply(request, answer));
      },
    };
  }
  function putToken(identity, { operation, properties, body }) {
    try {
      if (operation !== 'put-token') throw invalid('Unsupported operation.');
      if (properties.type !== 'servicebus.windows.net:sastoken')
        throw refusedToken('The local endpoint accepts shared access signatures only, not Microsoft Entra tokens.');
      const grant = verifySharedAccessSignature(body, { keyName, key }),
        path = resourcePath(properties.name);
      if (!covers(grant.scope, path)) throw refusedToken('The token is for another resource.');
      const entity = path.endsWith(MANAGEMENT) ? path.slice(0, -MANAGEMENT.length) : path;
      // Only the link of a missing subscription is refused, as the service does.
      if (entity && !entity.includes('/') && !broker.resolve(entity)) throw missing(entity);
      // A renewed token replaces the earlier one for its scope.
      identity.grants = [...identity.grants.filter(({ scope }) => scope !== grant.scope), grant];
      return { properties: { 'status-code': int(202), 'status-description': 'Accepted' } };
    } catch (error) {
      const { status, condition, message } = failureOf(error);
      return {
        properties: { 'status-code': int(status), 'status-description': message, 'error-condition': sym(condition) },
      };
    }
  }

  async function manage(identity, path, request) {
    const answer = (status, body, text, condition) => ({
      properties: {
        statusCode: int(status),
        statusDescription: text ?? 'OK',
        ...(condition ? { errorCondition: condition } : {}),
      },
      body,
    });
    try {
      const operation = Object.hasOwn(OPERATIONS, request.operation) ? OPERATIONS[request.operation] : null;
      if (!operation) throw unsupported(request.operation);
      const body = await operation(resolved(identity, path, { managing: true }), request.body ?? {}, {
        ...request,
        identity,
      });
      return body === null ? answer(204, null, 'No Content') : answer(200, body);
    } catch (error) {
      const { status, condition, message } = failureOf(error);
      return answer(status, null, message, sym(condition));
    }
  }
  const list = (value) => (Array.isArray(value) ? value : []);
  function entityState({ entity }) {
    const states = bus
      .peek(entity, { max: Infinity })
      .map(({ state, lockedUntil }) => (lockedUntil ? 'locked' : state));
    const count = (...names) => states.filter((state) => names.includes(state)).length;
    return {
      waiting: count('active', 'deadLettered'), // of a dead-letter queue, every message waits for its reader
      running: count('locked'),
      deferred: count('deferred'),
      scheduled: count('scheduled'),
    };
  }
  const OPERATIONS = {
    ...sessionOperations({ bus, clock, lockOf, wireTime, busTime }),
    [ENTITY_STATE]: async (_entity, body, { identity }) => {
      const entities = list(body.entities).map((name) => resolved(identity, String(name)));
      return { idle: broker.idle(entities.map(({ entity }) => entity)), entities: entities.map(entityState) };
    },
    'com.microsoft:renew-lock': async (_entity, body) => {
      const expirations = [];
      for (const token of list(body['lock-tokens']))
        expirations.push(new Date(wireTime(Date.parse(await bus.renewLock(token)))));
      return { expirations: array(expirations) };
    },
    'com.microsoft:peek-message': async (entity, body) => {
      if (bus.ready(entity.entity)) await bus.refresh(entity.entity);
      const found = bus.peek(entity.entity, {
        sessionId: body['session-id'] ?? null,
        fromSequenceNumber: Number(body['from-sequence-number'] ?? 0),
        max: Math.min(body['message-count'] ?? 1, 250),
        amqp: true,
      });
      if (!found.length) throw new ServiceBusError('NoMessages', 'There are no more messages.');
      return { messages: found.map((item) => ({ message: outgoing(item, item.deliveryCount) })) };
    },
    'com.microsoft:schedule-message': async (entity, body) => {
      const sent = await send(
        entity,
        list(body.messages).map(({ message }) => message),
      );
      return { 'sequence-numbers': array(sent.map(({ sequenceNumber }) => BigInt(sequenceNumber))) };
    },
    'com.microsoft:cancel-scheduled-message': async (entity, body) => {
      await bus.cancelScheduled(entity.name, list(body['sequence-numbers']));
      return {};
    },
    'com.microsoft:receive-by-sequence-number': async (entity, body, { identity }) => {
      const mode = body['receiver-settle-mode'] === 0 ? 'receiveAndDelete' : 'peekLock';
      const session = sessionLock(identity, entity, body);
      const found = await bus.receiveDeferred(entity.entity, list(body['sequence-numbers']), {
        mode,
        amqp: true,
        session,
      });
      return {
        messages: found.map((item) => ({
          message: outgoing(item, item.deliveryCount - 1),
          ...(item.lockToken ? { 'lock-token': uuid(item.lockToken) } : {}),
        })),
      };
    },
    'com.microsoft:update-disposition': async (entity, body, { rawBody, identity }) => {
      const session = sessionLock(identity, entity, body);
      if (session && !bus.holdsSession(session)) throw sessionLost();
      const map = rawEntries(rawBody).find(([name]) => name === 'properties-to-modify')?.[2];
      const options = changes(map);
      const settle = {
        completed: (token) => bus.complete(token),
        abandoned: (token) => broker.release(token, options),
        defered: (token) => bus.defer(token, options), // the protocol's spelling
        suspended: (token) =>
          bus.deadLetter(token, {
            reason: body['deadletter-reason'] ?? undefined,
            description: body['deadletter-description'] ?? undefined,
            ...options,
          }),
      }[body['disposition-status']];
      if (!settle) throw invalid('Unsupported disposition-status.');
      for (const token of list(body['lock-tokens'])) await settle(token);
      return {};
    },
  };

  const listener = await listenAmqp({
    host,
    port,
    mechanisms: ['MSSBCBS', 'PLAIN', 'ANONYMOUS'],
    authenticate,
    attach,
  });
  return {
    port: listener.port,
    async close() {
      await listener.close();
      await Promise.all(sessionsEnding);
    },
  };
}

function requestOf(payload) {
  const { properties, applicationProperties, body } = decodeMessage(payload);
  let messageId = null,
    rawBody = null;
  for (let at = 0; at < payload.length;) {
    const [section, next] = decode(payload, at);
    const raw = payload.subarray(at, next);
    if (section.descriptor === CODE.properties) messageId = rawItems(raw)[0];
    // The value of a described section follows its descriptor.
    if (section.descriptor === CODE.amqpValue) rawBody = raw.subarray(decode(raw, 1)[1]);
    at = next;
  }
  return {
    operation: applicationProperties.operation,
    properties: applicationProperties,
    replyTo: properties[4],
    messageId,
    body,
    rawBody,
  };
}
// The reply's correlation-id repeats the request's message-id with its AMQP type.
const encodeReply = ({ messageId }, { properties, body = null }) =>
  encodeMessage({
    properties: [null, null, null, null, null, messageId ? encoded(messageId) : null],
    applicationProperties: properties,
    body,
  });
