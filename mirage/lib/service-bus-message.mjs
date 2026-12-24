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
  double,
  encode,
  encoded,
  int,
  rawItems,
  sym,
  uint,
  uuid,
} from './amqp-client.mjs';
import { parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { RuleEvaluationError } from './service-bus-sql.mjs';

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
// Where the properties section keeps a field: 1 is user-id, 7 to 9 and 11 are encoding, times and group-sequence (messaging 3.2.4).
const PROPERTY = Object.freeze({
  messageId: 0,
  to: 2,
  label: 3,
  replyTo: 4,
  correlationId: 5,
  contentType: 6,
  sessionId: 10,
  replyToSessionId: 12,
});
/** The properties section, as short as its last field allows. */
export const propertyList = (values) => {
  const list = [];
  for (const [name, index] of Object.entries(PROPERTY)) {
    if (values[name] == null) continue;
    while (list.length < index) list.push(null);
    list.push(name === 'contentType' ? sym(values[name]) : values[name]);
  }
  return list;
};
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
/** A decoded AMQP value as the bus keeps an application property. */
export const scalar = (value) => {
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
  const { messageId, to, label, replyTo, correlationId, contentType, sessionId, replyToSessionId } = Object.fromEntries(
    Object.entries(PROPERTY).map(([name, index]) => [
      name,
      properties[index] == null ? undefined : String(plain(properties[index])),
    ]),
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
    sessionId,
    replyToSessionId,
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

// changes: raw entries to set; without: the name of an entry to take out.
function withProperties(payload, changes, without) {
  const sections = sectionsOf(payload);
  const current = sections.find((section) => section.code === CODE.applicationProperties);
  const kept = rawEntries(current?.raw).filter(([name]) => name !== without);
  const merged = mapSection(CODE.applicationProperties, mergeEntries(kept, changes));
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

// --- Rules of a subscription read and change the message that the bus is about to store (messageInput of message-bus.mjs).
const REAL = new Set([0x72, 0x82]); // float and double
const DECIMAL = new Set([0x74, 0x84, 0x94]);
const DATE = 0x83,
  UUID = 0x98;
/** A value as an SQL expression counts with it: whole numbers as bigint, real ones as number, null as undefined. */
function sqlValue(value, code) {
  let known = value ?? undefined;
  if (known === undefined) return known;
  if (REAL.has(code) || DECIMAL.has(code)) known = Number(value);
  else if (Number.isSafeInteger(value)) known = BigInt(value);
  else if (!['number', 'bigint', 'boolean'].includes(typeof value) && !(value instanceof Date))
    known = String(scalar(value));
  return known;
}
const applicationEntries = ({ amqp }) =>
  rawEntries(sectionsOf(Buffer.from(amqp, 'base64')).find(({ code }) => code === CODE.applicationProperties)?.raw);
/** Application properties by lower-case name, with the type that the sender gave them where it is known. */
export function typedProperties(message) {
  const entries = message.amqp
    ? applicationEntries(message).map(([name, , raw]) => [name, sqlValue(decode(raw)[0], raw[0])])
    : Object.entries(message.properties).map(([name, value]) => [name, sqlValue(value)]);
  return new Map(entries.map(([name, value]) => [name.toLowerCase(), value]));
}
const dateOf = (ms) => (ms == null ? undefined : new Date(ms));
/** System properties by lower-case name, as far as they are known when a topic takes a message. */
export function systemProperties({ broker, messageId, scheduled, enqueueSequenceNumber, enqueuedAt }) {
  const text = (name) => broker[name] ?? undefined;
  return new Map(
    Object.entries({
      messageid: messageId,
      to: text('to'),
      label: text('label'),
      subject: text('label'),
      replyto: text('replyTo'),
      correlationid: text('correlationId'),
      contenttype: text('contentType'),
      sessionid: text('sessionId'),
      replytosessionid: text('replyToSessionId'),
      sequencenumber: BigInt(enqueueSequenceNumber),
      enqueuedsequencenumber: BigInt(enqueueSequenceNumber),
      enqueuedtimeutc: dateOf(enqueuedAt),
      scheduledenqueuetimeutc: dateOf(scheduled),
      deliverycount: 0n,
    }),
  );
}
const CHANGEABLE = new Map(
  [...Object.keys(PROPERTY), 'subject'].map((name) => [name.toLowerCase(), name === 'subject' ? 'label' : name]),
);

const omit = (values, key) => Object.fromEntries(Object.entries(values).filter(([name]) => name !== key));
/** The value and its bytes. Text for a date or GUID property takes that property's type. */
function assigned(value, current) {
  if (value === undefined) return [null, encode(null)];
  if (typeof value === 'number') return [Number.isFinite(value) ? value : null, encode(double(value))];
  if (typeof value === 'string' && current === DATE) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new RuleEvaluationError(`'${value.slice(0, 80)}' is not a date.`);
    return [date.toISOString(), encode(date)];
  }
  if (typeof value === 'string' && current === UUID) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
      throw new RuleEvaluationError(`'${value.slice(0, 80)}' is not a GUID.`);
    return [value.toLowerCase(), encode(uuid(value))];
  }
  if (typeof value === 'bigint')
    return [scalar(Number.isSafeInteger(Number(value)) ? Number(value) : value), encode(value)];
  return [scalar(value), encode(value)];
}
/** The message after one step of a rule's action: { name, value }, { name, remove } or { name, system, value }. */
export function changedMessage(message, { name, system, remove, value }) {
  if (system) return systemChange(message, name, value);
  const same = (key) => key.toLowerCase() === name.toLowerCase();
  const key = Object.keys(message.properties).find(same) ?? name;
  const payload = message.amqp && Buffer.from(message.amqp, 'base64');
  const rewritten = (changes, without) =>
    payload ? { amqp: withProperties(payload, changes, without).toString('base64') } : {};
  const others = omit(message.properties, key);
  if (remove) return { ...message, properties: others, ...rewritten([], key) };
  const type = payload && applicationEntries(message).find(([entry]) => entry === key)?.[2][0];
  const [plainValue, raw] = assigned(value, type);
  return { ...message, properties: { ...others, [key]: plainValue }, ...rewritten([[key, encode(key), raw]]) };
}
function systemChange(message, name, value) {
  if (name.toLowerCase() === 'scheduledenqueuetimeutc') return message; // the service ignores it on a subscription
  const field = CHANGEABLE.get(name.toLowerCase());
  if (!field) throw new RuleEvaluationError(`the property 'sys.${name}' cannot be changed.`);
  const text = value === undefined ? undefined : String(scalar(value));
  const others = omit(message.broker, field);
  const changed =
    field === 'messageId'
      ? { messageId: text ?? message.messageId }
      : { broker: text === undefined ? others : { ...others, [field]: text } };
  if (!message.amqp) return { ...message, ...changed };
  const raw = field === 'contentType' && text !== undefined ? sym(text) : (text ?? null);
  const amqp = withField(Buffer.from(message.amqp, 'base64'), PROPERTY[field], encode(raw));
  return { ...message, ...changed, amqp: amqp.toString('base64') };
}
/** Replaces one item of the properties section, which follows the header and the annotations. */
function withField(payload, index, raw) {
  const sections = sectionsOf(payload);
  const current = sections.find(({ code }) => code === CODE.properties);
  const items = current ? rawItems(current.raw).map((item) => encoded(item)) : [];
  while (items.length <= index) items.push(null);
  items[index] = encoded(raw);
  const part = (test) => sections.filter(({ code }) => test(code)).map(({ raw: bytes }) => bytes);
  return Buffer.concat([
    ...part((code) => code < CODE.properties),
    encode(described(CODE.properties, items)),
    ...part((code) => code > CODE.properties),
  ]);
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
      described(CODE.properties, propertyList(message)),
      described(CODE.applicationProperties, message.properties ?? {}),
      described(CODE.data, dataOf(message)),
    ].map((section) => encode(section)),
  );
}

/** A receiver reads the id that the broker gave a message whose sender set none; a client can need it to settle the message. */
function withMessageId(payload, messageId) {
  const properties = sectionsOf(payload).find(({ code }) => code === CODE.properties)?.raw;
  const [sent] = properties ? rawItems(properties) : [];
  return messageId == null || (sent && decode(sent)[0] !== null)
    ? payload
    : withField(payload, PROPERTY.messageId, encode(messageId));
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
  let payload = message.amqp
    ? withMessageId(Buffer.from(message.amqp, 'base64'), message.messageId)
    : encodeBusMessage(message);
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
