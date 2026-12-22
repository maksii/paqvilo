// Service Bus messages between their AMQP 1.0 form and a row of the local message bus. A row keeps the bytes an AMQP client
// sent, so another AMQP client receives the same typed properties and body; in-process readers (flows, web hooks) use the
// plain JSON fields derived from them.
// Annotations and state values: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-protocol-guide
import {
  CODE,
  decode,
  decodeMessage,
  described,
  Described,
  encode,
  encoded,
  int,
  rawItems,
  sym,
  uint,
  uuid,
} from './amqp-client.mjs';
import { parseExactJson, stringifyExactJson } from './exact-numeric.mjs';

const JSON_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i;
const SCHEDULED = 'x-opt-scheduled-enqueue-time';
// Annotations the broker owns: a client's value for one of these is never passed on.
const BROKER_ANNOTATIONS = new Set([
  SCHEDULED,
  'x-opt-enqueued-time',
  'x-opt-sequence-number',
  'x-opt-enqueue-sequence-number',
  'x-opt-locked-until',
  'x-opt-message-state',
  'x-opt-deadletter-source',
]);
const STATES = Object.freeze({ deferred: 1, scheduled: 2 }); // a receive does not change it; every other state is active (0)

const utf8 = new TextDecoder('utf-8', { fatal: true });
function textOf(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    return bytes.toString('base64');
  }
}
/** A decoded AMQP value as plain JSON: bytes as text (base64 when not UTF-8), dates as ISO text, 64-bit integers as text. */
function plain(value) {
  if (Buffer.isBuffer(value)) return textOf(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Described) return plain(value.value);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  return value;
}
const scalar = (value) => {
  const result = plain(value);
  return result && typeof result === 'object' ? JSON.stringify(result) : result;
};
const scalars = (map) => Object.fromEntries(Object.entries(map).map(([key, value]) => [key, scalar(value)]));

function jsonBody(body, contentType) {
  if (!Buffer.isBuffer(body)) return plain(body);
  const text = textOf(body);
  if (!JSON_TYPE.test(contentType ?? '')) return text;
  try {
    return parseExactJson(text, { allowFiniteDouble: true });
  } catch {
    return text;
  }
}

/** Body bytes that a sender knows → { body, content } for the bus: the value in-process readers see and the bytes themselves. */
export const contentFields = (bytes, contentType) => ({
  body: jsonBody(bytes, contentType),
  content: bytes.toString('base64'),
});
/** The body of a bus message (read with `amqp: true`) as the bytes an AMQP client receives, or null without a body. */
export function contentBytes(message) {
  const body = message.amqp ? decodeMessage(Buffer.from(message.amqp, 'base64')).body : message.body;
  if (Buffer.isBuffer(body)) return body;
  if (message.amqp) return body == null ? null : dataOf({ body: plain(body) });
  return body == null && message.content == null ? null : dataOf(message);
}

/** Bytes of a message from an AMQP client → a message for the bus's sendBatch. */
export function busMessage(payload) {
  const { header, annotations, properties, applicationProperties, body } = decodeMessage(payload);
  // properties, in order: message-id, user-id, to, subject, reply-to, correlation-id, content-type (messaging 3.2.4).
  const [messageId, , to, label, replyTo, correlationId, contentType] = properties.map((value) =>
    value == null ? undefined : String(plain(value)),
  );
  const scheduled = annotations[SCHEDULED];
  return {
    body: jsonBody(body, contentType) ?? null,
    messageId: messageId || undefined,
    to,
    label,
    replyTo,
    correlationId,
    contentType: contentType || undefined,
    properties: scalars(applicationProperties),
    scheduledEnqueueTime: scheduled instanceof Date ? scheduled : null,
    timeToLiveMs: header[2] ?? null,
    amqp: payload.toString('base64'),
  };
}

function sectionsOf(payload) {
  const sections = [];
  for (let at = 0; at < payload.length;) {
    const [section, next] = decode(payload, at);
    sections.push({ code: section.descriptor, raw: payload.subarray(at, next) });
    at = next;
  }
  return sections;
}
/** Raw map entries as [name, key bytes, value bytes]. */
export function rawEntries(map) {
  const items = map ? rawItems(map) : [];
  const entries = [];
  for (let index = 0; index + 1 < items.length; index += 2)
    entries.push([String(decode(items[index])[0]), items[index], items[index + 1]]);
  return entries;
}
const mapSection = (code, entries) =>
  encode(described(code, new Map(entries.map(([, key, value]) => [encoded(key), encoded(value)]))));
const mergeEntries = (current, changes) => {
  const names = new Set(changes.map(([name]) => name));
  return [...current.filter(([name]) => !names.has(name)), ...changes];
};

function withProperties(payload, changes) {
  const sections = sectionsOf(payload);
  const current = sections.find((section) => section.code === CODE.applicationProperties);
  const merged = mapSection(CODE.applicationProperties, mergeEntries(rawEntries(current?.raw), changes));
  // Application properties come after the annotations and properties sections and before the body (messaging 3.2).
  const isHead = ({ code }) => code < CODE.applicationProperties;
  const isBody = ({ code }) => code > CODE.applicationProperties;
  return Buffer.concat([
    ...sections.filter(isHead).map(({ raw }) => raw),
    merged,
    ...sections.filter(isBody).map(({ raw }) => raw),
  ]);
}
/** The row change that applies a settlement's propertiesToModify (raw map entries), for the bus option `amend`. */
export function amendProperties(entries) {
  if (!entries.length) return undefined;
  const values = scalars(Object.fromEntries(entries.map(([name, , value]) => [name, decode(value)[0]])));
  return (row) => ({
    properties: { ...row.properties, ...values },
    ...(row.amqp ? { amqp: withProperties(Buffer.from(row.amqp, 'base64'), entries).toString('base64') } : {}),
  });
}

// The body of a message sent in process: its own bytes where the sender gave them, else text as written or JSON.
function dataOf({ body, content }) {
  if (content != null) return Buffer.from(content, 'base64');
  if (body == null) return Buffer.alloc(0);
  return Buffer.from(typeof body === 'string' ? body : stringifyExactJson(body), 'utf8');
}
function encodeBusMessage(message) {
  return Buffer.concat(
    [
      described(CODE.properties, [
        message.messageId,
        null,
        message.to,
        message.label,
        message.replyTo,
        message.correlationId,
        message.contentType == null ? null : sym(message.contentType),
      ]),
      described(CODE.applicationProperties, message.properties ?? {}),
      described(CODE.data, dataOf(message)),
    ].map(encode),
  );
}

const entry = (name, value) => [name, encode(sym(name)), encode(value)];
export const textEntry = (name, value) => [name, encode(name), encode(value)];

function brokerAnnotations(message, wireTime) {
  const stamp = (text) => new Date(wireTime(Date.parse(text)));
  const entries = [
    entry('x-opt-enqueued-time', new Date(message.enqueuedTime)),
    entry('x-opt-sequence-number', BigInt(message.sequenceNumber)),
    entry('x-opt-message-state', int(STATES[message.setAside] ?? 0)),
  ];
  // The number the topic gave the message, on a subscription's copy.
  if (message.enqueueSequenceNumber != null)
    entries.push(entry('x-opt-enqueue-sequence-number', BigInt(message.enqueueSequenceNumber)));
  if (message.lockedUntil) entries.push(entry('x-opt-locked-until', stamp(message.lockedUntil)));
  if (message.scheduledEnqueueTime) entries.push(entry(SCHEDULED, stamp(message.scheduledEnqueueTime)));
  return entries;
}

/** A bus message (received or peeked with `amqp: true`) → the bytes an AMQP client receives. wireTime maps a bus time to the
 * client's clock; earlierDeliveries is the header's delivery-count. */
export function amqpMessage(message, { wireTime = (ms) => ms, earlierDeliveries = 0 } = {}) {
  const deadLetter = [
    ['DeadLetterReason', message.deadLetterReason],
    ['DeadLetterErrorDescription', message.deadLetterDescription],
  ].filter(([, value]) => value != null);
  let payload = message.amqp ? Buffer.from(message.amqp, 'base64') : encodeBusMessage(message);
  if (deadLetter.length)
    payload = withProperties(
      payload,
      deadLetter.map(([name, value]) => textEntry(name, value)),
    );
  const sections = sectionsOf(payload);
  const section = (code) => sections.find((item) => item.code === code)?.raw;
  const sentHeader = section(CODE.header) ? decode(section(CODE.header))[0].value : [];
  const annotations = rawEntries(section(CODE.messageAnnotations)).filter(([name]) => !BROKER_ANNOTATIONS.has(name));
  const timeToLive = sentHeader[2] == null ? null : uint(sentHeader[2]);
  return Buffer.concat([
    encode(described(CODE.header, [true, null, timeToLive, null, uint(Math.max(0, earlierDeliveries))])),
    ...(message.lockToken
      ? [mapSection(CODE.deliveryAnnotations, [entry('x-opt-lock-token', uuid(message.lockToken))])]
      : []),
    mapSection(CODE.messageAnnotations, [...annotations, ...brokerAnnotations(message, wireTime)]),
    ...sections.filter(({ code }) => code >= CODE.properties && code <= CODE.amqpValue).map(({ raw }) => raw),
  ]);
}
