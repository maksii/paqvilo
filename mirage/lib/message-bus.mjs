// Local message bus: queues with peek-lock, redelivery, dead-letter and scheduled messages, persisted as rows of the
// internal table paqvilo_queuemessage so restart, snapshot and reset follow the store's persistence mode.
// The Service Bus emulator bus (createServiceBusEmulatorBus) speaks AMQP 1.0 to the emulator on loopback through the core
// client amqp-client.mjs; serviceBusEmulatorPreflight probes its health endpoint. Nothing here contacts a non-loopback host.
// Callers already inside a store transaction pass `{ nested: true }` so send, receive, complete, abandon and deadLetter join it.
import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { DataError } from './data-error.mjs';
import { stampMs, systemClock } from './runtime-clock.mjs';
import { isLoopbackUrl, loopbackAddresses, loopbackFetch } from './dataverse-webhooks.mjs';
import { ProviderError, requestBound } from './storage-provider.mjs';
import { CODE, connectAmqp, decodeMessage, described, encodeMessage, sym } from './amqp-client.mjs';
import { registerSettingParser } from './config-keys.mjs';
import { DEFAULT_RETRY, MESSAGING_ENTITY as ENTITY, messagingSettings } from './messaging-settings.mjs';
import { messagingTopology } from './messaging-topology.mjs';
import { propertyList } from './service-bus-message.mjs';
import { copiesFor } from './service-bus-rules.mjs';
import { createRuleOverrides, createSessionLocks } from './message-bus-sessions.mjs';
import { packCheck, registerPackExport } from './pack-exports.mjs';
import { parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { cloneStateData } from './state-clone.mjs';

export const QUEUE_MESSAGE_TABLE = 'paqvilo_queuemessage';
export const DEAD_LETTER_SUFFIX = '/$deadletterqueue';
const ID = 'paqvilo_queuemessageid';
export const QUEUE_MESSAGE_MAPPING = Object.freeze({
  logicalName: QUEUE_MESSAGE_TABLE,
  idColumn: ID,
  dataverseOnly: true,
  // Internal bus state: no entity set, so neither the portal nor the Web API routes to it.
  fields: {
    [ID]: { dataverseType: 'uniqueidentifier' },
    entity: { dataverseType: 'nvarchar' },
    messageid: { dataverseType: 'nvarchar' },
    sequencenumber: { dataverseType: 'bigint' },
    enqueuedon: { dataverseType: 'datetime' },
    visibleat: { dataverseType: 'bigint' },
    deliverycount: { dataverseType: 'int' },
    locktoken: { dataverseType: 'nvarchar' },
    lockeduntil: { dataverseType: 'bigint' },
  },
  relationships: {},
});
// One counter row per entity. It outlives the messages it numbered, so a sequence number is never issued twice.
export const QUEUE_SEQUENCE_TABLE = 'paqvilo_queuesequence';
const SEQUENCE_ID = 'paqvilo_queuesequenceid';
export const QUEUE_SEQUENCE_MAPPING = Object.freeze({
  logicalName: QUEUE_SEQUENCE_TABLE,
  idColumn: SEQUENCE_ID,
  dataverseOnly: true,
  fields: {
    [SEQUENCE_ID]: { dataverseType: 'uniqueidentifier' },
    entity: { dataverseType: 'nvarchar' },
    sequencenumber: { dataverseType: 'bigint' },
  },
  relationships: {},
});
const OPERATIONS = Object.freeze([
  'send',
  'receive',
  'complete',
  'abandon',
  'deadLetter',
  'defer',
  'receiveDeferred',
  'renewLock',
  'cancelScheduled',
  'peek',
  'acceptSession',
  'renewSession',
  'releaseSession',
]);
const DEFAULT_LOCK_MS = 60_000; // Service Bus default LockDuration (1 minute).

export const localMessageBusDescriptor = Object.freeze({
  name: 'message-bus:local',
  version: '1',
  kind: 'provider',
  level: 'behaviour',
  operations: OPERATIONS,
  requires: Object.freeze([]),
  principal: 'runtime',
  stateOwner: `store:tables.${QUEUE_MESSAGE_TABLE}`,
  lifecycle: 'in-process',
  capabilities: Object.freeze({
    ordering: 'fifo-per-entity',
    redelivery: true,
    deadLetter: true,
    sessions: true,
    scheduled: true,
  }),
  fidelity: Object.freeze({
    notes: Object.freeze([
      'A topic declared in providers.messaging copies a message into its subscriptions by their rules; an undeclared topic is one entity with a single implicit subscription.',
      'Duplicate detection by messageId covers messages the bus still holds (active, locked, scheduled, dead-lettered).',
      'Sessions only on an entity declared with requiresSession. No transactions, transfers or auto-forwarding. An expired message is dropped, not dead-lettered.',
    ]),
  }),
});

const lockLost = () =>
  new DataError(
    'The lock supplied is invalid. Either the lock expired, or the message has already been removed from the queue.',
    410,
    'MessageLockLost',
  );
const mainEntity = (entity) =>
  entity.endsWith(DEAD_LETTER_SUFFIX) ? entity.slice(0, -DEAD_LETTER_SUFFIX.length) : entity;
function entityName(entity, { deadLetter = false } = {}) {
  const base =
    deadLetter && typeof entity === 'string' && entity.endsWith(DEAD_LETTER_SUFFIX)
      ? entity.slice(0, -DEAD_LETTER_SUFFIX.length)
      : entity;
  if (typeof base !== 'string' || !ENTITY.test(base))
    throw new DataError(`Invalid message entity '${String(entity).slice(0, 80)}'`, 400, 'InvalidEntity');
  return entity;
}
const time = (value) => {
  if (value == null) return null;
  let ms;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'number') ms = value;
  else ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new DataError('scheduledEnqueueTime must be a date', 400, 'InvalidRequest');
  return ms;
};
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
function json(value, label, { exact = true } = {}) {
  if (value === undefined) throw new DataError(`${label} must be JSON`, 400, 'InvalidRequest');
  try {
    return exact
      ? parseExactJson(stringifyExactJson(value), { allowFiniteDouble: true })
      : JSON.parse(JSON.stringify(value)); // NOSONAR: JSON round trip semantics differ from structuredClone
  } catch {
    throw new DataError(`${label} must be JSON`, 400, 'InvalidRequest');
  }
}
// Service Bus broker properties are independent of application properties with the same names. In AMQP the
// content type is a symbol (ASCII), unlike the four string properties.
const BROKER_FIELDS = ['contentType', 'label', 'correlationId', 'to', 'replyTo', 'sessionId', 'replyToSessionId'];
const MAX_SESSION_ID = 128;
function brokerFields(options) {
  const fields = {};
  for (const key of BROKER_FIELDS) {
    const value = options[key];
    if (value == null) continue;
    if (typeof value !== 'string' || (key === 'contentType' && !/^[\x20-\x7e]+$/.test(value)))
      throw new DataError(`Invalid message ${key}`, 400, 'InvalidRequest');
    fields[key] = value;
  }
  if (fields.sessionId?.length > MAX_SESSION_ID)
    throw new DataError(`sessionId must be at most ${MAX_SESSION_ID} characters`, 400, 'InvalidRequest');
  return fields;
}
/** The send checks every bus applies: entity name, JSON body, broker fields, plain-value properties, messageId, scheduled time. */
function messageInput(entity, body, options) {
  const { messageId, properties = {}, scheduledEnqueueTime, timeToLiveMs = null, dedupe = true } = options;
  const { amqp = null, content = null } = options;
  entityName(entity);
  const value = json(body, 'Message body');
  if (
    !properties ||
    typeof properties !== 'object' ||
    Array.isArray(properties) ||
    Object.values(properties).some((item) => item !== null && typeof item === 'object')
  )
    throw new DataError('Message properties must be an object of plain values', 400, 'InvalidRequest');
  if (messageId !== undefined && (typeof messageId !== 'string' || !messageId || messageId.length > 128))
    throw new DataError('messageId must be 1-128 characters', 400, 'InvalidRequest');
  return {
    value,
    broker: brokerFields(options),
    properties: json(properties, 'Message properties', { exact: false }),
    messageId,
    scheduled: time(scheduledEnqueueTime),
    timeToLiveMs,
    // The message as an AMQP client sent it (service-bus-message.mjs), so another AMQP client receives the same bytes.
    amqp,
    // The exact bytes of the body as base64, from a sender that knows them (the flow connector).
    content,
    dedupe,
  };
}
/** The receive checks every bus applies. */
function receiveInput(entity, mode, maxMessages) {
  entityName(entity, { deadLetter: true });
  if (!['peekLock', 'receiveAndDelete'].includes(mode))
    throw new DataError('mode must be peekLock or receiveAndDelete', 400, 'InvalidRequest');
  if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 1000)
    throw new DataError('maxMessages must be 1-1000', 400, 'InvalidRequest');
}
function localMessageState(row, locked, now) {
  if (row.entity.endsWith(DEAD_LETTER_SUFFIX)) return 'deadLettered';
  if (locked) return 'locked';
  if (row.deferred) return 'deferred';
  if (row.visibleat > now) return 'scheduled';
  return 'active';
}
const SESSION_REQUIRED =
  'The entity requires sessions, so its messages are received by accepting a session. Its dead-letter queue needs none.';
const NO_SESSIONS = 'The entity does not require sessions. Declare it with requiresSession: true to accept a session.';
const NO_SESSION_ID =
  'The SessionId was not set on a message, and it cannot be sent to the entity. An entity that requires sessions takes only messages with a SessionId.';
/** Why a message goes straight to the dead-letter queue of a subscription. */
const SESSION_ID_IS_NULL = {
  reason: 'Session ID is null',
  description: "Session enabled entity doesn't allow a message whose session identifier is null.",
};
const MAX_CANCELLED = 1000;
const MAX_SPELLINGS = 10_000;
const emptyMessageStats = () => ({ active: 0, locked: 0, scheduled: 0, deadLettered: 0 });
const countMessage = (row, at) => localMessageState(row, row.locktoken != null && row.lockeduntil > at, at);
// `deferred` appears only once a message is deferred, so the counts keep their four states otherwise.
const tally = (counts, state) => (counts[state] = (counts[state] ?? 0) + 1);
const expired = (row, at) =>
  row.expiresat != null &&
  row.expiresat <= at &&
  (row.lockeduntil ?? 0) <= at &&
  !row.entity.endsWith(DEAD_LETTER_SUFFIX);
// Each store's listeners: every local-queue bus writes the same table, so a commit through one concerns them all.
const listeners = new WeakMap();
function listenersOf(store) {
  if (!listeners.has(store)) listeners.set(store, new Set());
  return listeners.get(store);
}
function emulatorMessageState(entity, lockToken) {
  if (entity.endsWith(DEAD_LETTER_SUFFIX)) return 'deadLettered';
  if (lockToken) return 'locked';
  return 'active';
}
function view(row, now, { lock = true, amqp = false } = {}) {
  const locked = row.locktoken != null && row.lockeduntil > now;
  return {
    entity: row.entity,
    messageId: row.messageid,
    ...row.broker,
    body: row.body,
    properties: row.properties,
    sequenceNumber: row.sequencenumber,
    enqueuedTime: row.enqueuedon,
    scheduledEnqueueTime: iso(row.scheduledat),
    deliveryCount: row.deliverycount,
    lockToken: lock && locked ? row.locktoken : null,
    lockedUntil: locked ? iso(row.lockeduntil) : null,
    state: localMessageState(row, locked, now),
    deadLetterReason: row.deadletterreason ?? null,
    deadLetterDescription: row.deadletterdescription ?? null,
    // What only an AMQP client is told.
    ...(amqp
      ? {
          amqp: row.amqp ?? null,
          content: row.content ?? null,
          enqueueSequenceNumber: row.enqueuesequencenumber ?? null,
          setAside: row.deferred ? 'deferred' : (row.scheduling && 'scheduled') || null,
        }
      : {}),
  };
}

function locked(rows, lockToken, at) {
  if (typeof lockToken !== 'string') throw lockLost();
  const row = rows.find((candidate) => candidate.locktoken === lockToken);
  if (!row || !(row.lockeduntil > at)) throw lockLost(); // NOSONAR: operand can be NaN or undefined, the negated test differs
  return row;
}

/**
 * A FIFO-per-entity queue bus over a DataStore. Every mutation is one incremental store transaction (journaled undo);
 * pass `{ nested: true }` to join a transaction the caller already runs (a sync step that must roll back with the write).
 */
export function createLocalMessageBus({
  store,
  clock = store?.clock,
  ids = store?.ids,
  retry = DEFAULT_RETRY,
  lockDurationMs = DEFAULT_LOCK_MS,
  id = 'local',
  topology = messagingTopology(),
} = {}) {
  if (!store || typeof store.transact !== 'function') throw new TypeError('createLocalMessageBus requires a DataStore');
  const now = () => +(clock?.now?.() ?? Date.now());
  const uuid = () => ids?.uuid?.() ?? randomUUID();
  const cancelled = new Set(); // recent cancelled sequence numbers, for a repeated request
  const policy = { ...DEFAULT_RETRY, ...retry };
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1)
    throw new TypeError('retry.maxAttempts must be a positive integer');
  const backoff = (deliveries) =>
    policy.backoffMs.length ? (policy.backoffMs[Math.min(deliveries, policy.backoffMs.length) - 1] ?? 0) : 0;
  const rowsOf = () => store.state.tables?.[QUEUE_MESSAGE_TABLE] ?? [];
  /** The spelling under which the bus keeps an entity: the declared one, and `/$deadletterqueue` in lower case. */
  const spelled = (entity) =>
    entity.toLowerCase().endsWith(DEAD_LETTER_SUFFIX)
      ? topology.nameOf(entity.slice(0, -DEAD_LETTER_SUFFIX.length)) + DEAD_LETTER_SUFFIX
      : topology.nameOf(entity);
  const spellings = new Map(); // asked for every row that a consumer passes over
  function nameOf(entity) {
    if (typeof entity !== 'string') return entity;
    if (!spellings.has(entity)) {
      if (spellings.size >= MAX_SPELLINGS) spellings.clear();
      spellings.set(entity, spelled(entity));
    }
    return spellings.get(entity);
  }
  // A row from before its queue was declared can have another spelling of the name. A spelling never changes the length.
  const belongs = (row, entity) =>
    row.entity === entity || (row.entity.length === entity.length && nameOf(row.entity) === entity);
  // The organization composes the table at startup (dataverse-organization.mjs INTERNAL_TABLES); this insert-only seed
  // inside each write covers a bus over a bare store and a replaced state.
  const seedTable = (mapping) => {
    store.state.mappings[mapping.logicalName] ??= structuredClone(mapping);
    store.state.tables[mapping.logicalName] ??= [];
    return store.state.tables[mapping.logicalName];
  };
  const seed = () => seedTable(QUEUE_MESSAGE_MAPPING);
  const sessions = createSessionLocks({ store, seedTable, uuid });
  const overrides = createRuleOverrides({ store, seedTable, uuid });
  // A dead-letter queue has no sessions of its own.
  const requiresSession = (entity) => topology.policyOf(entity)?.requiresSession === true;
  const sessionOf = (row) => row.broker?.sessionId ?? null;
  const announce = () => {
    for (const listener of listenersOf(store)) listener();
  };
  const write = (fn, nested) =>
    store.transact(
      () => {
        store.onCommit(announce);
        return fn(seed());
      },
      { incremental: true, nested },
    );
  // In order with the writes, but no commit.
  const read = (fn, nested) =>
    store.transact(fn, { nested, skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true });
  const lockMsOf = (entity) => topology.policyOf(entity)?.lockDurationMs ?? lockDurationMs;
  const indexOf = (rows, rowId) => rows.findIndex((row) => row[ID] === rowId);
  // ponytail: every operation scans the table (O(messages)); index by entity if queues grow past a few thousand rows.
  const ordered = (rows, entity) =>
    rows.filter((row) => belongs(row, entity)).sort((a, b) => a.sequencenumber - b.sequencenumber);
  // The counter starts at the highest number the entity's messages hold when no counter row exists yet.
  function nextSequenceNumber(rows, entity) {
    const counters = seedTable(QUEUE_SEQUENCE_MAPPING),
      index = counters.findIndex((row) => row.entity === entity);
    if (index < 0) {
      const highest = rows
        .filter((row) => row.entity === entity || row.entity === entity + DEAD_LETTER_SUFFIX)
        .reduce((max, row) => Math.max(max, row.sequencenumber), 0);
      store.insertRow(QUEUE_SEQUENCE_TABLE, counters, { [SEQUENCE_ID]: uuid(), entity, sequencenumber: highest + 1 });
      return highest + 1;
    }
    const sequencenumber = counters[index].sequencenumber + 1;
    store.mutateRow(QUEUE_SEQUENCE_TABLE, counters, index, { sequencenumber });
    return sequencenumber;
  }

  function moveToDeadLetter(rows, row, reason, description, explicit = false) {
    const index = indexOf(rows, row[ID]);
    if (!policy.deadLetter && !explicit) return store.removeRow(QUEUE_MESSAGE_TABLE, rows, index);
    store.mutateRow(QUEUE_MESSAGE_TABLE, rows, index, {
      entity: row.entity + DEAD_LETTER_SUFFIX,
      locktoken: null,
      lockeduntil: null,
      visibleat: 0,
      deadletterreason: reason ?? 'DeadLettered',
      deadletterdescription: description ?? null,
      ...(row.deferred ? { deferred: false } : {}), // the dead-letter queue delivers it like any other message
    });
  }
  const expire = (rows, row) =>
    topology.policyOf(row.entity)?.deadLetterOnExpiration
      ? moveToDeadLetter(rows, row, 'TTLExpiredException', 'The message expired and was dead lettered.', true)
      : store.removeRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]));
  // A released delivery (abandon or lock expiry) dead-letters once maxAttempts deliveries were made; otherwise it returns
  // to the queue after the backoff for that attempt. Dead-letter queues never dead-letter again.
  function release(rows, row, at, reason) {
    const declared = topology.policyOf(row.entity),
      limit = declared?.maxDeliveryCount ?? policy.maxAttempts;
    if (!row.entity.endsWith(DEAD_LETTER_SUFFIX) && row.deliverycount >= limit)
      return moveToDeadLetter(
        rows,
        row,
        'MaxDeliveryCountExceeded',
        declared
          ? `Message could not be consumed after ${limit} delivery attempts.`
          : (reason ?? `Delivery count ${row.deliverycount} reached maxAttempts ${limit}`),
      );
    store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), {
      locktoken: null,
      lockeduntil: null,
      visibleat: at + (declared ? 0 : backoff(row.deliverycount)), // Service Bus has no redelivery backoff
    });
  }
  // A declared topic keeps only scheduled messages; anything else is copied into the matching subscriptions at once.
  function publish(rows, entity, input) {
    if (requiresSession(entity) && !input.broker.sessionId) throw new DataError(NO_SESSION_ID, 400, 'InvalidOperation');
    const topic = topology.topics.get(entity);
    if (!topic || input.scheduled > now()) return enqueue(rows, entity, input);
    const message = {
      ...input,
      messageId: input.messageId ?? uuid(),
      enqueueSequenceNumber: nextSequenceNumber(rows, entity),
      enqueuedAt: now(),
    };
    const copies = topic.subscriptions.flatMap(({ entity: subscription, rules }) =>
      deliver(rows, subscription, copiesFor(overrides.rulesOf(subscription, rules), message)),
    );
    return {
      ...(copies[0] ?? view(messageRow(entity, message, stampMs(store, clock ?? systemClock)), now(), { lock: false })),
      entity,
      sequenceNumber: message.enqueueSequenceNumber,
      duplicate: copies.length > 0 && copies.every((copy) => copy.duplicate),
      subscriptions: copies.map((copy) => copy.entity),
    };
  }
  // Rules with an action give a subscription several copies of one message: only the first one can be a duplicate.
  function deliver(rows, entity, copies) {
    const stored = [];
    for (const { message, error } of copies) {
      if (stored[0]?.duplicate) break;
      let deadLetter = null;
      if (error) deadLetter = { reason: 'FilterEvaluationException', description: error };
      else if (requiresSession(entity) && !message.broker.sessionId) deadLetter = SESSION_ID_IS_NULL;
      stored.push(enqueue(rows, entity, stored.length ? { ...message, dedupe: false } : message, deadLetter));
    }
    return stored;
  }
  // Moves the topic's messages that are due (scheduled ones, or those sent before the topic was declared) to its subscriptions.
  function promote(rows, entity, at) {
    const name = topology.policyOf(entity)?.topic;
    if (!name) return;
    for (const row of ordered(rows, name)) {
      if (row.visibleat > at || row.locktoken != null) continue;
      store.removeRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]));
      publish(rows, name, {
        value: row.body,
        properties: row.properties,
        messageId: row.messageid,
        scheduled: row.scheduledat,
        broker: row.broker,
        timeToLiveMs: row.expiresat == null ? null : row.expiresat - (row.scheduledat ?? at),
        amqp: row.amqp ?? null,
        content: row.content ?? null,
        wasScheduled: row.scheduling != null,
        dedupe: false, // checked when the topic took the message
      });
    }
  }
  const messageRow = (entity, input, at, sequencenumber = 0) => ({
    [ID]: uuid(),
    entity,
    messageid: input.messageId,
    broker: input.broker,
    body: input.value,
    properties: input.properties,
    sequencenumber,
    enqueuedon: iso(at),
    scheduledat: input.scheduled,
    visibleat: input.scheduled ?? Math.min(at, now()),
    deliverycount: 0,
    locktoken: null,
    lockeduntil: null,
    ...(input.amqp == null ? {} : { amqp: input.amqp }),
    ...(input.content == null ? {} : { content: input.content }),
    ...(input.enqueueSequenceNumber == null ? {} : { enqueuesequencenumber: input.enqueueSequenceNumber }),
    // 'waiting' until a scheduled message is due, then 'done'.
    ...(input.scheduled > now() || input.wasScheduled ? { scheduling: input.wasScheduled ? 'done' : 'waiting' } : {}),
    ...(input.timeToLiveMs == null ? {} : { expiresat: (input.scheduled ?? now()) + input.timeToLiveMs }),
  });
  function enqueue(rows, entity, input, deadLetter = null) {
    // The send time, held across a small backward step of the wall clock (runtime-clock.mjs stampMs). Visibility is
    // compared with the clock itself, so a held stamp never delays a message.
    const at = stampMs(store, clock ?? systemClock),
      key = input.messageId ?? uuid();
    const existing =
      input.dedupe &&
      rows.find((row) => row.messageid === key && (belongs(row, entity) || belongs(row, entity + DEAD_LETTER_SUFFIX)));
    if (existing) return { ...view(existing, at, { lock: false }), duplicate: true };
    const row = messageRow(entity, { ...input, messageId: key }, at, nextSequenceNumber(rows, entity));
    if (deadLetter)
      Object.assign(row, {
        entity: entity + DEAD_LETTER_SUFFIX,
        deadletterreason: deadLetter.reason,
        deadletterdescription: deadLetter.description,
      });
    store.insertRow(QUEUE_MESSAGE_TABLE, rows, row);
    return { ...view(row, at, { lock: false }), duplicate: false };
  }
  // Gives rows with another spelling the declared one, and numbers of the declared entity.
  function adopt(rows, entity) {
    for (const name of [entity, entity + DEAD_LETTER_SUFFIX]) {
      const strays = rows.filter((row) => row.entity !== name && belongs(row, name));
      for (const row of strays.sort((a, b) => a.sequencenumber - b.sequencenumber))
        store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), {
          entity: name,
          sequencenumber: nextSequenceNumber(rows, entity),
        });
    }
  }
  // What time alone changes: expired messages leave, expired locks are released, and a scheduled message that is due joins
  // the queue under a new sequence number, as Service Bus activates it.
  function sweep(rows, entity, at) {
    adopt(rows, entity);
    promote(rows, entity, at);
    const waiting = ordered(rows, entity);
    // One expired message takes the other messages of its session with it, as Service Bus documents.
    const gone = new Set(
      requiresSession(entity) ? waiting.filter((row) => expired(row, at)).map((row) => sessionOf(row)) : [],
    );
    for (const row of waiting) {
      if (expired(row, at) || (row.locktoken == null && gone.has(sessionOf(row)))) expire(rows, row);
      else if (row.locktoken != null && row.lockeduntil <= at) release(rows, row, at, 'Lock expired');
      else if (row.scheduling === 'waiting' && row.visibleat <= at)
        store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), {
          scheduling: 'done',
          sequencenumber: nextSequenceNumber(rows, entity),
        });
    }
  }
  // A dead-letter queue is filled by its own queue's sweep.
  const isDue = (row, at) => row.locktoken == null && !row.deferred && row.visibleat <= at;
  function dueRows(rows, entity, at, sessionId = null) {
    sweep(rows, mainEntity(entity), at);
    return ordered(rows, entity).filter(
      (row) => isDue(row, at) && (sessionId === null || sessionOf(row) === sessionId),
    );
  }
  /** The session whose lock covers a receive on the entity, or null where it needs none. */
  function sessionFor(entity, lockToken, at) {
    if (lockToken == null) {
      if (requiresSession(entity)) throw new DataError(SESSION_REQUIRED, 400, 'InvalidOperation');
      return null;
    }
    return sessions.locked(lockToken, at);
  }
  // The next session that a receiver without a session id gets: the one with the oldest message that nobody holds.
  function openSession(rows, entity, at) {
    const held = sessions.heldIds(entity, at);
    const next = ordered(rows, entity).find((row) => isDue(row, at) && !held.has(sessionOf(row)));
    return next ? sessionOf(next) : null;
  }
  // The messages that the holder of a session has locked.
  const heldRows = (rows, session, at) =>
    ordered(rows, session.entity).filter(
      (row) => row.locktoken != null && row.lockeduntil > at && sessionOf(row) === session.sessionid,
    );
  function take(rows, row, at, { mode, amqp, session = null }) {
    const index = indexOf(rows, row[ID]);
    const values = { deliverycount: row.deliverycount + 1 };
    if (mode === 'receiveAndDelete') {
      store.removeRow(QUEUE_MESSAGE_TABLE, rows, index);
      return view({ ...row, ...values }, at, { lock: false, amqp });
    }
    Object.assign(values, { locktoken: uuid(), lockeduntil: session?.lockeduntil ?? at + lockMsOf(row.entity) });
    store.mutateRow(QUEUE_MESSAGE_TABLE, rows, index, values);
    return view(rows[index], at, { amqp });
  }
  // Whether a sweep of the entity would change this row now.
  const sweepable = (row, at) => (row.locktoken == null ? expired(row, at) : row.lockeduntil <= at);
  // Whether a receive on the entity would change anything now: ready(), or a message that has expired while it was deferred
  // or delayed. Reads only.
  function receivable(entity, sessionId) {
    const at = now(),
      main = mainEntity(entity);
    return bus.ready(entity, { sessionId }) || rowsOf().some((row) => belongs(row, main) && sweepable(row, at));
  }
  // Only a receive that changes something is a commit: a waiting one looks many times. While a transaction is queued or
  // running the answer can still change, so the look takes its place behind it.
  const finds = (entity, nested, sessionId = null) =>
    store.transactionPending() ? read(() => receivable(entity, sessionId), nested) : receivable(entity, sessionId);
  // amend(row) returns column values a settlement changes with it (an AMQP client's propertiesToModify).
  function amended(rows, row, amend) {
    if (!amend) return row;
    const index = indexOf(rows, row[ID]);
    store.mutateRow(QUEUE_MESSAGE_TABLE, rows, index, amend(row));
    return rows[index];
  }
  function declaredRulesOf(entity) {
    const topic = topology.topics.get(topology.policyOf(entity)?.topic);
    const subscription = topic?.subscriptions.find((item) => item.entity === entity);
    if (!subscription) throw new DataError('Only a subscription of a topic has rules.', 400, 'InvalidOperation');
    return subscription.rules;
  }
  const bus = {
    id,
    descriptor: localMessageBusDescriptor,
    retry: policy,
    topology,
    nameOf,
    /** Runs fn() after every commit of a message through any local bus of this store; returns the function that stops it. */
    onChange(fn) {
      listenersOf(store).add(fn);
      return () => listenersOf(store).delete(fn);
    },
    /** True when a receive on the entity, or on one session of it, would deliver, release or drop a message now. Reads only. */
    ready(name, { sessionId = null } = {}) {
      const at = now(),
        entity = nameOf(name),
        main = mainEntity(entity),
        topic = topology.policyOf(main)?.topic;
      const due = (row, owner) => {
        if (main !== entity && owner === main) return sweepable(row, at);
        // Also for a dead-letter queue: a message that comes due and has expired goes from the topic straight into it.
        if (owner !== entity) return owner === topic && row.locktoken == null && row.visibleat <= at;
        if (sessionId !== null && sessionOf(row) !== sessionId) return false;
        return row.locktoken == null ? isDue(row, at) : row.lockeduntil <= at;
      };
      // Every waiting consumer passes over every row, and neighbours mostly share an entity: a name is looked up once.
      let last,
        owner,
        concerned = false;
      for (const row of rowsOf()) {
        if (row.entity !== last) {
          last = row.entity;
          owner = nameOf(last);
          concerned = owner === entity || owner === main || owner === topic;
        }
        if (concerned && due(row, owner)) return true;
      }
      return false;
    },
    /** The names of the entities that hold a message or have numbered one. */
    entities() {
      const names = [...rowsOf(), ...(store.state.tables?.[QUEUE_SEQUENCE_TABLE] ?? [])].map(({ entity }) =>
        mainEntity(nameOf(entity)),
      );
      return [...new Set(names)];
    },
    async send(name, body, { nested = false, ...options } = {}) {
      const entity = nameOf(name);
      const input = messageInput(entity, body, options);
      return write((rows) => publish(rows, entity, input), nested);
    },
    /** Sends [{ body, ...options }] in one transaction: every message is stored, or none. */
    sendBatch(name, messages, { nested = false } = {}) {
      const entity = nameOf(name);
      const inputs = messages.map(({ body, ...options }) => messageInput(entity, body, options));
      return write((rows) => inputs.map((input) => publish(rows, entity, input)), nested);
    },
    // A synchronous SDK callback must see any failure before it returns to the CLR. Only the enclosing
    // organization transaction may own this write. The regular async send() owns all other writes.
    sendInTransaction(name, body, options = {}) {
      const entity = nameOf(name);
      if (!store.inTransaction())
        throw new DataError('A local SDK post requires an active store transaction.', 501, 'LocalPluginSdkUnsupported');
      const input = messageInput(entity, body, options);
      store.onCommit(announce);
      return publish(seed(), entity, input);
    },
    /** Applies what time alone changes on the entity, so a peek that follows shows it. */
    refresh: (entity) => write((rows) => sweep(rows, mainEntity(nameOf(entity)), now())),
    async receive(
      name,
      { mode = 'peekLock', maxMessages = 1, waitMs = 0, nested = false, amqp = false, session = null } = {},
    ) {
      const entity = nameOf(name);
      receiveInput(entity, mode, maxMessages);
      const sessionId = sessionFor(entity, session, now())?.sessionid ?? null;
      // A nested receive shares the caller's transaction, so no other writer can send while it polls: the wait could only time out.
      if (nested && (Number(waitMs) || 0) > 0)
        throw new DataError('waitMs cannot be combined with nested', 400, 'InvalidRequest');
      const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
      for (;;) {
        const received = (await finds(entity, nested, sessionId))
          ? await write((rows) => {
              const at = now(),
                held = sessionFor(entity, session, at);
              return dueRows(rows, entity, at, sessionId)
                .slice(0, maxMessages)
                .map((row) => take(rows, row, at, { mode, amqp, session: held }));
            }, nested)
          : [];
        // ponytail: a waiting receive polls every 20 ms of real time; add send-side wake-ups if receivers wait on hot paths.
        if (received.length || Date.now() >= deadline) return received;
        await new Promise((resolve) => setTimeout(resolve, Math.min(20, deadline - Date.now())));
      }
    },
    complete(lockToken, { nested = false } = {}) {
      return write((rows) => {
        const row = locked(rows, lockToken, now());
        store.removeRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]));
        return true;
      }, nested);
    },
    abandon(lockToken, { reason, amend, nested = false } = {}) {
      return write((rows) => {
        const at = now();
        release(rows, amended(rows, locked(rows, lockToken, at), amend), at, reason);
        return true;
      }, nested);
    },
    deadLetter(lockToken, { reason, description, amend, nested = false } = {}) {
      return write((rows) => {
        const row = locked(rows, lockToken, now());
        if (row.entity.endsWith(DEAD_LETTER_SUFFIX))
          throw new DataError('A dead-lettered message cannot be dead-lettered again', 400, 'InvalidOperation');
        // an explicit dead-letter always lands in the sub-queue
        moveToDeadLetter(rows, amended(rows, row, amend), reason, description, true);
        return true;
      }, nested);
    },
    /** Sets a locked message aside: only receiveDeferred with its sequence number returns it. */
    defer(lockToken, { amend, nested = false } = {}) {
      return write((rows) => {
        const row = amended(rows, locked(rows, lockToken, now()), amend);
        const values = { deferred: true, locktoken: null, lockeduntil: null };
        store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), values);
        return true;
      }, nested);
    },
    /** The deferred messages with these sequence numbers; an unknown or locked one fails MessageNotFound (404). */
    receiveDeferred(name, sequenceNumbers, { mode = 'peekLock', nested = false, amqp = false, session = null } = {}) {
      const entity = nameOf(name);
      entityName(entity, { deadLetter: true });
      return write((rows) => {
        const at = now(),
          held = sessionFor(entity, session, at),
          wanted = new Set(sequenceNumbers);
        const found = ordered(rows, entity).filter(
          (row) =>
            (held === null || sessionOf(row) === held.sessionid) &&
            row.deferred &&
            (row.lockeduntil ?? 0) <= at &&
            wanted.has(row.sequencenumber),
        );
        if (found.length !== wanted.size)
          throw new DataError('No deferred message has the requested sequence number.', 404, 'MessageNotFound');
        return found.map((row) => take(rows, row, at, { mode, amqp, session: held }));
      }, nested);
    },
    /** Extends a lock by the entity's lock duration and returns its new end (ISO text). */
    renewLock(lockToken, { nested = false } = {}) {
      return write((rows) => {
        const at = now(),
          row = locked(rows, lockToken, at),
          lockeduntil = at + lockMsOf(row.entity);
        if (requiresSession(row.entity))
          throw new DataError('The message is locked with its session. Renew the session.', 400, 'InvalidOperation');
        store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), { lockeduntil });
        return iso(lockeduntil);
      }, nested);
    },
    /**
     * Locks a session of an entity that requires them → { sessionId, lockToken, lockedUntil }, or null when no session waits.
     * Without a sessionId it is the session with the oldest message; a named one can be empty. lockToken is the `session`
     * option of receive and receiveDeferred.
     */
    async acceptSession(name, { sessionId = null } = {}) {
      const entity = nameOf(name);
      entityName(entity, { deadLetter: true });
      if (!requiresSession(entity)) throw new DataError(NO_SESSIONS, 400, 'InvalidOperation');
      if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length > MAX_SESSION_ID))
        throw new DataError(`sessionId must be at most ${MAX_SESSION_ID} characters`, 400, 'InvalidRequest');
      // A waiting receiver looks many times: only a look that finds something is a commit.
      const topic = topology.policyOf(entity).topic;
      const waits = () => {
        const at = now(),
          rows = rowsOf();
        if (openSession(rows, entity, at) !== null) return true;
        return rows.some(
          (row) =>
            (belongs(row, entity) && sweepable(row, at)) || (topic && belongs(row, topic) && row.visibleat <= at),
        );
      };
      if (sessionId === null && !waits()) return null;
      return write((rows) => {
        const at = now();
        sweep(rows, entity, at);
        const wanted = sessionId ?? openSession(rows, entity, at);
        if (wanted === null) return null;
        if (sessions.heldIds(entity, at).has(wanted))
          throw new DataError('The requested session is locked by another receiver.', 410, 'SessionCannotBeLocked');
        const lock = sessions.lock(entity, wanted, at, at + lockMsOf(entity));
        return { ...lock, lockedUntil: iso(lock.lockedUntil) };
      });
    },
    /** Whether a session lock still holds. Reads only. */
    holdsSession: (lockToken) => sessions.held(lockToken, now()) !== null,
    /** Extends the lock of a session and of the messages received with it; returns its new end (ISO text). */
    renewSession(lockToken) {
      return write((rows) => {
        const at = now(),
          session = sessions.locked(lockToken, at),
          lockeduntil = at + lockMsOf(session.entity);
        for (const row of heldRows(rows, session, at))
          store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), { lockeduntil });
        sessions.extend(session, lockeduntil);
        return iso(lockeduntil);
      });
    },
    /** Gives a session back. Messages that were not settled do not count as delivered. False when the lock was gone. */
    releaseSession(lockToken) {
      return write((rows) => {
        const at = now(),
          session = sessions.held(lockToken, at);
        if (!session) return false;
        for (const row of heldRows(rows, session, at))
          store.mutateRow(QUEUE_MESSAGE_TABLE, rows, indexOf(rows, row[ID]), {
            locktoken: null,
            lockeduntil: null,
            deliverycount: Math.max(0, row.deliverycount - 1),
          });
        sessions.unlock(session);
        return true;
      });
    },
    /** The state of a locked session as base64, or null. */
    sessionState: (lockToken) => sessions.locked(lockToken, now()).state,
    setSessionState: (lockToken, state) =>
      write(() => {
        const at = now();
        sessions.setState(sessions.locked(lockToken, at), state, at);
      }),
    /** The ids of the sessions with an active message or a state; with updatedAfter (ms), those whose state is newer. */
    sessionIds(name, { updatedAfter = null } = {}) {
      const entity = nameOf(name),
        at = now();
      if (!requiresSession(entity)) throw new DataError(NO_SESSIONS, 400, 'InvalidOperation');
      const stated = sessions
        .withState(entity)
        .filter(({ updatedAt }) => updatedAfter === null || updatedAt > updatedAfter)
        .map(({ sessionId }) => sessionId);
      const active = (row) => !row.deferred && row.visibleat <= at && !expired(row, at);
      const messages = updatedAfter === null ? ordered(rowsOf(), entity).filter(active).map(sessionOf) : [];
      return [...new Set([...messages, ...stated])].sort((a, b) => (a < b ? -1 : 1));
    },
    /** The rules of a topic subscription (service-bus-rules.mjs). */
    rules: (name) => overrides.rulesOf(nameOf(name), declaredRulesOf(nameOf(name))),
    /** Replaces a subscription's rules by change(rules). */
    changeRules(name, change) {
      const entity = nameOf(name),
        declared = declaredRulesOf(entity);
      return write(() => overrides.save(entity, declared, change(overrides.rulesOf(entity, declared))));
    },
    /** Removes scheduled messages that are not due yet. */
    cancelScheduled(name, sequenceNumbers, { nested = false } = {}) {
      const entity = nameOf(name);
      entityName(entity);
      return write((rows) => {
        const at = now();
        for (const sequenceNumber of new Set(sequenceNumbers)) {
          const id = `${entity}/${sequenceNumber}`;
          const index = rows.findIndex(
            (row) => belongs(row, entity) && row.sequencenumber === sequenceNumber && row.visibleat > at,
          );
          // Cancelling twice succeeds. The rows come first: a reset state counts from 1 again.
          if (index < 0 && cancelled.has(id)) continue;
          if (index < 0)
            throw new DataError('No scheduled message has the requested sequence number.', 404, 'MessageNotFound');
          store.removeRow(QUEUE_MESSAGE_TABLE, rows, index);
          store.onCommit(() => {
            cancelled.add(id);
            if (cancelled.size > MAX_CANCELLED) cancelled.delete(cancelled.values().next().value);
          });
        }
        return true;
      }, nested);
    },
    /** fromSequenceNumber starts at a message; sessionId shows one session; amqp adds the bytes an AMQP client sent. */
    peek(name, { max = 10, fromSequenceNumber = 0, amqp = false, sessionId = null } = {}) {
      const entity = nameOf(name);
      entityName(entity, { deadLetter: true });
      const at = now();
      return cloneStateData(
        ordered(rowsOf(), entity)
          .filter(
            (row) =>
              row.sequencenumber >= fromSequenceNumber &&
              !expired(row, at) &&
              (sessionId === null || sessionOf(row) === sessionId),
          )
          .slice(0, Math.max(0, max))
          .map((row) => view(row, at, { lock: false, amqp })),
      );
    },
    stats(name) {
      const entity = nameOf(name);
      entityName(entity);
      const at = now(),
        counts = emptyMessageStats();
      for (const row of rowsOf())
        if ((belongs(row, entity) || belongs(row, entity + DEAD_LETTER_SUFFIX)) && !expired(row, at))
          tally(counts, countMessage(row, at));
      return counts;
    },
    statsByEntity(knownNames = []) {
      const at = now();
      const queues = new Map([...knownNames].map((entity) => [nameOf(entity), emptyMessageStats()]));
      for (const row of rowsOf()) {
        if (expired(row, at)) continue;
        const state = countMessage(row, at);
        const entity = mainEntity(nameOf(row.entity));
        if (!queues.has(entity)) queues.set(entity, emptyMessageStats());
        tally(queues.get(entity), state);
      }
      return queues;
    },
  };
  return bus;
}

// ---- Service Bus emulator: AMQP 1.0 transport (amqp-client.mjs)
const EMULATOR_SOURCES = Object.freeze([
  'https://learn.microsoft.com/azure/service-bus-messaging/overview-emulator',
  'https://learn.microsoft.com/azure/service-bus-messaging/test-locally-with-service-bus-emulator',
  'https://learn.microsoft.com/azure/service-bus-messaging/service-bus-emulator-whats-new',
  'https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-protocol-guide',
]);
const diagnostic = (code, message, severity = 'error') => ({ code, severity, message });
const EMULATOR_AMQP_PORT = 5672; // Service Bus emulator default AMQP port.
const EMULATOR_MAX_MESSAGE = 256 * 1024; // Emulator quota: message size 256 KB, not configurable.

const NOT_LOOPBACK = {
  code: 'SERVICEBUS_EMULATOR_NOT_LOOPBACK',
  message: 'The emulator endpoint must be localhost, 127.0.0.0/8 or ::1; other hosts are never contacted.',
};

/**
 * The one reading of an emulator connection string: { host, bracketed, keyName, key } or { error: { code, message } }.
 * Only Endpoint=sb://<loopback host> with UseDevelopmentEmulator=true is accepted; nothing is contacted here.
 */
function emulatorConnection(connectionString) {
  const refuse = (code, message) => ({ error: { code, message } });
  if (typeof connectionString !== 'string' || !connectionString.trim())
    return refuse(
      'SERVICEBUS_EMULATOR_CONNECTION_MISSING',
      'No emulator connection string was supplied (declare it as env:NAME).',
    );
  const parts = new Map();
  for (const part of connectionString.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) parts.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  if (String(parts.get('usedevelopmentemulator')).toLowerCase() !== 'true')
    return refuse(
      'SERVICEBUS_EMULATOR_NOT_DEVELOPMENT',
      'The connection string must contain UseDevelopmentEmulator=true; Paqvilo never contacts a cloud namespace.',
    );
  let host;
  try {
    const url = new URL(parts.get('endpoint'));
    if (url.protocol !== 'sb:') throw new Error('Expected an sb: emulator endpoint.');
    host = url.hostname;
  } catch {
    return refuse('SERVICEBUS_EMULATOR_ENDPOINT_INVALID', 'The connection string Endpoint must be sb://<host>.');
  }
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  if (!isLoopbackUrl(`http://${bracketed}/`)) return { error: NOT_LOOPBACK };
  return {
    host: bracketed.replace(/^\[|\]$/g, ''),
    bracketed,
    keyName: parts.get('sharedaccesskeyname') ?? '',
    key: parts.get('sharedaccesskey') ?? '',
  };
}

/**
 * Probe a Service Bus emulator's health endpoint on loopback. Never throws; the result never carries the connection string or its key.
 * timeoutMs, when given, is the caller's bound; by default the probe is ended by the idle window (requestBound).
 */
export async function serviceBusEmulatorPreflight({ connectionString, healthPort = 5300, timeoutMs } = {}) {
  const result = {
    name: 'message-bus:servicebus-emulator',
    kind: 'servicebus-emulator',
    level: 'behaviour',
    adapter: 'core-amqp',
    ready: false,
    reachable: false,
    endpoint: null,
    diagnostics: [],
  };
  const fail = (code, message) => {
    result.diagnostics.push(diagnostic(code, message));
    return result;
  };
  const target = emulatorConnection(connectionString);
  if (target.error && target.error.code !== 'SERVICEBUS_EMULATOR_NOT_LOOPBACK')
    return fail(target.error.code, target.error.message);
  if (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535)
    return fail('SERVICEBUS_EMULATOR_PORT_INVALID', 'healthPort must be an integer from 1 to 65535.');
  if (target.error) return fail(target.error.code, target.error.message);
  const probe = `http://${target.bracketed}:${healthPort}/health`;
  result.endpoint = `sb://${target.bracketed}`;
  const bound = requestBound(timeoutMs);
  try {
    const response = await loopbackFetch(probe, { method: 'GET', signal: bound.signal });
    await response.body?.cancel();
    result.reachable = true;
    result.ready = response.ok;
    if (!response.ok)
      result.diagnostics.push(
        diagnostic('SERVICEBUS_EMULATOR_UNHEALTHY', `The emulator health check answered ${response.status}.`),
      );
  } catch {
    result.diagnostics.push(
      diagnostic(
        'SERVICEBUS_EMULATOR_UNREACHABLE',
        `No emulator health endpoint answered on loopback port ${Number(healthPort)}.`,
      ),
    );
  } finally {
    bound.done();
  }
  return result;
}

export const serviceBusEmulatorDescriptor = Object.freeze({
  name: 'message-bus:servicebus-emulator',
  version: '1',
  kind: 'servicebus-emulator',
  level: 'behaviour',
  operations: Object.freeze(['send', 'receive', 'complete', 'abandon', 'deadLetter']),
  requires: Object.freeze(['external-process:servicebus-emulator', 'secret:connectionString']),
  principal: 'connection',
  stateOwner: 'external:servicebus-emulator',
  lifecycle: 'external-process',
  capabilities: Object.freeze({
    ordering: 'fifo-per-entity',
    redelivery: true,
    deadLetter: true,
    sessions: false,
    scheduled: true,
  }),
  fidelity: Object.freeze({
    notes: Object.freeze([
      'Core AMQP 1.0 client over plain TCP on loopback with SASL PLAIN (shared access key name and key); no dependency, no CBS.',
      'Queues, topics and subscriptions (<topic>/subscriptions/<name>) and their $deadletterqueue sub-queues; entities come from the emulator config.json.',
      'Peek-lock is an unsettled transfer settled by complete (accepted), abandon (modified, delivery-failed) or deadLetter (rejected); receive-and-delete is pre-settled.',
      'No peek, sessions, deferral, lock renewal or duplicate reporting: those are Service Bus request-response operations outside this client.',
      'nested: a send cannot join a store transaction; the message is sent when called and a rolled-back operation does not withdraw it.',
      'A synchronous service endpoint step sends inside its operation: awaited on HTTP-driven writes, and through the worker-thread synchronous I/O bridge (its own connection; the worker reads env:NAME) on a plug-in SDK call or a flow Dataverse action.',
      'Runs as Docker containers (emulator plus SQL Server Linux); Paqvilo never starts it.',
      'AMQP over TCP only: no AMQP WebSockets and no JMS.',
      'Partitioned entities are not supported; entities come from config.json at container start.',
      'Data and entities are lost when the container restarts; Paqvilo job rows stay authoritative.',
      'Health check at http://localhost:5300/health; connection strings carry UseDevelopmentEmulator=true.',
      'One namespace, 256 KB messages, 1 hour maximum message time to live.',
    ]),
    sources: EMULATOR_SOURCES,
  }),
  preflight: serviceBusEmulatorPreflight,
});

const jsonContentType = (value) => {
  const media = String(value ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return media === 'application/json' || media.endsWith('+json');
};
const stamp = (value) => (value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null);
// Assumed: Service Bus SDKs read the 16-byte delivery-tag as the lock token in .NET Guid byte order (first three groups little-endian).
function lockTokenOf(tag) {
  const raw = Buffer.from(tag ?? []);
  if (raw.length !== 16) return raw.toString('hex');
  const hex = (start, end, reverse) => {
    const part = Buffer.from(raw.subarray(start, end));
    return (reverse ? part.reverse() : part).toString('hex');
  };
  return `${hex(0, 4, true)}-${hex(4, 6, true)}-${hex(6, 8, true)}-${hex(8, 10)}-${hex(10, 16)}`;
}

/**
 * A bus over the Service Bus emulator (kind servicebus-emulator), the same send/receive/complete/abandon/deadLetter contract as
 * the local bus. settings: the validated providers.messaging entry ({ connectionString: 'env:NAME', amqpPort? }); entities: the
 * entity names configuration maps to this provider (preflight attaches a link to each). The connection string is read from env
 * when a connection opens; its key goes to SASL only and never into state, results or errors. One connection, opened lazily,
 * reopened after a failure; links are cached per entity. Every wait is bounded by timeoutMs.
 * lookup (default dns.promises.lookup) resolves the endpoint name for the loopback check; tests inject it.
 */
export function createServiceBusEmulatorBus({
  id = 'servicebus-emulator',
  settings = {},
  entities = [],
  env = process.env,
  timeoutMs = 5000,
  now = Date.now,
  lookup = dns.promises.lookup,
} = {}) {
  const variable = /^env:([A-Za-z_]\w*)$/.exec(settings.connectionString ?? '')?.[1];
  if (!variable) throw new TypeError('createServiceBusEmulatorBus requires settings.connectionString as env:NAME');
  const port = settings.amqpPort ?? EMULATOR_AMQP_PORT;
  const names = [...new Set(entities)];
  names.forEach((entity) => entityName(entity));
  const senders = new Map(),
    receivers = new Map(),
    locks = new Map();
  let session = null;

  function open(source, bound = {}) {
    const target = emulatorConnection(source?.[variable]);
    if (target.error) {
      const message =
        target.error.code === 'SERVICEBUS_EMULATOR_CONNECTION_MISSING'
          ? `Environment variable ${variable} is not set.`
          : `${target.error.message} (${variable})`;
      return Promise.reject(new ProviderError('Unavailable', message, { provider: id, diagnostic: target.error.code }));
    }
    return checkedHosts(target).then((hosts) => connectFirst(hosts, target, bound));
  }
  // The sockets go to the addresses that the loopback check accepts for the endpoint name, in lookup order, because a *.localhost
  // name may resolve to a routable address. Any other answer, or none, refuses the endpoint before a connection is attempted.
  async function checkedHosts(target) {
    const addresses = await loopbackAddresses(`http://${target.bracketed}/`, lookup).catch(() => []);
    if (addresses === null) return [target.host]; // localhost and IP literals skip the lookup and connect as written
    if (!addresses.length) {
      const { code, message } = NOT_LOOPBACK;
      throw new ProviderError('Unavailable', `${message} (${variable})`, { provider: id, diagnostic: code });
    }
    return addresses.map(({ address }) => address);
  }
  // Each host is tried in turn; the first connection that becomes usable is returned. When every attempt fails, the last failure
  // is rethrown. An aborted signal stops the attempts, because an already-aborted signal would never bound the next one.
  // bound: { timeoutMs, signal, onProgress } as connectAmqp takes them.
  async function connectFirst(hosts, target, bound) {
    let failure;
    for (const host of hosts) {
      try {
        return await connectAmqp({
          host,
          port,
          hostname: target.host,
          ...bound,
          provider: id,
          credentials: () => ({ user: target.keyName, password: target.key }),
        });
      } catch (error) {
        failure = error;
        if (bound.signal?.aborted) break;
      }
    }
    throw failure;
  }
  // The live connection, opened on first use and again after it failed (Service Bus has no link recovery: locks die with it).
  async function current() {
    const seen = session;
    if (seen) {
      const connection = await seen.catch(() => null);
      if (connection && !connection.failed) return connection;
      if (session !== seen) return current();
    }
    senders.clear();
    receivers.clear();
    locks.clear();
    session = open(env, { timeoutMs });
    session.catch(() => {});
    return session;
  }
  async function linkOf(cache, key, attach) {
    const connection = await current();
    let pending = cache.get(key);
    const existing = pending ? await pending.catch(() => null) : null;
    if (existing && !existing.failure) return { connection, link: existing };
    pending = attach(connection);
    cache.set(key, pending);
    try {
      return { connection, link: await pending };
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  }

  function view(entity, mode, connection, link, delivery) {
    const message = decodeMessage(delivery.payload);
    const annotations = message.annotations,
      { DeadLetterReason = null, DeadLetterErrorDescription = null, ...properties } = message.applicationProperties;
    const lockedUntil = annotations['x-opt-locked-until'] instanceof Date ? annotations['x-opt-locked-until'] : null;
    const lockToken = mode === 'peekLock' && !delivery.settled ? lockTokenOf(delivery.tag) : null;
    if (lockToken) locks.set(lockToken, { connection, link, deliveryId: delivery.deliveryId, lockedUntil, entity });
    // AMQP 1.0 properties in order: message-id, user-id, to, subject, reply-to, correlation-id, content-type, and after three
    // more group-id, group-sequence and reply-to-group-id.
    const [messageId, , to, label, replyTo, correlationId, contentType] = message.properties,
      [sessionId, , replyToSessionId] = message.properties.slice(10);
    let body = message.body;
    if (Buffer.isBuffer(body) && jsonContentType(contentType)) {
      try {
        body = parseExactJson(body.toString('utf8'), { allowFiniteDouble: true });
      } catch {
        /* kept as bytes */
      }
    }
    return {
      entity,
      messageId: messageId == null ? null : String(messageId),
      to,
      label,
      replyTo,
      correlationId: correlationId == null ? null : String(correlationId),
      contentType,
      sessionId,
      replyToSessionId,
      body,
      properties,
      sequenceNumber: annotations['x-opt-sequence-number'] ?? null,
      enqueuedTime: stamp(annotations['x-opt-enqueued-time']),
      scheduledEnqueueTime: stamp(annotations['x-opt-scheduled-enqueue-time']),
      // Header delivery-count counts earlier unsuccessful deliveries (messaging 3.2.1); the local bus counts this one too.
      deliveryCount: (Number(message.header[4]) || 0) + 1,
      lockToken,
      lockedUntil: lockToken ? stamp(lockedUntil) : null,
      state: emulatorMessageState(entity, lockToken),
      // Assumed: the emulator carries dead-letter reasons as the application properties DeadLetterReason/DeadLetterErrorDescription.
      deadLetterReason: DeadLetterReason,
      deadLetterDescription: DeadLetterErrorDescription,
    };
  }
  // A settlement goes on the link that received the message; a lock that is unknown, past x-opt-locked-until, or whose
  // link or connection has gone is lost (Service Bus has no link recovery).
  function settle(lockToken, state, check = () => {}) {
    const lock = typeof lockToken === 'string' ? locks.get(lockToken) : null;
    if (
      !lock ||
      lock.connection.failed ||
      lock.link.failure ||
      (lock.lockedUntil && lock.lockedUntil.getTime() <= now())
    ) {
      locks.delete(lockToken);
      throw lockLost();
    }
    check(lock);
    locks.delete(lockToken);
    lock.connection.settle(lock.link, lock.deliveryId, state);
    return true;
  }

  // A probe whose bound ended can still be closing its own connection: close() waits for each probe that has not settled.
  const probes = new Set();
  const track = (probe) => {
    const forget = () => probes.delete(settled);
    const settled = probe.then(forget, forget);
    probes.add(settled);
    return probe;
  };
  // Ready when a fresh connection opens (SASL PLAIN included) and a sender link attaches to every configured entity. env
  // overrides the environment for this probe only. Under a probe ({ signal, progress } from preflightProvider) the probe's idle
  // guard bounds every wait and each completed step calls progress(); a direct call is bounded by the shared idle window.
  async function probeEmulator({ env: source = env, signal, progress } = {}) {
    let connection = null;
    const idle = signal ? null : requestBound(undefined);
    const bound = { timeoutMs: null, signal: signal ?? idle.signal, onProgress: progress };
    try {
      connection = await open(source, bound);
      for (const entity of names) await connection.detach(await connection.attach({ role: 'sender', address: entity }));
      return { ready: true, reason: null };
    } catch (error) {
      return { ready: false, reason: error.message };
    } finally {
      try {
        await connection?.close();
      } finally {
        idle?.done();
      }
    }
  }

  return {
    id,
    descriptor: serviceBusEmulatorDescriptor,
    retry: null,
    entities: Object.freeze(names),
    // What the synchronous I/O bridge (sync-io-bridge.mjs 'amqp-send') needs to open its own connection: the env:NAME
    // reference, never the connection string. The worker reads the variable from the shared process environment.
    syncIo: Object.freeze({ id, connectionString: settings.connectionString, amqpPort: port }),
    /** Send to a queue or topic. scheduledEnqueueTime becomes the x-opt-scheduled-enqueue-time message annotation.
     * duplicate is null: Service Bus duplicate detection drops a duplicate silently, so the sender cannot tell. */
    async send(entity, body, options = {}) {
      const { value, properties, messageId = randomUUID(), scheduled, broker } = messageInput(entity, body, options);
      const { contentType = 'application/json' } = broker;
      const annotations = new Map(
        scheduled == null ? [] : [[sym('x-opt-scheduled-enqueue-time'), new Date(scheduled)]],
      );
      const payload = encodeMessage({
        annotations,
        properties: propertyList({ ...broker, messageId, contentType }),
        applicationProperties: properties,
        // An opaque connector ContentData string stays a string in an AMQP value section for non-JSON types.
        body: jsonContentType(contentType) ? Buffer.from(stringifyExactJson(value), 'utf8') : value,
      });
      if (payload.length > EMULATOR_MAX_MESSAGE)
        throw new ProviderError(
          'TooLarge',
          `The message for '${entity}' is ${payload.length} bytes; the emulator accepts at most 256 KB.`,
          { provider: id },
        );
      const { connection, link } = await linkOf(senders, entity, (c) => c.attach({ role: 'sender', address: entity }));
      await connection.transfer(link, payload);
      return {
        entity,
        messageId,
        ...broker,
        contentType,
        body: value,
        properties,
        sequenceNumber: null,
        enqueuedTime: null,
        scheduledEnqueueTime: scheduled == null ? null : new Date(scheduled).toISOString(),
        deliveryCount: 0,
        lockToken: null,
        lockedUntil: null,
        state: scheduled == null ? 'active' : 'scheduled',
        deadLetterReason: null,
        deadLetterDescription: null,
        duplicate: null,
      };
    },
    /** Receive from a queue, a subscription (<topic>/subscriptions/<name>) or a $deadletterqueue: up to maxMessages that arrive
     * within waitMs; with waitMs 0 the link is drained so only messages available now are returned. */
    async receive(entity, { mode = 'peekLock', maxMessages = 1, waitMs = 0 } = {}) {
      receiveInput(entity, mode, maxMessages);
      // Peek-lock deliveries are unsettled; receive-and-delete uses a pre-settled (snd-settle-mode settled) link.
      const { connection, link } = await linkOf(receivers, `${mode}:${entity}`, (c) =>
        c.attach({ role: 'receiver', address: entity, settled: mode === 'receiveAndDelete' }),
      );
      const deliveries = await connection.take(link, maxMessages, Math.max(0, Number(waitMs) || 0));
      return deliveries.map((delivery) => view(entity, mode, connection, link, delivery));
    },
    /** accepted: the message is removed. */
    async complete(lockToken) {
      return settle(lockToken, described(CODE.accepted, []));
    },
    /** modified with delivery-failed=true, undeliverable-here=false (messaging 3.4.5): the message is delivered again with a
     * higher delivery count. The Service Bus JMS mapping lists MODIFIED_FAILED as Abandon, which increases the delivery count,
     * while RELEASED only unlocks. The emulator's handling of modified is assumed (the Azure SDKs abandon this way). */
    async abandon(lockToken) {
      return settle(lockToken, described(CODE.modified, [true, false]));
    },
    /** rejected with the com.microsoft:dead-letter condition and the reason fields. */
    async deadLetter(lockToken, { reason, description } = {}) {
      // Assumed: the condition and info keys the emulator reads for an explicit dead-letter (the Service Bus SDKs send these).
      const info = new Map([
        [sym('DeadLetterReason'), reason ?? 'DeadLettered'],
        [sym('DeadLetterErrorDescription'), description ?? null],
      ]);
      return settle(
        lockToken,
        described(CODE.rejected, [
          described(CODE.error, [sym('com.microsoft:dead-letter'), description ?? null, info]),
        ]),
        (lock) => {
          if (lock.entity.endsWith(DEAD_LETTER_SUFFIX))
            throw new DataError('A dead-lettered message cannot be dead-lettered again', 400, 'InvalidOperation');
        },
      );
    },
    /** Readiness probe (probeEmulator); the returned promise is tracked until it settles. */
    preflight(context) {
      return track(probeEmulator(context));
    },
    async close() {
      await Promise.all(probes);
      const connection = await session?.catch(() => null);
      session = null;
      senders.clear();
      receivers.clear();
      locks.clear();
      await connection?.close();
    },
  };
}

/** The entities providers.messaging.endpoints maps to provider `providerId` (target `<providerId>/<entity>`). */
export function mappedEntities(settings, providerId) {
  return [
    ...new Set(
      Object.values(settings?.endpoints ?? {})
        .filter((target) => target.startsWith(`${providerId}/`))
        .map((target) => target.slice(providerId.length + 1)),
    ),
  ];
}

const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The `providers.messaging` contract lives in messaging-settings.mjs, so the config-load path validates it without this module.
export { messagingSettings };

/** Pack `messageProviders`: provider kinds mapping to factory functions. */
function validateMessageProviders(map) {
  if (!plainObject(map) || Object.values(map).some((factory) => typeof factory !== 'function'))
    throw new TypeError('messageProviders must map provider names to factory functions');
}
registerPackExport('messageProviders', { check: packCheck(validateMessageProviders) });
registerSettingParser('providers.messaging', messagingSettings);
