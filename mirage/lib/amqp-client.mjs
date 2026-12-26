// Minimal AMQP 1.0 client for the Azure Service Bus emulator: plain TCP on loopback, SASL PLAIN, one session. One encoder
// (encode), one decoder (decode), one frame writer (frame) and one connection state machine (connectAmqp); nothing beyond
// what the message bus needs: sender and receiver links, link credit and drain, transfers (multi-frame), dispositions,
// detach, close and idle-timeout keepalive. Every wait is bounded by timeoutMs. The shared access key is read once through
// credentials() while SASL runs and is never kept, logged or put into an error.
// Specification: OASIS AMQP 1.0 (ISO/IEC 19464)
//   types     http://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-types-v1.0-os.html (1.6 encodings)
//   transport http://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html (2.2 header, 2.3 frames,
//             2.4.5 idle timeout, 2.6.7 flow control, 2.7 performatives, 2.8.14-15 error and conditions)
//   messaging http://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-messaging-v1.0-os.html (3.2 sections, 3.4 outcomes, 3.5 terminus)
//   security  http://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-security-v1.0-os.html (5.2 SASL header, 5.3 SASL frames)
// Service Bus use of AMQP: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-protocol-guide
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { ProviderError } from './storage-provider.mjs';

// --- Types (types 1.6)
const TYPE = Symbol('amqp.type');
const typed = (type) => (value) => ({ [TYPE]: type, value });
/** Wrappers for values whose AMQP type a JS value cannot carry. */
const sym = typed('symbol'),
  uint = typed('uint'),
  ulong = typed('ulong'),
  ubyte = typed('ubyte'),
  ushort = typed('ushort'),
  int = typed('int'),
  double = typed('double'), // also for a whole number, which is a long otherwise
  uuid = typed('uuid'),
  // Items of one AMQP type (symbols, bigints, Dates or uuids), and bytes that are already an encoded value.
  array = typed('array'),
  encoded = typed('encoded');
export { sym, uint, ulong, ubyte, ushort, int, double, uuid, array, encoded };
/** A described value; descriptor is a numeric code (encoded as ulong) or a symbol name. */
export class Described {
  constructor(descriptor, value) {
    this.descriptor = descriptor;
    this.value = value;
  }
}
export const described = (descriptor, value) => new Described(descriptor, value);

const bytes = (...values) => Buffer.from(values);
function fixed(code, size, write) {
  const out = Buffer.alloc(1 + size);
  out[0] = code;
  write(out);
  return out;
}
function variable(small, large, body) {
  if (body.length <= 0xff) return Buffer.concat([bytes(small, body.length), body]);
  const head = Buffer.alloc(5);
  head[0] = large;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}
function compound(small, large, items, count = items.length) {
  const body = Buffer.concat(items);
  if (body.length + 1 <= 0xff && count <= 0xff) return Buffer.concat([bytes(small, body.length + 1, count), body]);
  const head = Buffer.alloc(9);
  head[0] = large;
  head.writeUInt32BE(body.length + 4, 1);
  head.writeUInt32BE(count, 5);
  return Buffer.concat([head, body]);
}
// Every element shares the first one's constructor byte, written once before them (types 1.6.24).
function encodeArray(items) {
  const elements = items.map(encode);
  const constructor = elements[0]?.[0] ?? 0x40;
  if (elements.some((element) => element[0] !== constructor)) throw new TypeError('AMQP array items differ in type');
  return compound(0xe0, 0xf0, [bytes(constructor), ...elements.map((element) => element.subarray(1))], items.length);
}
function encodeTyped(type, value) {
  switch (type) {
    case 'symbol':
      return variable(0xa3, 0xb3, Buffer.from(value, 'ascii'));
    case 'uint':
      if (value === 0) return bytes(0x43);
      if (value <= 0xff) return bytes(0x52, value);
      return fixed(0x70, 4, (b) => b.writeUInt32BE(value, 1));
    case 'ulong':
      if (value === 0) return bytes(0x44);
      if (value <= 0xff) return bytes(0x53, value);
      return fixed(0x80, 8, (b) => b.writeBigUInt64BE(BigInt(value), 1));
    case 'ubyte':
      return bytes(0x50, value);
    case 'ushort':
      return fixed(0x60, 2, (b) => b.writeUInt16BE(value, 1));
    case 'int':
      return fixed(0x71, 4, (b) => b.writeInt32BE(value, 1));
    case 'double':
      return fixed(0x82, 8, (b) => b.writeDoubleBE(value, 1));
    case 'uuid':
      return Buffer.concat([bytes(0x98), Buffer.from(value.replaceAll('-', ''), 'hex')]);
    case 'array':
      return encodeArray(value);
    case 'encoded':
      return value;
    default:
      throw new TypeError(`Unknown AMQP type ${type}`);
  }
}

function encodeNumber(value) {
  if (Number.isSafeInteger(value))
    return value >= -128 && value <= 127
      ? bytes(0x55, value & 0xff)
      : fixed(0x81, 8, (b) => b.writeBigInt64BE(BigInt(value), 1));
  return fixed(0x82, 8, (b) => b.writeDoubleBE(value, 1));
}

function encodeCollection(value) {
  if (Array.isArray(value)) return value.length ? compound(0xc0, 0xd0, value.map(encode)) : bytes(0x45);
  if (typeof value !== 'object') throw new TypeError(`Cannot encode ${typeof value} as AMQP`);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return compound(
    0xc1,
    0xd1,
    entries.flatMap(([key, item]) => [encode(key), encode(item)]),
  );
}

/** Encodes one value: null, boolean, string (str), Buffer (binary), Date (timestamp), safe integer (long), other number
 * (double), bigint (long), Array (list), Map or plain object (map), a typed wrapper (sym, uint, uuid, ...) or Described. */
export function encode(value) {
  if (value == null) return bytes(0x40);
  if (value === true) return bytes(0x41);
  if (value === false) return bytes(0x42);
  if (value instanceof Described)
    return Buffer.concat([
      bytes(0x00),
      encode(typeof value.descriptor === 'number' ? ulong(value.descriptor) : sym(value.descriptor)),
      encode(value.value),
    ]);
  if (value[TYPE]) return encodeTyped(value[TYPE], value.value);
  if (typeof value === 'string') return variable(0xa1, 0xb1, Buffer.from(value, 'utf8'));
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return variable(0xa0, 0xb0, Buffer.from(value));
  if (value instanceof Date) return fixed(0x83, 8, (b) => b.writeBigInt64BE(BigInt(value.getTime()), 1));
  if (typeof value === 'bigint') return fixed(0x81, 8, (b) => b.writeBigInt64BE(value, 1));
  if (typeof value === 'number') return encodeNumber(value);
  return encodeCollection(value);
}

const truncated = () => new RangeError('AMQP value is truncated');
const integer = (big) =>
  big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
const uuidText = (b) => b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');

// Bytes one array element occupies, for the constructors with a fixed width. Other non-zero-width constructors take at least one.
const ARRAY_ELEMENT_WIDTH = new Map([
  [0x50, 1],
  [0x51, 1],
  [0x52, 1],
  [0x53, 1],
  [0x54, 1],
  [0x55, 1],
  [0x56, 1],
  [0x60, 2],
  [0x61, 2],
  [0x70, 4],
  [0x71, 4],
  [0x72, 4],
  [0x73, 4],
  [0x74, 4],
  [0x80, 8],
  [0x81, 8],
  [0x82, 8],
  [0x83, 8],
  [0x84, 8],
  [0x94, 16],
  [0x98, 16],
]);
const ZERO_WIDTH_ELEMENTS = new Set([0x40, 0x41, 0x42, 0x43, 0x44, 0x45]);

/** Rejects an array count that its element bytes cannot cover, before any element is decoded. Zero-width elements carry
 * no bytes, so their count is bounded by the largest frame instead. */
function checkArrayCount(element, count, available) {
  if (ZERO_WIDTH_ELEMENTS.has(element)) {
    if (count > MAX_FRAME) throw new RangeError(`AMQP array count ${count} is beyond the frame limit`);
    return;
  }
  if (count * (ARRAY_ELEMENT_WIDTH.get(element) ?? 1) > available) {
    throw new RangeError('AMQP array elements exceed the declared size');
  }
}

function decodeCompound(code, b, at, need) {
  const wide = code === 0xd0 || code === 0xd1 || code === 0xf0,
    width = wide ? 4 : 1;
  need(2 * width);
  const size = wide ? b.readUInt32BE(at) : b[at],
    count = wide ? b.readUInt32BE(at + width) : b[at + width];
  const end = at + width + size;
  if (end > b.length) throw truncated();
  let cursor = at + 2 * width;
  const items = [];
  if (code === 0xe0 || code === 0xf0) {
    if (!count) return [[], end];
    const element = b[cursor++];
    if (element === 0x00) throw new TypeError('Described AMQP array elements are not supported');
    checkArrayCount(element, count, end - cursor);
    for (let index = 0; index < count; index += 1) {
      const [item, next] = decodeAs(element, b, cursor);
      items.push(item);
      cursor = next;
    }
    return [items, end];
  }
  if (count > end - cursor) throw truncated();
  for (let index = 0; index < count; index += 1) {
    const [item, next] = decode(b.subarray(0, end), cursor);
    items.push(item);
    cursor = next;
  }
  if (code === 0xc0 || code === 0xd0) return [items, end];
  const entries = [];
  for (let index = 0; index + 1 < items.length; index += 2) entries.push([String(items[index]), items[index + 1]]);
  return [Object.fromEntries(entries), end];
}

// Trailing coefficient bits, exponent bias and digits of decimal32, decimal64 and decimal128 by their size in bytes.
const DECIMALS = new Map([
  [4, { bits: 23n, bias: 101, digits: 7 }],
  [8, { bits: 53n, bias: 398, digits: 16 }],
  [16, { bits: 113n, bias: 6176, digits: 34 }],
]);
/**
 * The exact text of an IEEE 754 decimal with a binary integer coefficient, the encoding AMQP uses (types 1.6.13-1.6.15):
 * `12.50`, or `12e3` when the exponent is above zero, and `NaN`, `Infinity` or `-Infinity`.
 */
export function decimalText(bytes) {
  const { bits, bias, digits } = DECIMALS.get(bytes.length);
  const width = BigInt(bytes.length * 8);
  const raw = BigInt('0x' + bytes.toString('hex'));
  const field = (count, shift) => (raw >> shift) & ((1n << count) - 1n);
  const sign = field(1n, width - 1n) ? '-' : '';
  const special = field(5n, width - 6n);
  if (special === 31n) return 'NaN';
  if (special === 30n) return `${sign}Infinity`;
  // Two leading ones move the exponent two bits down and give the coefficient the prefix 100.
  const large = special >= 24n;
  const start = large ? bits - 2n : bits;
  const stored = large ? (4n << start) | field(start, 0n) : field(bits, 0n);
  const coefficient = String(stored).length > digits ? '0' : String(stored); // a larger one is not canonical and means zero
  const exponent = Number(field(width - 1n - bits, start)) - bias;
  if (exponent > 0) return `${sign}${coefficient}e${exponent}`;
  const padded = coefficient.padStart(1 - exponent, '0');
  const point = padded.length + exponent;
  return sign + padded.slice(0, point) + (exponent ? `.${padded.slice(point)}` : '');
}

/** Decodes the value at offset → [value, next offset]. Symbols decode to strings, maps to plain objects (keys as strings),
 * ulong/long to numbers (bigint beyond 2^53), decimals to their exact text, timestamps to Date, uuid to text, binary to
 * Buffer, arrays and lists to arrays. */
export function decode(buffer, offset = 0) {
  if (offset >= buffer.length) throw truncated();
  const code = buffer[offset];
  if (code !== 0x00) return decodeAs(code, buffer, offset + 1);
  const [descriptor, at] = decode(buffer, offset + 1);
  const [value, end] = decode(buffer, at);
  return [new Described(descriptor, value), end];
}
function decodeAs(code, b, at) {
  const need = (n) => {
    if (at + n > b.length) throw truncated();
  };
  switch (code) {
    case 0x40:
      return [null, at];
    case 0x41:
      return [true, at];
    case 0x42:
      return [false, at];
    case 0x43:
    case 0x44:
      return [0, at];
    case 0x56:
      need(1);
      return [b[at] !== 0, at + 1];
    case 0x50:
    case 0x52:
    case 0x53:
      need(1);
      return [b[at], at + 1];
    case 0x51:
    case 0x54:
    case 0x55:
      need(1);
      return [b.readInt8(at), at + 1];
    case 0x60:
      need(2);
      return [b.readUInt16BE(at), at + 2];
    case 0x61:
      need(2);
      return [b.readInt16BE(at), at + 2];
    case 0x70:
      need(4);
      return [b.readUInt32BE(at), at + 4];
    case 0x71:
      need(4);
      return [b.readInt32BE(at), at + 4];
    case 0x72:
      need(4);
      return [b.readFloatBE(at), at + 4];
    case 0x73:
      need(4);
      return [String.fromCodePoint(b.readUInt32BE(at)), at + 4];
    case 0x80:
      need(8);
      return [integer(b.readBigUInt64BE(at)), at + 8];
    case 0x81:
      need(8);
      return [integer(b.readBigInt64BE(at)), at + 8];
    case 0x82:
      need(8);
      return [b.readDoubleBE(at), at + 8];
    case 0x83:
      need(8);
      return [new Date(Number(b.readBigInt64BE(at))), at + 8];
    case 0x74:
    case 0x84:
    case 0x94: {
      const size = ARRAY_ELEMENT_WIDTH.get(code);
      need(size);
      return [decimalText(b.subarray(at, at + size)), at + size];
    }
    case 0x98:
      need(16);
      return [uuidText(b.subarray(at, at + 16)), at + 16];
    case 0xa0:
    case 0xa1:
    case 0xa3:
    case 0xb0:
    case 0xb1:
    case 0xb3: {
      const wide = code >= 0xb0;
      need(wide ? 4 : 1);
      const size = wide ? b.readUInt32BE(at) : b[at],
        start = at + (wide ? 4 : 1);
      if (start + size > b.length) throw truncated();
      const raw = b.subarray(start, start + size);
      let text;
      if ((code & 0x0f) === 0) text = Buffer.from(raw);
      else text = raw.toString((code & 0x0f) === 1 ? 'utf8' : 'ascii');
      return [text, start + size];
    }
    case 0x45:
      return [[], at];
    case 0xc0:
    case 0xc1:
    case 0xd0:
    case 0xd1:
    case 0xe0:
    case 0xf0:
      return decodeCompound(code, b, at, need);
    default:
      throw new TypeError(`Unsupported AMQP type code 0x${code.toString(16)}`);
  }
}

/** The encoded items of the list or map at offset (described or not): their AMQP types, which decode drops, stay intact. */
export function rawItems(buffer, offset = 0) {
  const start = buffer[offset] === 0x00 ? decode(buffer, offset + 1)[1] : offset;
  const code = buffer[start],
    end = decode(buffer, start)[1];
  if (code === 0x40 || code === 0x45) return [];
  const wide = code === 0xd0 || code === 0xd1;
  if (!wide && code !== 0xc0 && code !== 0xc1) throw new TypeError('Expected an AMQP list or map');
  const items = [];
  for (let at = start + (wide ? 9 : 3); at < end;) {
    const next = decode(buffer, at)[1];
    items.push(buffer.subarray(at, next));
    at = next;
  }
  return items;
}

// --- Frames (transport 2.2, 2.3; security 5.2)
export const AMQP_HEADER = Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 1, 0, 0]);
export const SASL_HEADER = Buffer.from([0x41, 0x4d, 0x51, 0x50, 3, 1, 0, 0]);
const EMPTY_FRAME = Buffer.from([0, 0, 0, 8, 2, 0, 0, 0]); // a heartbeat: an AMQP frame without a body (2.4.5)
/** Descriptor codes used here: performatives (2.7), error (2.8.14), outcomes (3.4), terminus (3.5; transactions 4.5.1), SASL (5.3), sections (3.2). */
export const CODE = Object.freeze({
  open: 0x10,
  begin: 0x11,
  attach: 0x12,
  flow: 0x13,
  transfer: 0x14,
  disposition: 0x15,
  detach: 0x16,
  end: 0x17,
  close: 0x18,
  error: 0x1d,
  accepted: 0x24,
  rejected: 0x25,
  released: 0x26,
  modified: 0x27,
  source: 0x28,
  target: 0x29,
  coordinator: 0x30,
  saslMechanisms: 0x40,
  saslInit: 0x41,
  saslOutcome: 0x44,
  header: 0x70,
  deliveryAnnotations: 0x71,
  messageAnnotations: 0x72,
  properties: 0x73,
  applicationProperties: 0x74,
  data: 0x75,
  amqpSequence: 0x76,
  amqpValue: 0x77,
});

/** The frame writer: type 0 (AMQP) or 1 (SASL), channel, a performative and an optional payload (transfer bytes). */
export function frame(type, channel, performative, payload = null) {
  const body = payload ? Buffer.concat([encode(performative), payload]) : encode(performative);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head[4] = 2;
  head[5] = type;
  head.writeUInt16BE(channel, 6);
  return Buffer.concat([head, body]);
}

/** Reads one complete frame from the front of buffer → { type, channel, performative, payload, size }, or null if incomplete. */
export function readFrame(buffer, maxSize) {
  if (buffer.length < 8) return null;
  const size = buffer.readUInt32BE(0),
    doff = buffer[4];
  if (size < 8 || doff < 2 || doff * 4 > size || size > maxSize)
    throw new RangeError(`Malformed AMQP frame (size ${size})`);
  if (buffer.length < size) return null;
  const body = buffer.subarray(doff * 4, size);
  if (!body.length)
    return { type: buffer[5], channel: buffer.readUInt16BE(6), performative: null, payload: null, size };
  const [performative, next] = decode(body);
  return {
    type: buffer[5],
    channel: buffer.readUInt16BE(6),
    performative,
    raw: body.subarray(0, next),
    payload: body.subarray(next),
    size,
  };
}

// --- Messages (messaging 3.2)
/** Message bytes from its sections: header (list), annotations (Map with sym keys), properties (list), applicationProperties
 * (object) and body (a Buffer becomes a data section, anything else an amqp-value section). */
export function encodeMessage({
  header = null,
  annotations = null,
  properties = null,
  applicationProperties = null,
  body = null,
}) {
  const sections = [];
  if (header) sections.push(described(CODE.header, header));
  if (annotations?.size) sections.push(described(CODE.messageAnnotations, annotations));
  if (properties) sections.push(described(CODE.properties, properties));
  if (applicationProperties && Object.keys(applicationProperties).length)
    sections.push(described(CODE.applicationProperties, applicationProperties));
  sections.push(described(Buffer.isBuffer(body) ? CODE.data : CODE.amqpValue, body));
  return Buffer.concat(sections.map(encode));
}

/** Sections of message bytes → { header: [], annotations: {}, properties: [], applicationProperties: {}, body }. Several data
 * sections concatenate into one Buffer; delivery-annotations and footer are ignored. */
export function decodeMessage(payload) {
  const message = { header: [], annotations: {}, properties: [], applicationProperties: {}, body: null };
  const data = [];
  for (let at = 0; at < payload.length;) {
    const [section, next] = decode(payload, at);
    at = next;
    if (!(section instanceof Described)) throw new TypeError('An AMQP message section must be described');
    const value = section.value;
    if (section.descriptor === CODE.header) message.header = value ?? [];
    else if (section.descriptor === CODE.messageAnnotations) message.annotations = value ?? {};
    else if (section.descriptor === CODE.properties) message.properties = value ?? [];
    else if (section.descriptor === CODE.applicationProperties) message.applicationProperties = value ?? {};
    else if (section.descriptor === CODE.data) data.push(value);
    else if (section.descriptor === CODE.amqpValue || section.descriptor === CODE.amqpSequence) message.body = value;
  }
  if (data.length) message.body = Buffer.concat(data);
  return message;
}

// --- Errors (transport 2.8.15, messaging 3.4; Service Bus conditions)
const CONDITION_CODES = Object.freeze({
  'amqp:not-found': 'NotFound',
  'amqp:unauthorized-access': 'Unauthorized',
  'amqp:not-allowed': 'Unsupported',
  'amqp:not-implemented': 'Unsupported',
  'amqp:resource-limit-exceeded': 'Unavailable',
  'amqp:link:message-size-exceeded': 'TooLarge',
});
const SASL_OUTCOMES = Object.freeze(['ok', 'auth', 'sys', 'sys-perm', 'sys-temp']);
const unavailable = (message, diagnostic, provider) =>
  new ProviderError('Unavailable', message, { provider, diagnostic });
/** A ProviderError from an AMQP error (condition, description), with the condition as its diagnostic. */
function amqpError(error, provider = null, context = '') {
  const [condition = 'amqp:internal-error', description = null] = error instanceof Described ? (error.value ?? []) : [];
  const code = CONDITION_CODES[condition] ?? 'Unavailable';
  return new ProviderError(code, `${context}${description ?? 'The broker answered an error'} (${condition}).`, {
    provider,
    diagnostic: condition,
  });
}

// --- Connection state machine
const MAX_FRAME = 1 << 20; // our max-frame-size: 1 MiB covers the emulator's 256 KB messages in one frame
// Session windows: Service Bus imposes no session-level throttling windows.
// ponytail: the peer's incoming window is not enforced and ours is re-announced only with each flow; enforce both for a broker that throttles.
const WINDOW = 5000;

// How an answer that never came is named in its error: the caller's bound, or the probe that ended the wait.
const boundText = (timeoutMs) => (timeoutMs == null ? 'before the probe ended' : `within the ${timeoutMs} ms bound`);

/**
 * Opens a connection: TCP → SASL header → sasl-mechanisms → sasl-init PLAIN → sasl-outcome → AMQP header → open → begin.
 * credentials() → { user, password } is called once during SASL. signal (optional) aborts every wait. timeoutMs bounds each
 * wait; null leaves the waits to signal alone (a probe's idle guard). onProgress(step) is called as each step completes (connect,
 * sasl-header, sasl-outcome, amqp-header, open, begin, and later attach, detach, close). onLost(error) is called once when the
 * connection ends without close(). Resolves to { attach, transfer, take, stopWaiting, settle, settleConfirmed, detach, close,
 * failed }; any failure rejects with a ProviderError and destroys the socket.
 */
export async function connectAmqp({
  host,
  port = 5672,
  hostname = host,
  credentials,
  timeoutMs = 5000,
  signal = null,
  provider = null,
  onProgress = () => {},
  onLost = () => {},
}) {
  const waits = new Map(),
    links = new Map(),
    byRemote = new Map(),
    sending = new Map(),
    settling = new Map();
  let phase = 'connect',
    input = Buffer.alloc(0),
    failure = null,
    keepalive = null,
    closing = false;
  let remoteMaxFrame = 512,
    nextOutgoingId = 0,
    nextIncomingId = 0,
    nextHandle = 0;
  const socket = net.connect({ host, port });
  socket.setNoDelay(true);
  const write = (chunk) => {
    if (!failure) socket.write(chunk);
  };
  const send = (performative, payload) => write(frame(0, 0, performative, payload));

  // expect(key) registers a bounded wait that answer(key, value) resolves; it must be registered before the request is written.
  function expect(key, label = key, ms = timeoutMs) {
    if (failure) return Promise.reject(failure);
    const promise = new Promise((resolve, reject) => {
      const timer =
        ms == null
          ? null
          : setTimeout(() => {
              waits.delete(key);
              reject(
                unavailable(`No ${label} from the Service Bus emulator within ${ms} ms.`, 'AMQP_TIMEOUT', provider),
              );
            }, ms);
      waits.set(key, {
        resolve: (value) => {
          clearTimeout(timer);
          waits.delete(key);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          waits.delete(key);
          reject(error);
        },
      });
    });
    promise.catch(() => {}); // a wait abandoned by an earlier failure must not surface as an unhandled rejection
    return promise;
  }
  const answer = (key, value) => waits.get(key)?.resolve(value);
  const soft = (promise) =>
    promise.catch((error) => {
      if (error?.diagnostic !== 'AMQP_TIMEOUT') throw error;
    });

  function fail(error) {
    if (failure) return;
    failure = error;
    clearInterval(keepalive);
    for (const wait of waits.values()) wait.reject(error);
    for (const link of links.values()) link.failure ??= error;
    socket.destroy();
    if (!closing) onLost(error);
  }
  const abort = () =>
    fail(unavailable(`The Service Bus emulator did not answer ${boundText(timeoutMs)}.`, 'AMQP_TIMEOUT', provider));
  // A signal aborted before the connection starts (during a lookup) must end it too: a null bound would leave the waits unbounded.
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  socket.on('connect', () => answer('connect'));
  // Before the TCP connection exists the emulator is not reachable; afterwards a socket error is the connection closing under
  // whatever was in flight (a transfer, a disposition wait), named by its condition.
  socket.on('error', (error) =>
    fail(
      phase === 'connect'
        ? unavailable(
            `The Service Bus emulator on loopback port ${port} is not reachable (${error.code ?? 'connection failed'}).`,
            'AMQP_UNREACHABLE',
            provider,
          )
        : unavailable(
            `The Service Bus emulator closed the connection (${error.code ?? 'socket error'}).`,
            'AMQP_CONNECTION_CLOSED',
            provider,
          ),
    ),
  );
  socket.on('close', () =>
    fail(unavailable('The Service Bus emulator closed the connection.', 'AMQP_CONNECTION_CLOSED', provider)),
  );
  socket.on('data', (chunk) => {
    try {
      receive(chunk);
    } catch (error) {
      fail(unavailable(`The Service Bus emulator sent malformed AMQP: ${error.message}`, 'AMQP_FRAMING', provider));
    }
  });

  function receive(chunk) {
    input = input.length ? Buffer.concat([input, chunk]) : chunk;
    while (!failure) {
      if (phase === 'sasl-header' || phase === 'amqp-header') {
        if (!receiveHeader()) return;
        continue;
      }
      const item = readFrame(input, MAX_FRAME);
      if (!item) return;
      input = input.subarray(item.size);
      onFrame(item);
    }
  }

  function receiveHeader() {
    if (input.length < 8) return false;
    const header = input.subarray(0, 8),
      wanted = phase === 'sasl-header' ? SASL_HEADER : AMQP_HEADER;
    input = input.subarray(8);
    if (!header.equals(wanted)) {
      fail(
        unavailable(
          'The peer answered a different protocol header; it is not an AMQP 1.0 broker with SASL.',
          'AMQP_PROTOCOL_MISMATCH',
          provider,
        ),
      );
      return false;
    }
    phase = phase === 'sasl-header' ? 'sasl' : 'amqp';
    answer('header');
    return true;
  }

  function handleSaslFrame(type, performative, f) {
    if (type !== 1) throw new Error('expected a SASL frame');
    if (performative.descriptor === CODE.saslMechanisms) answer('sasl-mechanisms', [f[0]].flat());
    if (performative.descriptor === CODE.saslOutcome) {
      phase = 'amqp-header';
      answer('sasl-outcome', f[0]);
    }
  }

  function handleOpen(f) {
    remoteMaxFrame = Math.max(512, Math.min(f[2] ?? MAX_FRAME, MAX_FRAME));
    // Idle timeout (2.4.5): send something at least every half of the peer's idle-time-out.
    if (f[4] > 0) {
      keepalive = setInterval(() => write(EMPTY_FRAME), Math.max(Math.floor(f[4] / 2), 50));
      keepalive.unref?.();
    }
    answer('open');
  }

  function handleAttach(f) {
    const link = links.get(f[0]);
    if (!link) return;
    link.remote = f[1];
    byRemote.set(f[1], link);
    if (link.role === 'receiver') link.deliveryCount = f[9] ?? 0;
    // A refused attach answers a null terminus and then a detach with the error.
    if ((link.role === 'sender' ? f[6] : f[5]) == null) return;
    answer(`attach:${link.name}`);
  }

  function handleFlow(f) {
    const link = f[4] == null ? null : byRemote.get(f[4]);
    if (!link) return; // session-level flow: windows are not enforced (see WINDOW)
    if (link.role === 'sender') {
      // 2.6.7: link-credit(snd) = delivery-count(rcv) + link-credit(rcv) - delivery-count(snd)
      link.credit = (f[5] ?? link.deliveryCount) + (f[6] ?? 0) - link.deliveryCount;
      if (link.credit > 0) answer(`credit:${link.name}`);
    } else if (link.draining && (f[6] ?? 0) === 0) {
      link.deliveryCount = f[5] ?? link.deliveryCount;
      link.credit = 0;
      answer(`drain:${link.name}`);
    }
  }

  function handleTransfer(f, payload) {
    nextIncomingId = (nextIncomingId + 1) >>> 0; // counts frames, not messages (2.5.6): the peer's window depends on it
    const link = byRemote.get(f[0]);
    if (!link) return;
    link.partial ??= { deliveryId: f[1], tag: f[2], settled: f[4] === true, chunks: [] };
    if (payload?.length) link.partial.chunks.push(payload);
    if (f[5] === true) return; // more frames of this delivery follow
    const delivery = link.partial;
    link.partial = null;
    if (f[7] === true) return; // aborted
    link.deliveryCount += 1;
    link.credit = Math.max(0, link.credit - 1);
    link.buffer.push({
      deliveryId: delivery.deliveryId,
      tag: delivery.tag,
      settled: delivery.settled,
      payload: Buffer.concat(delivery.chunks),
    });
    if (link.buffer.length >= link.wanted) answer(`filled:${link.name}`);
  }

  function handleDisposition(f) {
    // The broker settles our transfers as their receiver, and confirms our settlements as the sender.
    const [ids, kind] = f[0] === true ? [sending, 'delivery'] : [settling, 'settled'];
    const first = f[1],
      last = f[2] ?? first;
    for (const id of ids.keys()) if (id >= first && id <= last) answer(`${kind}:${id}`, f[4] ?? null);
  }

  function handleDetach(f) {
    const link = byRemote.get(f[0]);
    if (!link) return;
    byRemote.delete(f[0]);
    links.delete(link.name);
    const error = f[2]
      ? amqpError(f[2], provider, `'${link.address}': `)
      : unavailable(`The emulator detached the link to '${link.address}'.`, 'AMQP_DETACHED', provider);
    link.failure ??= error;
    if (waits.has(`detach:${link.name}`)) return answer(`detach:${link.name}`);
    send(described(CODE.detach, [uint(link.handle), true]));
    for (const key of [`attach:${link.name}`, `credit:${link.name}`, `filled:${link.name}`, `drain:${link.name}`])
      waits.get(key)?.reject(link.failure);
    for (const [id, owner] of sending) if (owner === link) waits.get(`delivery:${id}`)?.reject(link.failure);
    for (const [id, owner] of settling) if (owner === link) waits.get(`settled:${id}`)?.reject(link.failure);
  }

  function handleEnd(f) {
    fail(
      f[0] ? amqpError(f[0], provider) : unavailable('The emulator ended the session.', 'AMQP_SESSION_ENDED', provider),
    );
  }

  function handleClose(f) {
    if (closing) return answer('close');
    send(described(CODE.close, []));
    fail(
      f[0]
        ? amqpError(f[0], provider)
        : unavailable('The emulator closed the connection.', 'AMQP_CONNECTION_CLOSED', provider),
    );
  }

  function onFrame({ type, performative, payload }) {
    if (!performative) return; // heartbeat
    const f = performative.value ?? [];
    if (phase === 'sasl') {
      handleSaslFrame(type, performative, f);
      return; // sasl-challenge is not part of PLAIN
    }
    switch (performative.descriptor) {
      case CODE.open:
        return handleOpen(f);
      case CODE.begin:
        nextIncomingId = f[1] ?? 0;
        return answer('begin');
      case CODE.attach: {
        return handleAttach(f);
      }
      case CODE.flow:
        return handleFlow(f);
      case CODE.transfer:
        return handleTransfer(f, payload);
      case CODE.disposition:
        return handleDisposition(f);
      case CODE.detach:
        return handleDetach(f);
      case CODE.end:
        return handleEnd(f);
      case CODE.close:
        return handleClose(f);
      default:
    }
  }

  try {
    await expect('connect', 'TCP connection');
    onProgress('connect');
    phase = 'sasl-header';
    let header = expect('header', 'SASL protocol header');
    const mechanisms = expect('sasl-mechanisms', 'SASL mechanisms');
    write(SASL_HEADER);
    await header;
    onProgress('sasl-header');
    if (!(await mechanisms).includes('PLAIN'))
      throw new ProviderError('Unauthorized', 'The emulator does not offer SASL PLAIN.', {
        provider,
        diagnostic: 'SASL_PLAIN_UNAVAILABLE',
      });
    const outcome = expect('sasl-outcome', 'SASL outcome');
    {
      const { user, password } = credentials();
      // security 5.3.3.1 sasl-init; PLAIN initial response is NUL authzid NUL authcid NUL passwd (RFC 4616). Service Bus takes the
      // shared access rule name as user name and its key as password.
      // Assumption: the emulator accepts SASL PLAIN over plain TCP without CBS (the cloud documents CBS only with ANONYMOUS and TLS).
      write(
        frame(
          1,
          0,
          described(CODE.saslInit, [
            sym('PLAIN'),
            Buffer.concat([bytes(0), Buffer.from(String(user ?? '')), bytes(0), Buffer.from(String(password ?? ''))]),
            hostname,
          ]),
        ),
      );
    }
    credentials = null; // the key is not kept after SASL
    const code = await outcome;
    if (code !== 0) {
      throw new ProviderError(
        'Unauthorized',
        `SASL PLAIN authentication was refused (sasl-outcome ${code}: ${SASL_OUTCOMES[code] ?? 'unknown'}); check SharedAccessKeyName and SharedAccessKey.`,
        { provider, diagnostic: 'SASL_AUTH_FAILED' },
      );
    }
    onProgress('sasl-outcome');
    header = expect('header', 'AMQP protocol header');
    write(AMQP_HEADER);
    await header;
    onProgress('amqp-header');
    const opened = expect('open', 'open');
    send(described(CODE.open, [`paqvilo-${randomUUID()}`, hostname, uint(MAX_FRAME), ushort(0), null]));
    await opened;
    onProgress('open');
    const begun = expect('begin', 'begin');
    send(described(CODE.begin, [null, uint(0), uint(WINDOW), uint(WINDOW)]));
    await begun;
    onProgress('begin');
  } catch (error) {
    fail(error);
    throw error;
  }

  const live = (link) => {
    if (failure) throw failure;
    if (link?.failure) throw link.failure;
  };
  const flow = (link, credit, drain = false) => {
    link.credit = credit;
    send(
      described(CODE.flow, [
        uint(nextIncomingId),
        uint(WINDOW),
        uint(nextOutgoingId),
        uint(WINDOW),
        uint(link.handle),
        uint(link.deliveryCount),
        uint(credit),
        null,
        drain,
      ]),
    );
  };
  // One operation at a time per link, so credit and fill waits never interleave.
  const exclusive = (link, task) => {
    const run = link.queue.then(task);
    link.queue = run.catch(() => {});
    return run;
  };

  return {
    get failed() {
      return failure;
    },
    /** Attach a link (2.7.3): role 'sender' targets address, 'receiver' sources it; settled: receive pre-settled (receive-and-delete). */
    async attach({ role, address, settled = false }) {
      live();
      const name = `paqvilo-${role}-${randomUUID()}`,
        handle = nextHandle++;
      const link = {
        name,
        handle,
        role,
        address,
        remote: null,
        credit: 0,
        deliveryCount: 0,
        buffer: [],
        wanted: Infinity,
        partial: null,
        draining: false,
        stopped: false,
        failure: null,
        queue: Promise.resolve(),
      };
      links.set(name, link);
      const attached = expect(`attach:${name}`, `attach answer for '${address}'`);
      const local = described(role === 'sender' ? CODE.source : CODE.target, [name]);
      const remote = described(role === 'sender' ? CODE.target : CODE.source, [address]);
      send(
        described(CODE.attach, [
          name,
          uint(handle),
          role === 'receiver',
          ubyte(settled ? 1 : 0),
          ubyte(0),
          role === 'sender' ? local : remote,
          role === 'sender' ? remote : local,
          null,
          null,
          role === 'sender' ? uint(0) : null,
        ]),
      );
      try {
        await attached;
      } catch (error) {
        links.delete(name);
        throw error;
      }
      onProgress('attach');
      return link;
    },
    /** Send message bytes unsettled and await the broker's disposition: accepted resolves, rejected throws its error. format is
     * the message-format of the transfer (2.7.5); 0 is one plain message. */
    transfer(link, payload, { format = 0 } = {}) {
      return exclusive(link, async () => {
        live(link);
        while (link.credit <= 0) {
          await expect(`credit:${link.name}`, `link credit for '${link.address}'`);
          live(link);
        }
        link.credit -= 1;
        link.deliveryCount += 1;
        const id = nextOutgoingId++,
          tag = Buffer.from(randomUUID().replaceAll('-', ''), 'hex');
        const settled = expect(`delivery:${id}`, `disposition for the message sent to '${link.address}'`);
        sending.set(id, link);
        const room = remoteMaxFrame - 64; // ponytail: a transfer performative here stays under 64 bytes; measure it if fields grow
        try {
          for (let at = 0; at === 0 || at < payload.length; at += room) {
            const more = at + room < payload.length;
            send(
              described(
                CODE.transfer,
                at === 0
                  ? [uint(link.handle), uint(id), tag, uint(format), false, more]
                  : [uint(link.handle), null, null, null, null, more],
              ),
              payload.subarray(at, at + room),
            );
          }
          const state = await settled.catch((error) => {
            if (error?.diagnostic !== 'AMQP_CONNECTION_CLOSED') throw error;
            throw unavailable(
              `The message sent to '${link.address}' was not settled: ${error.message}`,
              'AMQP_CONNECTION_CLOSED',
              provider,
            );
          });
          if (state?.descriptor === CODE.accepted) return;
          if (state?.descriptor === CODE.rejected) throw amqpError(state.value?.[0], provider, `'${link.address}': `);
          throw unavailable(
            `The emulator did not accept the message sent to '${link.address}'.`,
            'AMQP_NOT_ACCEPTED',
            provider,
          );
        } finally {
          sending.delete(id);
        }
      });
    },
    /** Up to max deliveries: grant credit, wait up to waitMs for them, then drain (2.6.7) so no credit stays outstanding.
     * Deliveries that arrive after a drain that timed out stay buffered for the next take.
     * Assumption: the emulator answers drain with a flow (link-credit 0); without one the take ends after timeoutMs. */
    take(link, max, waitMs) {
      return exclusive(link, async () => {
        live(link);
        const taken = link.buffer.splice(0, max);
        if (taken.length >= max) return taken;
        link.wanted = max - taken.length;
        try {
          flow(link, link.wanted);
          if (waitMs > 0 && !link.stopped) await soft(expect(`filled:${link.name}`, 'messages', waitMs));
          if (link.buffer.length < link.wanted) {
            link.draining = true;
            const drained = expect(`drain:${link.name}`, `drain answer for '${link.address}'`);
            flow(link, link.credit, true);
            await soft(drained);
          }
        } finally {
          link.draining = false;
          link.wanted = Infinity;
        }
        return taken.concat(link.buffer.splice(0, max - taken.length));
      });
    },
    /** Ends the wait of the running take, and of every later one: each drains and returns what has arrived. */
    stopWaiting(link) {
      link.stopped = true;
      answer(`filled:${link.name}`);
    },
    /** Settle a received delivery (2.7.6) with an outcome; Service Bus answers nothing to a receiver's settled disposition. */
    settle(link, deliveryId, state) {
      live(link);
      send(described(CODE.disposition, [true, uint(deliveryId), uint(deliveryId), true, state]));
    },
    /** Settle a received delivery and wait until the broker has done it; a refusal, such as a lost lock, throws its error. */
    async settleConfirmed(link, deliveryId, state) {
      live(link);
      const confirmed = expect(`settled:${deliveryId}`, `settlement answer for '${link.address}'`);
      settling.set(deliveryId, link);
      try {
        send(described(CODE.disposition, [true, uint(deliveryId), uint(deliveryId), false, state]));
        const outcome = await confirmed;
        if (outcome?.descriptor === CODE.rejected) throw amqpError(outcome.value?.[0], provider, `'${link.address}': `);
      } finally {
        settling.delete(deliveryId);
      }
    },
    async detach(link) {
      if (failure || link.failure || !links.has(link.name)) return;
      const done = expect(`detach:${link.name}`, 'detach answer');
      send(described(CODE.detach, [uint(link.handle), true]));
      await soft(done);
      links.delete(link.name);
      onProgress('detach');
    },
    async close() {
      if (failure) return;
      closing = true;
      const done = expect('close', 'close answer');
      send(described(CODE.close, []));
      await soft(done).catch(() => {});
      onProgress('close');
      fail(unavailable('The connection was closed.', 'AMQP_CONNECTION_CLOSED', provider));
    },
  };
}
