// The in-process broker over a local message bus: entity names, publishing, and consumers that receive messages as they
// become due. The Service Bus endpoint (service-bus-endpoint.mjs) serves AMQP clients from it; a host that runs triggers
// in this process uses the same entities and locks through publish(), receive(), subscribe() and whenIdle(), without a socket.
import { DEAD_LETTER_SUFFIX } from './message-bus.mjs';
import { ServiceBusError } from './service-bus-errors.mjs';
import { amendProperties, textEntry } from './service-bus-message.mjs';

// A scheduled message or an expired lock becomes due without a commit, and a simulated clock can jump, so waiting
// consumers also look at this interval.
const POLL_MS = 200;
const BATCH = 50;

/**
 * bus: createLocalMessageBus(...). entities: names that exist without a declaration (those providers.messaging.endpoints maps).
 * onError(error, entity) receives a failed background receive; the consumer tries again.
 */
export function createServiceBusBroker({ bus, entities: mapped = [], onError = async () => {} }) {
  // Nobody waits for background work, so a listener that fails must not become an unhandled rejection.
  const report = async (error, entity) => {
    try {
      await onError(error, entity);
    } catch {
      /* the listener's own failure */
    }
  };
  // Service Bus takes an abandon whose lock is gone: the message is already available again, or was settled.
  const release = async (lockToken, options) => {
    try {
      return await bus.abandon(lockToken, options);
    } catch (error) {
      if (error.code === 'MessageLockLost') return false;
      throw error;
    }
  };
  const consumers = new Set();
  let timer = null;
  const wakeAll = () => {
    for (const consumer of consumers) consumer.wake();
  };
  const stopListening = bus.onChange(wakeAll);
  function watch() {
    if (consumers.size && !timer) {
      timer = setInterval(wakeAll, POLL_MS);
      timer.unref();
    } else if (!consumers.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  const names = () => [
    ...new Set([...bus.topology.names(), ...mapped.map((name) => bus.nameOf(name)), ...bus.entities()]),
  ];
  function kindOf(entity) {
    if (bus.topology.topics.has(entity)) return 'topic';
    return bus.topology.policyOf(entity)?.topic ? 'subscription' : 'queue';
  }
  /** The entity an address names, compared without case as Service Bus does, or null when there is none. */
  function resolve(address) {
    const path = String(address ?? '')
      .split('/')
      .filter(Boolean)
      .join('/');
    const deadLetter = path.toLowerCase().endsWith(DEAD_LETTER_SUFFIX);
    const base = (deadLetter ? path.slice(0, -DEAD_LETTER_SUFFIX.length) : path).toLowerCase();
    const name = names().find((candidate) => candidate.toLowerCase() === base);
    if (!name) return null;
    const entity = deadLetter ? name + DEAD_LETTER_SUFFIX : name;
    const sessions = bus.topology.policyOf(entity)?.requiresSession === true; // never on a dead-letter queue
    return { name, entity, deadLetter, kind: kindOf(name), sessions };
  }

  /**
   * Receives for one entity while wants() is above zero, and hands each message to deliver(message).
   * session: the lock that acceptSession returned, for an entity that requires sessions; onLost() is called once when it ends.
   * Returns { wake(), settled(), close() }: settled() resolves when no receive is running.
   */
  function consume(entity, { mode = 'peekLock', amqp = false, session = null, onLost = () => {}, wants, deliver }) {
    let closed = false,
      again = false,
      running = null;
    async function receive() {
      const maxMessages = Math.min(wants(), BATCH);
      const messages = await bus.receive(entity, { mode, amqp, maxMessages, session: session?.lockToken });
      for (const message of messages)
        if (!closed) deliver(message);
        // The messages of a session go back with it (releaseSession).
        else if (message.lockToken && !session) await release(message.lockToken, { reason: 'The receiver closed.' });
      return messages.length > 0;
    }
    async function pump() {
      do {
        again = false;
        while (!closed && wants() > 0 && bus.ready(entity, { sessionId: session?.sessionId }))
          if (!(await receive())) break;
      } while (again && !closed); // NOSONAR: close() sets it while the loop waits
    }
    const consumer = {
      entity,
      wake() {
        again = true;
        if (closed) return;
        if (session && !bus.holdsSession(session.lockToken)) {
          void consumer.close();
          onLost();
          return;
        }
        if (running) return;
        running = pump()
          // The next wake tells a receiver that its session is lost.
          .catch((error) => (error.code === 'SessionLockLost' ? null : report(error, entity)))
          .finally(() => {
            running = null;
          });
      },
      settled: async () => {
        while (running) await running; // NOSONAR: wake() replaces and clears it
      },
      async close() {
        closed = true;
        consumers.delete(consumer);
        watch();
        await consumer.settled();
      },
    };
    consumers.add(consumer);
    watch();
    consumer.wake();
    return consumer;
  }

  /**
   * Locks the next session of an entity, or the one named, waiting at most waitMs for one with a message →
   * { sessionId, lockToken, lockedUntil }. Fails Timeout when none came, and SessionCannotBeLocked when another receiver
   * holds the named one. signal ends the wait with null.
   */
  async function acceptSession(name, { sessionId = null, waitMs = 0, signal = null } = {}) {
    const { entity } = known(name);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const session = await bus.acceptSession(entity, { sessionId });
      if (session && signal?.aborted) await bus.releaseSession(session.lockToken);
      if (signal?.aborted) return null;
      if (session) return session;
      const left = deadline - Date.now();
      if (left <= 0) throw new ServiceBusError('Timeout', 'No session with a message became available in time.');
      await changeOf(Math.min(left, POLL_MS), signal);
    }
  }
  /** Resolves at the next commit of a message, when the signal ends, or after ms. */
  function changeOf(ms, signal) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(limit);
        stop();
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const limit = setTimeout(done, ms);
      const stop = bus.onChange(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  const subscriptions = new Set();
  /**
   * Runs handler(message, actions) for each message, at most maxConcurrentCalls at a time. A handler that returns completes
   * the message and one that throws abandons it, unless it settled the message itself through actions: complete(),
   * abandon(options), deadLetter({ reason, description }), defer() or renewLock().
   */
  function subscribe(entity, { mode = 'peekLock', maxConcurrentCalls = 1, handler }) {
    const source = receivable(entity);
    if (known(entity).sessions)
      throw new ServiceBusError('NotAllowed', 'The entity requires sessions: use acceptSession.');
    const running = new Set();
    const consumer = consume(source, {
      mode,
      wants: () => maxConcurrentCalls - running.size,
      deliver(message) {
        // A settlement can fail too, for example when the state cannot be saved. The lock then expires and the message
        // is delivered again.
        const call = handle(message)
          .catch((error) => report(error, source))
          .finally(() => {
            running.delete(call);
            consumer.wake();
          });
        running.add(call);
      },
    });
    async function handle(message) {
      let settled = message.lockToken == null;
      const settle = (operation) => async (options) => {
        const result = await operation(message.lockToken, settling(options));
        settled = true;
        return result;
      };
      const actions = {
        complete: settle(bus.complete),
        abandon: settle(release),
        deadLetter: settle(bus.deadLetter),
        defer: settle(bus.defer),
        renewLock: () => bus.renewLock(message.lockToken),
      };
      try {
        await handler(message, actions);
        if (!settled) await actions.complete();
      } catch (error) {
        void report(error, source);
        if (!settled) await actions.abandon({ reason: 'The handler failed.' });
      }
    }
    const subscription = {
      entity: source,
      running,
      async close() {
        subscriptions.delete(subscription);
        await consumer.close();
        await Promise.allSettled(running);
      },
    };
    subscriptions.add(subscription);
    return subscription;
  }

  const known = (entity) => {
    const target = resolve(entity);
    if (!target)
      throw new ServiceBusError('EntityNotFound', `There is no messaging entity '${String(entity).slice(0, 200)}'.`);
    return target;
  };
  const receivable = (entity) => {
    const target = known(entity);
    if (target.kind === 'topic') throw new ServiceBusError('NotAllowed', 'Receive from a subscription of the topic.');
    return target.entity;
  };
  const sendable = (entity) => {
    const target = known(entity);
    if (target.kind === 'subscription' || target.deadLetter)
      throw new ServiceBusError('NotAllowed', 'Messages are sent to a queue or topic.');
    return target.name;
  };
  // Like Service Bus, drops a repeated messageId only where duplicate detection is declared.
  function send(entity, messages) {
    const name = sendable(entity);
    const declared = bus.topology.topics.get(name) ?? bus.topology.policyOf(name);
    const dedupe = declared?.duplicateDetection === true;
    return bus.sendBatch(
      name,
      messages.map((message) => ({ ...message, dedupe })),
    );
  }
  // properties: application properties a settlement changes on the message.
  const settling = ({ properties = {}, ...options } = {}) => ({
    ...options,
    amend: amendProperties(Object.entries(properties).map(([name, value]) => textEntry(name, value))),
  });

  /** True when the entities (default: the subscribed ones) have no message to deliver, no locked message and no running
   * handler. Locks count whoever holds them, an AMQP client in another process included. */
  function idle(names = [...subscriptions].map(({ entity }) => entity)) {
    if ([...subscriptions].some(({ entity, running }) => running.size && names.includes(entity))) return false;
    return names
      .map(receivable)
      .every(
        (entity) => !bus.ready(entity) && !bus.peek(entity, { max: Infinity }).some((message) => message.lockedUntil),
      );
  }
  /** Resolves true once idle(entities), or false after timeoutMs. A scheduled message that is not due does not count. */
  async function whenIdle({ entities, timeoutMs = 30_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (!idle(entities)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;
  }

  return {
    bus,
    resolve,
    consume,
    subscribe,
    idle,
    whenIdle,
    /** Sends one message or, in one transaction, an array of them: { body, messageId, contentType, label, correlationId, to,
     * replyTo, properties, scheduledEnqueueTime, timeToLiveMs }. Resolves to what was stored, with sequenceNumber. */
    async publish(entity, messages) {
      const sent = await send(entity, [messages].flat());
      return Array.isArray(messages) ? sent : sent[0];
    },
    /** Sends for a later time; resolves to the sequence number that cancelScheduled takes. */
    async schedule(entity, message, scheduledEnqueueTime) {
      const [sent] = await send(entity, [{ ...message, scheduledEnqueueTime }]);
      return sent.sequenceNumber;
    },
    cancelScheduled: async (entity, ...sequenceNumbers) => bus.cancelScheduled(sendable(entity), sequenceNumbers),
    /** Up to maxMessages from a queue, a subscription or its `/$deadletterqueue`, waiting at most waitMs for the first. */
    receive: async (entity, { mode = 'peekLock', maxMessages = 1, waitMs = 0, session } = {}) =>
      bus.receive(receivable(entity), { mode, maxMessages, waitMs, session }),
    receiveDeferred: async (entity, sequenceNumbers, { mode = 'peekLock', session } = {}) =>
      bus.receiveDeferred(receivable(entity), sequenceNumbers, { mode, session }),
    acceptSession,
    renewSession: (lockToken) => bus.renewSession(lockToken),
    /** Resolves to false when the lock was already gone or could not be given back; it then ends with its time. */
    async releaseSession(lockToken) {
      try {
        return await bus.releaseSession(lockToken);
      } catch (error) {
        await report(error, 'session');
        return false;
      }
    },
    peek: (entity, options) => bus.peek(known(entity).entity, options),
    complete: (lockToken) => bus.complete(lockToken),
    /** Resolves to false, not to a failure, when the lock was already gone. */
    abandon: (lockToken, options) => release(lockToken, settling(options)),
    release,
    defer: (lockToken, options) => bus.defer(lockToken, settling(options)),
    deadLetter: (lockToken, options) => bus.deadLetter(lockToken, settling(options)),
    renewLock: (lockToken) => bus.renewLock(lockToken),
    /** [{ name, kind, stats }] of every known entity. */
    entities: () => names().map((name) => ({ name, kind: kindOf(name), stats: bus.stats(name) })),
    async close() {
      stopListening();
      await Promise.all([...subscriptions].map((subscription) => subscription.close()));
      await Promise.all([...consumers].map((consumer) => consumer.close()));
      watch();
    },
  };
}
