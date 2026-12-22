// AMQP 1.0 encoding of one Service Bus message, as the .NET SDK reads and writes it: a function parameter of type
// ServiceBusReceivedMessage arrives as these bytes, and the local ServiceBusClient sends its messages as these bytes.
// A decoded value keeps its AMQP type ({ type, value }), so an int property is still an int after a round trip.

const SECTIONS = { header: 0x70, deliveryAnnotations: 0x71, messageAnnotations: 0x72, properties: 0x73 };
const APPLICATION_PROPERTIES = 0x74;
const DATA = 0x75;
const FOOTER = 0x78;
const PROPERTY_FIELDS = [
  ['messageId', 'string'],
  ['userId', 'binary'],
  ['to', 'string'],
  ['subject', 'string'],
  ['replyTo', 'string'],
  ['correlationId', 'string'],
  ['contentType', 'symbol'],
  ['contentEncoding', 'symbol'],
  ['absoluteExpiryTime', 'timestamp'],
  ['creationTime', 'timestamp'],
  ['sessionId', 'string'],
  ['groupSequence', 'uint'],
  ['replyToSessionId', 'string'],
];

/** A value with its AMQP type. */
export const amqp = (type, value) => ({ type, value });

const sized = (short, long, bytes) => {
  if (bytes.length < 256) return Buffer.concat([Buffer.from([short, bytes.length]), bytes]);
  const head = Buffer.alloc(5);
  head[0] = long;
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
};
function number(code, size, write) {
  const bytes = Buffer.alloc(size + 1);
  bytes[0] = code;
  write(bytes);
  return bytes;
}
function compound(code, items) {
  const body = Buffer.concat(items);
  const head = Buffer.alloc(9);
  head[0] = code;
  head.writeUInt32BE(body.length + 4, 1);
  head.writeUInt32BE(items.length, 5);
  return Buffer.concat([head, body]);
}

const encoders = {
  null: () => Buffer.from([0x40]),
  boolean: (value) => Buffer.from([value ? 0x41 : 0x42]),
  ubyte: (value) => Buffer.from([0x50, value]),
  byte: (value) => number(0x51, 1, (bytes) => bytes.writeInt8(value, 1)),
  ushort: (value) => number(0x60, 2, (bytes) => bytes.writeUInt16BE(value, 1)),
  short: (value) => number(0x61, 2, (bytes) => bytes.writeInt16BE(value, 1)),
  uint: (value) => number(0x70, 4, (bytes) => bytes.writeUInt32BE(value, 1)),
  int: (value) => number(0x71, 4, (bytes) => bytes.writeInt32BE(value, 1)),
  ulong: (value) => number(0x80, 8, (bytes) => bytes.writeBigUInt64BE(BigInt(value), 1)),
  long: (value) => number(0x81, 8, (bytes) => bytes.writeBigInt64BE(BigInt(value), 1)),
  float: (value) => number(0x72, 4, (bytes) => bytes.writeFloatBE(value, 1)),
  double: (value) => number(0x82, 8, (bytes) => bytes.writeDoubleBE(value, 1)),
  timestamp: (value) => number(0x83, 8, (bytes) => bytes.writeBigInt64BE(BigInt(value), 1)),
  binary: (value) => sized(0xa0, 0xb0, value),
  string: (value) => sized(0xa1, 0xb1, Buffer.from(value, 'utf8')),
  symbol: (value) => sized(0xa3, 0xb3, Buffer.from(value, 'latin1')),
  list: (items) => compound(0xd0, items.map(encodeValue)),
  map: (entries) =>
    compound(
      0xd1,
      entries.flatMap(([key, value]) => [encodeValue(key), encodeValue(value)]),
    ),
  // Kept as the bytes they arrived in: decimal, char, uuid, array.
  raw: (bytes) => bytes,
  described: ({ descriptor, value }) => Buffer.concat([Buffer.from([0]), encodeValue(descriptor), encodeValue(value)]),
};
function encodeValue(item) {
  if (!item || item.value === null || item.value === undefined) return encoders.null();
  return encoders[item.type](item.value);
}

class Decoder {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }
  get done() {
    return this.at >= this.bytes.length;
  }
  take(length) {
    if (length < 0 || this.at + length > this.bytes.length) throw new Error('Truncated AMQP message.');
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }
  size(wide) {
    return wide ? this.take(4).readUInt32BE(0) : this.take(1)[0];
  }
  items(wide) {
    const body = new Decoder(this.take(this.size(wide)));
    const count = body.size(wide);
    return Array.from({ length: count }, () => body.value());
  }
  map(wide) {
    const items = this.items(wide);
    return Array.from({ length: items.length / 2 }, (_, index) => [items[index * 2], items[index * 2 + 1]]);
  }
  raw(start, length) {
    this.take(length);
    return amqp('raw', Buffer.from(this.bytes.subarray(start, this.at)));
  }
  value() {
    const start = this.at;
    const code = this.take(1)[0];
    const read = DECODERS.get(code);
    if (read) return read(this);
    // Fixed widths and variable sizes follow from the constructor's upper half (AMQP 1.0 part 1, section 1.6).
    const fixed = { 4: 0, 5: 1, 6: 2, 7: 4, 8: 8, 9: 16 }[code >> 4];
    if (fixed !== undefined) return this.raw(start, fixed);
    if ([0xa, 0xc, 0xe].includes(code >> 4)) return this.raw(start, this.size(false));
    if ([0xb, 0xd, 0xf].includes(code >> 4)) return this.raw(start, this.size(true));
    throw new Error('Unknown AMQP type 0x' + code.toString(16) + '.');
  }
}
const integer = (value) => {
  const plain = Number(value);
  return Number.isSafeInteger(plain) ? plain : value;
};
const DECODERS = new Map([
  [0x00, (d) => amqp('described', { descriptor: d.value(), value: d.value() })],
  [0x40, () => amqp('null', null)],
  [0x41, () => amqp('boolean', true)],
  [0x42, () => amqp('boolean', false)],
  [0x56, (d) => amqp('boolean', d.take(1)[0] === 1)],
  [0x50, (d) => amqp('ubyte', d.take(1)[0])],
  [0x51, (d) => amqp('byte', d.take(1).readInt8(0))],
  [0x60, (d) => amqp('ushort', d.take(2).readUInt16BE(0))],
  [0x61, (d) => amqp('short', d.take(2).readInt16BE(0))],
  [0x43, () => amqp('uint', 0)],
  [0x52, (d) => amqp('uint', d.take(1)[0])],
  [0x70, (d) => amqp('uint', d.take(4).readUInt32BE(0))],
  [0x54, (d) => amqp('int', d.take(1).readInt8(0))],
  [0x71, (d) => amqp('int', d.take(4).readInt32BE(0))],
  [0x44, () => amqp('ulong', 0)],
  [0x53, (d) => amqp('ulong', d.take(1)[0])],
  [0x80, (d) => amqp('ulong', integer(d.take(8).readBigUInt64BE(0)))],
  [0x55, (d) => amqp('long', d.take(1).readInt8(0))],
  [0x81, (d) => amqp('long', integer(d.take(8).readBigInt64BE(0)))],
  [0x72, (d) => amqp('float', d.take(4).readFloatBE(0))],
  [0x82, (d) => amqp('double', d.take(8).readDoubleBE(0))],
  [0x83, (d) => amqp('timestamp', integer(d.take(8).readBigInt64BE(0)))],
  [0xa0, (d) => amqp('binary', Buffer.from(d.take(d.size(false))))],
  [0xb0, (d) => amqp('binary', Buffer.from(d.take(d.size(true))))],
  [0xa1, (d) => amqp('string', d.take(d.size(false)).toString('utf8'))],
  [0xb1, (d) => amqp('string', d.take(d.size(true)).toString('utf8'))],
  [0xa3, (d) => amqp('symbol', d.take(d.size(false)).toString('latin1'))],
  [0xb3, (d) => amqp('symbol', d.take(d.size(true)).toString('latin1'))],
  [0x45, () => amqp('list', [])],
  [0xc0, (d) => amqp('list', d.items(false))],
  [0xd0, (d) => amqp('list', d.items(true))],
  [0xc1, (d) => amqp('map', d.map(false))],
  [0xd1, (d) => amqp('map', d.map(true))],
]);

const TICKS_PER_SECOND = 10_000_000n;
const UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const isoTime = (ms) => (Math.abs(Number(ms)) <= 8.64e15 ? new Date(Number(ms)).toISOString() : String(ms));
/** .NET's text of a TimeSpan: `[-][d.]hh:mm:ss[.fffffff]`. */
function timeSpanText(value) {
  const ticks = value < 0n ? -value : value;
  const seconds = ticks / TICKS_PER_SECOND;
  const two = (number) => String(number).padStart(2, '0');
  const days = seconds / 86_400n;
  const fraction = ticks % TICKS_PER_SECOND;
  const time = [(seconds / 3600n) % 24n, (seconds / 60n) % 60n, seconds % 60n].map(two).join(':');
  const sign = value < 0n ? '-' : '';
  const dayPart = days ? `${days}.` : '';
  const fractionPart = fraction ? '.' + String(fraction).padStart(7, '0') : '';
  return sign + dayPart + time + fractionPart;
}
/** decimal128 with a binary integer coefficient (IEEE 754), which the .NET client writes; null for NaN and infinity. */
function decimalText(bytes) {
  const bits = BigInt('0x' + bytes.toString('hex'));
  const exponent = Number((bits >> 113n) & 0x3fffn) - 6176;
  if (((bits >> 125n) & 3n) === 3n) return null;
  const digits = String(bits & ((1n << 113n) - 1n));
  const sign = bits >> 127n ? '-' : '';
  if (exponent > 0) return `${sign}${digits}e${exponent}`;
  const padded = digits.padStart(1 - exponent, '0');
  const point = padded.length + exponent;
  return sign + padded.slice(0, point) + (exponent ? '.' + padded.slice(point) : '');
}
// The constructors that are kept as bytes: char, decimal128 and uuid.
const RAW_JSON = {
  0x73: (bytes) => String.fromCodePoint(bytes.readUInt32BE(0)),
  0x94: (bytes) => {
    const text = decimalText(bytes);
    return text === null ? 'NaN' : JSON.rawJSON(text);
  },
  0x98: (bytes) => bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'),
};
// .NET types without an AMQP type of their own, as Azure.Messaging.ServiceBus describes them.
const DESCRIBED_JSON = {
  'com.microsoft:datetime-offset': ({ value }) => isoTime((BigInt(value) - UNIX_EPOCH_TICKS) / 10_000n),
  'com.microsoft:timespan': ({ value }) => timeSpanText(BigInt(value)),
};
const exactNumber = (value) => (typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value);
/** As the Functions host writes a fraction: 2 as 2.0, and the names of NaN and infinity, which JSON does not have. */
function floating(value) {
  if (!Number.isFinite(value)) return String(value);
  return Number.isInteger(value) && Math.abs(value) < 1e15 ? JSON.rawJSON(value + '.0') : value;
}
/** The shortest number that is this 32-bit one: 1.1, not 1.100000023841858. */
function single(value) {
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === Math.fround(value)) return short;
  }
  return value;
}
const JSON_VALUES = {
  long: exactNumber,
  ulong: exactNumber,
  float: (value) => floating(single(value)),
  double: floating,
  timestamp: isoTime,
  binary: (value) => value.toString('base64'),
  list: (items) => items.map(jsonValue),
  map: (entries) => Object.fromEntries(entries.map(([key, value]) => [String(key.value), jsonValue(value)])),
  raw: (bytes) => RAW_JSON[bytes[0]]?.(bytes.subarray(1)) ?? bytes.toString('base64'),
  described: ({ descriptor, value }) =>
    ((value.type === 'long' && DESCRIBED_JSON[descriptor.value]) || jsonValue)(value),
};
/** A typed value as JSON.stringify writes it in the binding data of a function: numbers exactly, times as ISO text. */
export function jsonValue({ type, value }) {
  return JSON_VALUES[type] ? JSON_VALUES[type](value) : value;
}

const entriesToObject = (entries) => {
  const result = Object.create(null);
  for (const [key, value] of entries) result[key.value] = value;
  return result;
};
/** An AMQP map (settlement's propertiesToModify) as an object of typed values. */
export function decodeAmqpMap(bytes) {
  if (!bytes?.length) return {};
  const decoded = new Decoder(bytes).value();
  return decoded.type === 'map' ? entriesToObject(decoded.value) : {};
}

const section = (code, value) => encoders.described({ descriptor: amqp('ulong', code), value });
const mapOf = (type, values) =>
  amqp(
    'map',
    Object.entries(values)
      .filter(([, value]) => value)
      .map(([key, value]) => [amqp(type, key), value]),
  );
/** Typed values by name as the bytes of an AMQP map. */
export const encodeAmqpMap = (values) => encodeValue(mapOf('string', values));

/**
 * One message: `properties` (messageId, to, subject, correlationId, contentType, replyTo, sessionId, ... as typed values),
 * `applicationProperties` and `annotations` (typed values by name), `ttl` in milliseconds, `deliveryCount`, and `body`: the
 * encoded body sections, which `messageBody` reads and `dataBody` writes.
 */
export function decodeAmqpMessage(bytes) {
  const message = { properties: {}, applicationProperties: {}, annotations: {}, body: Buffer.alloc(0) };
  const decoder = new Decoder(bytes);
  const body = [];
  while (!decoder.done) {
    const start = decoder.at;
    const { type, value } = decoder.value();
    if (type !== 'described') throw new Error('An AMQP message section must be a described type.');
    const code = value.descriptor.value;
    const content = value.value.value;
    if (code === SECTIONS.header) {
      message.ttl = content[2]?.value ?? undefined;
      message.deliveryCount = content[4]?.value ?? 0;
    } else if (code === SECTIONS.messageAnnotations) message.annotations = entriesToObject(content);
    else if (code === SECTIONS.properties)
      content.forEach((item, index) => {
        if (item.value !== null && PROPERTY_FIELDS[index]) message.properties[PROPERTY_FIELDS[index][0]] = item;
      });
    else if (code === APPLICATION_PROPERTIES) message.applicationProperties = entriesToObject(content);
    else if (code !== SECTIONS.deliveryAnnotations && code !== FOOTER) body.push(bytes.subarray(start, decoder.at));
  }
  message.body = Buffer.concat(body);
  return message;
}

/** The encoded body section for these bytes. */
export const dataBody = (bytes) => section(DATA, amqp('binary', bytes));

/** The bytes of a data body, however many sections carry it; an AMQP value body gives its text or bytes. */
export function messageBody(message) {
  const decoder = new Decoder(message.body);
  const parts = [];
  while (!decoder.done) {
    const { value } = decoder.value().value;
    if (Buffer.isBuffer(value.value)) parts.push(value.value);
    else if (typeof value.value === 'string') parts.push(Buffer.from(value.value, 'utf8'));
    else throw new Error('Only data, string and binary message bodies can be bound to a string or byte array.');
  }
  return Buffer.concat(parts);
}

/** Encodes a message with the annotations a receiver sees. */
export function encodeAmqpMessage(message) {
  const parts = [
    section(
      SECTIONS.header,
      amqp('list', [
        null,
        null,
        message.ttl === undefined ? null : amqp('uint', message.ttl),
        null,
        amqp('uint', message.deliveryCount ?? 0),
      ]),
    ),
    section(SECTIONS.messageAnnotations, mapOf('symbol', message.annotations)),
    section(
      SECTIONS.properties,
      amqp(
        'list',
        PROPERTY_FIELDS.map(([name, type]) => {
          const item = message.properties[name];
          return typeof item === 'string' ? amqp(type, item) : item;
        }),
      ),
    ),
    section(APPLICATION_PROPERTIES, mapOf('string', message.applicationProperties)),
    message.body,
  ];
  return Buffer.concat(parts);
}
