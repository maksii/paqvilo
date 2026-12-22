// The in-process stand-in for a Service Bus namespace of the local Functions host: queues, topics with one queue per
// subscription, `To` filters, peek-lock settlement, delivery counts, dead-letter queues and scheduled messages.
//
// The host talks to a dispatcher only through { subscribe, send, cancel, settle, idle, close }, so another broker can take
// this one's place (functions-host.mjs, createDispatcher).
import { randomUUID } from 'node:crypto';
import { amqp } from './functions-amqp.mjs';

const DEAD_LETTER = '$deadletterqueue';
const SCHEDULED_TIME = 'x-opt-scheduled-enqueue-time';
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The path of a queue, a topic subscription or its dead-letter queue. Service Bus compares entity names ignoring case. */
export const entityPath = ({ queue, topic, subscription }) =>
  (queue ?? `${topic}/Subscriptions/${subscription}`).toLowerCase();

const isDeadLetter = ({ path }) => path.endsWith(`/${DEAD_LETTER}`);
const property = (message, name) => message.properties[name]?.value ?? null;

/**
 * @param {object} options
 * @param {Map<string, string>} [options.filters] subscription path to the only `To` value it receives; others match all
 * @param {number} [options.maxDeliveryCount] deliveries before a message moves to the dead-letter queue
 */
export function createLocalDispatcher({ filters = new Map(), maxDeliveryCount = 10 } = {}) {
  const queues = new Map();
  const topics = new Map();
  const locks = new Map();
  const scheduled = new Map();
  let sequence = 0,
    closed = false,
    unmatched = 0;

  function queueAt(path) {
    if (!queues.has(path)) queues.set(path, { path, active: [], deferred: [], consumers: [], running: 0, next: 0 });
    return queues.get(path);
  }

  function enqueue(queue, message) {
    // Messages keep their order: one that returns to the queue goes back to its place.
    const at = queue.active.findIndex((other) => other.sequenceNumber > message.sequenceNumber);
    queue.active.splice(at < 0 ? queue.active.length : at, 0, message);
    queueMicrotask(() => pump(queue));
  }

  // A copy: the deliveries already made keep the properties they had.
  const change = (message, properties) =>
    (message.applicationProperties = { ...message.applicationProperties, ...properties });

  function deadLetter(queue, message, { reason, description, properties } = {}) {
    change(message, properties);
    if (reason) message.applicationProperties.DeadLetterReason = amqp('string', reason);
    if (description) message.applicationProperties.DeadLetterErrorDescription = amqp('string', description);
    enqueue(queueAt(`${queue.path}/${DEAD_LETTER}`), message);
  }

  /**
   * Returns a message to its queue, or moves it on when it has used its deliveries. A dead-letter queue has none of its own:
   * its messages stay until they are completed
   * (https://learn.microsoft.com/azure/service-bus-messaging/service-bus-dead-letter-queues).
   */
  function release({ queue, message }, properties) {
    if (message.deliveryCount < maxDeliveryCount || isDeadLetter(queue)) {
      change(message, properties);
      enqueue(queue, message);
    } else {
      message.deliveryCount++; // Service Bus counts the delivery it refuses.
      deadLetter(queue, message, {
        properties,
        reason: 'MaxDeliveryCountExceeded',
        description: `Message could not be consumed after ${maxDeliveryCount} delivery attempts.`,
      });
    }
  }

  const SETTLEMENTS = {
    complete: () => {},
    abandon: (lock, { properties }) => release(lock, properties),
    defer: ({ queue, message }, { properties }) => {
      change(message, properties);
      queue.deferred.push(message);
    },
    deadLetter: ({ queue, message }, details) => deadLetter(queue, message, details),
  };

  async function deliver(queue, consumer, messages) {
    const delivered = messages.map((message) => {
      const lockToken = randomUUID();
      message.deliveryCount++;
      locks.set(lockToken, { queue, message });
      return { ...message, lockToken };
    });
    queue.running += messages.length;
    consumer.running++;
    try {
      await consumer.handler(delivered);
    } finally {
      // A real lock expires; a message the handler left unsettled returns at once here, so nothing waits for a clock.
      for (const { lockToken } of delivered) if (locks.has(lockToken)) settle(lockToken, 'abandon');
      queue.running -= messages.length;
      consumer.running--;
      pump(queue);
    }
  }

  function pump(queue) {
    while (!closed && queue.active.length) {
      const free = queue.consumers.filter((consumer) => consumer.running < consumer.concurrency);
      if (!free.length) return;
      const consumer = free[queue.next++ % free.length];
      deliver(queue, consumer, queue.active.splice(0, consumer.maxMessages)).catch((error) => consumer.failed(error));
    }
  }

  function route(entity, message) {
    const subscriptions = topics.get(entity);
    if (!subscriptions) return enqueue(queueAt(entity), message);
    const to = property(message, 'to');
    const matching = [...subscriptions].filter((path) => !filters.has(path) || filters.get(path) === to);
    // Service Bus accepts and drops a message that no subscription selects.
    if (!matching.length) unmatched++;
    for (const path of matching)
      enqueue(queueAt(path), { ...message, applicationProperties: { ...message.applicationProperties } });
  }

  function accept(entity, message) {
    route(entity, {
      ...message,
      deliveryCount: 0,
      enqueuedTime: Date.now(),
      applicationProperties: { ...message.applicationProperties },
    });
  }

  function schedule(entity, message, at) {
    const wait = () => Math.min(Math.max(at - Date.now(), 0), MAX_TIMER_MS);
    const fire = () => {
      if (at > Date.now()) scheduled.get(message.sequenceNumber).timer = setTimeout(fire, wait());
      else {
        scheduled.delete(message.sequenceNumber);
        // Service Bus numbers a message again when it becomes active.
        accept(entity, { ...message, sequenceNumber: ++sequence });
      }
    };
    scheduled.set(message.sequenceNumber, { entity, timer: setTimeout(fire, wait()) });
  }

  function settle(lockToken, action, details = {}) {
    const lock = locks.get(lockToken);
    if (!lock) throw new Error(`LockToken ${lockToken} not found.`);
    if (action === 'renew') return; // Locks do not expire here.
    if (action === 'deadLetter' && isDeadLetter(lock.queue))
      throw new Error('A dead-lettered message cannot be dead-lettered again.');
    locks.delete(lockToken);
    SETTLEMENTS[action](lock, details);
  }

  return {
    /**
     * Delivers messages of `queue`, or of `subscription` of `topic`, to `handler(messages)`. Each carries its `lockToken`;
     * the handler settles it with settle(). `failed(error)` receives an error the handler threw.
     */
    subscribe({ queue, topic, subscription, maxMessages = 1, concurrency = 1, handler, failed = () => {} }) {
      const path = entityPath({ queue, topic, subscription });
      if (topic) {
        const name = topic.toLowerCase();
        if (!topics.has(name)) topics.set(name, new Set());
        topics.get(name).add(path.replace(`/${DEAD_LETTER}`, ''));
        // A worker can send while it starts, before its triggers are known: the name was taken for a queue until now.
        const early = queues.get(name)?.active.splice(0) ?? [];
        queues.delete(name);
        // After the other subscriptions that register in the same turn, which receive the message as well.
        if (early.length) queueMicrotask(() => early.forEach((message) => route(name, message)));
      }
      const target = queueAt(path);
      target.consumers.push({ handler, failed, maxMessages, concurrency, running: 0 });
      pump(target);
    },
    /** Accepts messages for a queue or topic and returns their sequence numbers. */
    async send(entity, messages) {
      if (closed) throw new Error('The local Service Bus dispatcher is closed.');
      const name = entity.toLowerCase();
      return messages.map((message) => {
        const accepted = { ...message, sequenceNumber: ++sequence };
        const at = message.annotations?.[SCHEDULED_TIME]?.value ?? 0;
        if (at > Date.now()) schedule(name, accepted, at);
        else accept(name, accepted);
        return accepted.sequenceNumber;
      });
    },
    /** Removes scheduled messages that have not been enqueued yet. */
    async cancel(entity, sequenceNumbers) {
      const name = entity.toLowerCase();
      const missing = sequenceNumbers.filter((number) => scheduled.get(number)?.entity !== name);
      if (missing.length) throw new Error(`No scheduled message with sequence number ${missing.join(', ')}.`);
      for (const number of sequenceNumbers) {
        clearTimeout(scheduled.get(number).timer);
        scheduled.delete(number);
      }
    },
    /** Settles a delivered message: complete, abandon, defer, deadLetter or renew. An unknown lock is an error. */
    settle,
    /**
     * `idle` is true when no message waits for or runs in a function. Scheduled messages, dead-lettered and deferred ones and
     * queues that no function reads are reported without holding it back.
     */
    idle() {
      const entities = [...queues.values()].map((queue) => ({
        name: queue.path,
        trigger: queue.consumers.length > 0,
        waiting: queue.active.length,
        running: queue.running,
        deferred: queue.deferred.length,
      }));
      const busy = entities.some((entity) => entity.running || (entity.trigger && entity.waiting));
      return { idle: !busy, scheduled: scheduled.size, unmatched, entities };
    },
    async close() {
      closed = true;
      for (const { timer } of scheduled.values()) clearTimeout(timer);
      scheduled.clear();
    },
  };
}
