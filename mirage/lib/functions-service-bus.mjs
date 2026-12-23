// The Service Bus of a Functions host that runs beside a runtime with local Azure endpoints (providers.azureEndpoints): an
// AMQP client of that endpoint in place of the in-process dispatcher. Plug-ins, flows, web hooks, SDK clients and functions
// then share one set of queues and topics, whose declaration owns the filters, delivery counts and lock times.
import { randomUUID } from 'node:crypto';
import {
  array,
  CODE,
  connectAmqp,
  decodeMessage,
  described,
  encode,
  encoded,
  encodeMessage,
  sym,
  uuid,
} from './amqp-client.mjs';
import { amqp, decodeAmqpMessage, encodeAmqpMap, encodeAmqpMessage } from './functions-amqp.mjs';
import { entityPath } from './functions-dispatcher.mjs';
import { loopbackName } from './functions-http.mjs';
import { ENTITY_STATE } from './service-bus-endpoint.mjs';

const BATCH_FORMAT = 0x80013700; // one transfer whose data sections each hold a message
const MAX_BATCH = 256 * 1024;
const MAX_RECEIVE = 1000;
// An idle trigger asks again after this time. A message ends the wait at once.
const WAIT_MS = 60_000;
const ANSWER_MS = 30_000;
// How long running functions may finish when the host stops; below the time a companion service gets to end (5 s).
const CLOSE_GRACE_MS = 2000;
const DEFAULT_RENEW_MS = 300_000; // maxAutoLockRenewalDuration of host.json
const MIN_RENEW_MS = 100;

const field = (text, name) => new RegExp(String.raw`(?:^|;)\s*${name}=([^;]*)`, 'i').exec(text)?.[1].trim() ?? '';
function endpointOf(connectionString) {
  const url = URL.parse(field(connectionString, 'Endpoint'));
  if (url?.protocol !== 'sb:' || !url.port || !loopbackName(url.host))
    throw new Error('The Service Bus connection string must name a loopback endpoint such as sb://127.0.0.1:5672.');
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) };
}

// The AMQP client was written for the Service Bus emulator and says so in its messages.
const local = (error) =>
  Object.assign(
    new Error(error.message.replaceAll(/\b(the) (?:Service Bus )?emulator/gi, "$1 runtime's Service Bus endpoint")),
    { code: error.code },
  );

/** The lock token in a delivery tag, which holds a .NET Guid: its first three groups are little-endian. */
function lockTokenOf(tag) {
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  const hex = Buffer.from(order.map((index) => tag[index])).toString('hex');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

function receivedMessage({ payload }, lockToken) {
  const message = decodeAmqpMessage(payload);
  const annotation = (name) => message.annotations[name]?.value;
  return {
    ...message,
    lockToken,
    deliveryCount: message.deliveryCount + 1, // the header counts the earlier deliveries
    sequenceNumber: annotation('x-opt-sequence-number'),
    enqueuedTime: annotation('x-opt-enqueued-time'),
    lockedUntil: annotation('x-opt-locked-until'),
  };
}

const modified = (undeliverable, properties) =>
  described(CODE.modified, [true, undeliverable, encoded(encodeAmqpMap(properties))]);
// The outcome of a delivery for each settlement, as the .NET SDK sends it.
const OUTCOMES = {
  complete: () => described(CODE.accepted, []),
  abandon: ({ properties = {} }) => modified(false, properties),
  defer: ({ properties = {} }) => modified(true, properties),
  deadLetter({ properties = {}, reason, description }) {
    const info = {
      ...properties,
      ...(reason && { DeadLetterReason: amqp('string', reason) }),
      ...(description && { DeadLetterErrorDescription: amqp('string', description) }),
    };
    return described(CODE.rejected, [
      described(CODE.error, [sym('com.microsoft:dead-letter'), null, encoded(encodeAmqpMap(info))]),
    ]);
  },
};

/** Messages as batch transfers, each below the endpoint's size limit. */
function* batches(messages) {
  let sections = [],
    size = 0;
  for (const message of messages) {
    const section = encode(described(CODE.data, encodeAmqpMessage(message)));
    if (sections.length && size + section.length > MAX_BATCH) {
      yield Buffer.concat(sections);
      sections = [];
      size = 0;
    }
    sections.push(section);
    size += section.length;
  }
  if (sections.length) yield Buffer.concat(sections);
}

/** Requests on an entity's management address, one at a time: call(operation, body) → the body of the reply. */
async function managementOf(connection, entity) {
  const address = entity + '/$management';
  const requests = await connection.attach({ role: 'sender', address });
  const replies = await connection.attach({ role: 'receiver', address, settled: true });
  let queue = Promise.resolve();
  async function exchange(operation, body) {
    const id = randomUUID();
    const properties = [id, null, null, null, replies.name];
    await connection.transfer(requests, encodeMessage({ properties, applicationProperties: { operation }, body }));
    for (;;) {
      const [reply] = await connection.take(replies, 1, ANSWER_MS);
      if (!reply) throw new Error(`The runtime's Service Bus endpoint did not answer ${operation}.`);
      const answer = decodeMessage(reply.payload);
      if (answer.properties[5] !== id) continue; // the late answer of a request that gave up
      const { statusCode, statusDescription } = answer.applicationProperties;
      if (statusCode !== 200) throw new Error(String(statusDescription));
      return answer.body;
    }
  }
  return (operation, body) => {
    const answer = queue.then(() => exchange(operation, body));
    queue = answer.catch(() => {});
    return answer;
  };
}

/** Resolves when `work` settles or the time is over. */
async function within(ms, work) {
  let timer;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/**
 * Connects to the endpoint that `connectionString` names and returns a dispatcher for startFunctionsHost. `failed(error)`
 * is called once when the connection or a trigger's link ends by itself; `signal` ends a connection attempt.
 */
export async function connectRuntimeServiceBus({ connectionString, failed = () => {}, signal = null }) {
  const consumers = new Set();
  const senders = new Map();
  const locks = new Map();
  let closing = false,
    connected = false,
    management = null;
  const lost = (error) => {
    if (closing) return;
    closing = true;
    failed(local(error));
  };
  const connection = await connectAmqp({
    ...endpointOf(connectionString),
    credentials: () => ({
      user: field(connectionString, 'SharedAccessKeyName'),
      password: field(connectionString, 'SharedAccessKey'),
    }),
    timeoutMs: ANSWER_MS,
    signal,
    onLost: (error) => connected && lost(error),
  }).catch((error) => {
    throw local(error);
  });
  connected = true;

  async function settle(lockToken, action, details = {}) {
    const lock = locks.get(lockToken);
    if (!lock) throw new Error(`LockToken ${lockToken} not found.`);
    if (action === 'renew') {
      await renew(lockToken);
      return;
    }
    locks.delete(lockToken);
    try {
      await connection.settleConfirmed(lock.link, lock.deliveryId, OUTCOMES[action](details));
    } catch (error) {
      throw local(error);
    }
  }
  /** Extends one lock and returns the time it now ends. */
  async function renew(lockToken) {
    const { expirations } = await (
      await management
    )('com.microsoft:renew-lock', {
      'lock-tokens': array([uuid(lockToken)]),
    });
    return expirations[0].getTime();
  }

  /** Renews the messages' locks at half their time while a function runs, as the Service Bus extension does. */
  function keepLocked(messages, { renewMs, failed: report }) {
    const deadline = Date.now() + renewMs;
    let tokens = messages.map(({ lockToken }) => lockToken),
      timer = null,
      stopped = false;
    async function renewAll() {
      const ends = new Map();
      for (const token of tokens) {
        if (stopped) return;
        if (!locks.has(token)) continue; // the function has settled it
        try {
          ends.set(token, await renew(token));
        } catch (error) {
          if (locks.has(token) && !closing) report(new Error(`A message lock was not renewed: ${error.message}`));
        }
      }
      tokens = [...ends.keys()];
      plan(Math.min(...ends.values()));
    }
    function plan(end) {
      const wait = Math.max((end - Date.now()) / 2, MIN_RENEW_MS);
      if (stopped || !Number.isFinite(wait) || Date.now() + wait >= deadline) return;
      timer = setTimeout(() => void renewAll(), wait);
    }
    plan(Math.min(...messages.map(({ lockedUntil }) => lockedUntil)));
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  async function run(consumer, deliveries) {
    const tokens = deliveries.map(({ tag, deliveryId }) => {
      const token = lockTokenOf(tag);
      locks.set(token, { link: consumer.link, deliveryId });
      return token;
    });
    let release = () => {};
    try {
      if (closing) return;
      const messages = deliveries.map((delivery, index) => receivedMessage(delivery, tokens[index]));
      release = keepLocked(messages, consumer);
      await consumer.handler(messages);
    } catch (error) {
      consumer.failed(local(error));
    } finally {
      release();
      // A message that nobody settled returns at once, so that nothing waits for its lock to expire.
      for (const token of tokens)
        if (locks.has(token)) await settle(token, 'abandon').catch((error) => closing || consumer.failed(error));
    }
  }
  async function receive(consumer) {
    const { link, running, concurrency, maxMessages } = consumer;
    /* NOSONAR: close() sets it while the loop waits */ while (!closing) {
      if (running.size >= concurrency) {
        await Promise.race(running);
        continue;
      }
      const deliveries = await connection.take(link, 1, WAIT_MS);
      if (!deliveries.length) continue;
      // The rest of a batch is what the entity holds at this moment.
      if (maxMessages > 1 && !closing) deliveries.push(...(await connection.take(link, maxMessages - 1, 0)));
      const call = run(consumer, deliveries).finally(() => running.delete(call));
      running.add(call);
    }
  }

  function senderTo(entity) {
    const name = entity.toLowerCase();
    if (!senders.has(name)) senders.set(name, connection.attach({ role: 'sender', address: entity }));
    return senders.get(name);
  }

  return {
    /** The SDK clients of the project connect to the same endpoint. */
    connectionString,
    /** Opens the link of a trigger. Nothing is received before start(). An entity that is not declared is an error. */
    async subscribe({
      queue,
      topic,
      subscription,
      maxMessages = 1,
      concurrency = 1,
      renewMs = DEFAULT_RENEW_MS,
      handler,
      failed: report = () => {},
    }) {
      const entity = entityPath({ queue, topic, subscription });
      try {
        const link = await connection.attach({ role: 'receiver', address: entity });
        consumers.add({
          entity,
          link,
          handler,
          failed: report,
          renewMs,
          concurrency,
          maxMessages: Math.min(maxMessages, MAX_RECEIVE),
          running: new Set(),
          loop: null,
        });
        management ??= managementOf(connection, entity);
        await management;
      } catch (error) {
        throw local(error);
      }
    },
    /** Starts every trigger, after all of them are attached and the host answers. */
    start() {
      for (const consumer of consumers) consumer.loop ??= receive(consumer).catch(lost);
    },
    /** Sends messages; the messages of one batch are stored together or not at all. */
    async send(entity, messages) {
      try {
        for (const payload of batches(messages))
          await connection.transfer(await senderTo(entity), payload, { format: BATCH_FORMAT });
      } catch (error) {
        senders.delete(entity.toLowerCase()); // a refused message ends its link
        throw local(error);
      }
      return [];
    },
    settle,
    /**
     * One reading of all trigger entities: `idle` is true when none holds a message that is due or locked, whoever locked it.
     * Scheduled, deferred and dead-lettered messages do not hold it back.
     */
    async idle() {
      const names = [...new Set([...consumers].map(({ entity }) => entity))];
      if (!names.length) return { idle: true, entities: [] };
      const { idle, entities } = await (await management)(ENTITY_STATE, { entities: names });
      return { idle, entities: entities.map((state, index) => ({ name: names[index], trigger: true, ...state })) };
    },
    /** Stops receiving, gives running functions a moment, returns what they leave unsettled and disconnects. */
    async close() {
      closing = true;
      for (const { link } of consumers) connection.stopWaiting(link);
      const finished = Promise.all([...consumers].map(({ loop }) => loop)).then(() =>
        Promise.all([...consumers].flatMap(({ running }) => [...running])),
      );
      if (!connection.failed) await within(CLOSE_GRACE_MS, finished);
      await Promise.allSettled([...locks.keys()].map((token) => settle(token, 'abandon')));
      await connection.close();
    },
  };
}
