// The proto3 messages of the Azure Functions worker protocol that the local Functions host exchanges with a worker
// (azure-functions-language-worker-protobuf: FunctionRpc.proto and shared/NullableTypes.proto; settlement.proto of the
// Service Bus extension), with a small encoder and decoder. A field the tables do not name is skipped when read.

// [field number, type, kind]. A type is a scalar or a message name; kind 'list' is repeated, 'map' is map<string, type>.
const list = 'list';
const map = 'map';
const MESSAGES = {
  StreamingMessage: {
    requestId: [1, 'string'],
    rpcLog: [2, 'RpcLog'],
    invocationRequest: [4, 'InvocationRequest'],
    invocationResponse: [5, 'InvocationResponse'],
    functionLoadRequest: [8, 'FunctionLoadRequest'],
    functionLoadResponse: [9, 'FunctionLoadResponse'],
    workerTerminate: [14, 'WorkerTerminate'],
    workerInitResponse: [16, 'WorkerInitResponse'],
    workerInitRequest: [17, 'WorkerInitRequest'],
    startStream: [20, 'StartStream'],
    invocationCancel: [21, 'InvocationCancel'],
    functionsMetadataRequest: [29, 'FunctionsMetadataRequest'],
    functionMetadataResponse: [30, 'FunctionMetadataResponse'],
  },
  StartStream: { workerId: [2, 'string'] },
  Duration: { seconds: [1, 'int64'], nanos: [2, 'int32'] },
  Timestamp: { seconds: [1, 'int64'], nanos: [2, 'int32'] },
  WorkerTerminate: { gracePeriod: [1, 'Duration'] },
  WorkerInitRequest: {
    hostVersion: [1, 'string'],
    capabilities: [2, 'string', map],
    workerDirectory: [4, 'string'],
    functionAppDirectory: [5, 'string'],
  },
  WorkerInitResponse: {
    workerVersion: [1, 'string'],
    capabilities: [2, 'string', map],
    result: [3, 'StatusResult'],
  },
  StatusResult: { result: [1, 'string'], exception: [2, 'RpcException'], status: [4, 'int32'] },
  RpcException: {
    stackTrace: [1, 'string'],
    message: [2, 'string'],
    source: [3, 'string'],
    isUserException: [4, 'bool'],
    type: [5, 'string'],
  },
  RpcLog: {
    invocationId: [1, 'string'],
    category: [2, 'string'],
    level: [3, 'int32'],
    message: [4, 'string'],
    exception: [6, 'RpcException'],
    logCategory: [8, 'int32'],
  },
  FunctionsMetadataRequest: { functionAppDirectory: [1, 'string'] },
  FunctionMetadataResponse: {
    functions: [1, 'RpcFunctionMetadata', list],
    result: [2, 'StatusResult'],
    useDefaultMetadataIndexing: [3, 'bool'],
  },
  RpcFunctionMetadata: {
    directory: [1, 'string'],
    scriptFile: [2, 'string'],
    entryPoint: [3, 'string'],
    name: [4, 'string'],
    bindings: [6, 'BindingInfo', map],
    isProxy: [7, 'bool'],
    status: [8, 'StatusResult'],
    language: [9, 'string'],
    rawBindings: [10, 'string', list],
    functionId: [13, 'string'],
    properties: [16, 'string', map],
  },
  BindingInfo: {
    type: [2, 'string'],
    direction: [3, 'int32'],
    dataType: [4, 'int32'],
    properties: [5, 'string', map],
  },
  FunctionLoadRequest: { functionId: [1, 'string'], metadata: [2, 'RpcFunctionMetadata'] },
  FunctionLoadResponse: { functionId: [1, 'string'], result: [2, 'StatusResult'] },
  InvocationRequest: {
    invocationId: [1, 'string'],
    functionId: [2, 'string'],
    inputData: [3, 'ParameterBinding', list],
    triggerMetadata: [4, 'TypedData', map],
    traceContext: [5, 'RpcTraceContext'],
  },
  RpcTraceContext: { traceParent: [1, 'string'], traceState: [2, 'string'], attributes: [3, 'string', map] },
  InvocationCancel: { gracePeriod: [1, 'Duration'], invocationId: [2, 'string'] },
  InvocationResponse: {
    invocationId: [1, 'string'],
    outputData: [2, 'ParameterBinding', list],
    result: [3, 'StatusResult'],
    returnValue: [4, 'TypedData'],
  },
  ParameterBinding: { name: [1, 'string'], data: [2, 'TypedData'] },
  // A oneof: every member keeps its presence, so an empty string or an empty byte array still names its kind.
  TypedData: {
    string: [1, 'string'],
    json: [2, 'string'],
    bytes: [3, 'bytes'],
    stream: [4, 'bytes'],
    http: [5, 'RpcHttp'],
    int: [6, 'sint64'],
    double: [7, 'double'],
    collectionBytes: [8, 'CollectionBytes'],
    collectionString: [9, 'CollectionString'],
    collectionDouble: [10, 'CollectionDouble'],
    collectionSint64: [11, 'CollectionSInt64'],
    modelBindingData: [12, 'ModelBindingData'],
    collectionModelBindingData: [13, 'CollectionModelBindingData'],
  },
  CollectionBytes: { bytes: [1, 'bytes', list] },
  CollectionString: { string: [1, 'string', list] },
  CollectionDouble: { double: [1, 'double', list] },
  CollectionSInt64: { sint64: [1, 'sint64', list] },
  ModelBindingData: {
    version: [1, 'string'],
    source: [2, 'string'],
    contentType: [3, 'string'],
    content: [4, 'bytes'],
  },
  CollectionModelBindingData: { modelBindingData: [1, 'ModelBindingData', list] },
  NullableString: { value: [1, 'string'] },
  NullableDouble: { value: [1, 'double'] },
  NullableBool: { value: [1, 'bool'] },
  NullableTimestamp: { value: [1, 'Timestamp'] },
  RpcHttp: {
    method: [1, 'string'],
    url: [2, 'string'],
    headers: [3, 'string', map],
    body: [4, 'TypedData'],
    params: [10, 'string', map],
    statusCode: [12, 'string'],
    query: [15, 'string', map],
    enableContentNegotiation: [16, 'bool'],
    rawBody: [17, 'TypedData'],
    cookies: [19, 'RpcHttpCookie', list],
    nullableHeaders: [20, 'NullableString', map],
    nullableParams: [21, 'NullableString', map],
    nullableQuery: [22, 'NullableString', map],
  },
  RpcHttpCookie: {
    name: [1, 'string'],
    value: [2, 'string'],
    domain: [3, 'NullableString'],
    path: [4, 'NullableString'],
    expires: [5, 'NullableTimestamp'],
    secure: [6, 'NullableBool'],
    httpOnly: [7, 'NullableBool'],
    sameSite: [8, 'int32'],
    maxAge: [9, 'NullableDouble'],
  },
  // Settlement service of Microsoft.Azure.Functions.Worker.Extensions.ServiceBus. The four requests share their fields.
  StringValue: { value: [1, 'string'] },
  SettleRequest: {
    lockToken: [1, 'string'],
    propertiesToModify: [2, 'bytes'],
    deadLetterReason: [3, 'StringValue'],
    deadLetterErrorDescription: [4, 'StringValue'],
  },
  Empty: {},
};

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;
const SCALAR_WIRE = { bool: VARINT, int32: VARINT, int64: VARINT, sint64: VARINT, double: FIXED64 };
const wireOf = (type) => SCALAR_WIRE[type] ?? LENGTH;

function varint(input) {
  let value = BigInt.asUintN(64, BigInt(input));
  const bytes = [];
  while (value > 0x7fn) {
    bytes.push(Number(value & 0x7fn) | 0x80);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return Buffer.from(bytes);
}

const INTEGER_BITS = { int32: 32, int64: 64, sint64: 64 };
/** The value of an integer field. A fraction or a number that does not fit is an error, never a changed value. */
function integerValue(type, value, label) {
  const whole = typeof value === 'bigint' || Number.isInteger(value) ? BigInt(value) : null;
  if (whole === null || BigInt.asIntN(INTEGER_BITS[type], whole) !== whole)
    throw new RangeError(`${label} needs a whole number of ${INTEGER_BITS[type]} bits.`);
  return whole;
}

const scalar = {
  string: (value) => Buffer.from(String(value), 'utf8'),
  bytes: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  bool: (value) => varint(value ? 1 : 0),
  int32: varint,
  int64: varint,
  sint64: (value) => varint((value << 1n) ^ (value >> 63n)),
  double: (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(value);
    return bytes;
  },
};

function field(number, type, value, label) {
  const wire = wireOf(type);
  const given = INTEGER_BITS[type] ? integerValue(type, value, label) : value;
  const body = scalar[type] ? scalar[type](given) : encodeMessage(type, given);
  const key = varint((number << 3) | wire);
  return wire === LENGTH ? [key, varint(body.length), body] : [key, body];
}

/** Encodes `value` as the protocol message `type`. Absent (undefined or null) fields are left out. */
export function encodeMessage(type, value) {
  const parts = [];
  for (const [name, [number, fieldType, kind]] of Object.entries(MESSAGES[type])) {
    const item = value[name];
    if (item === undefined || item === null) continue;
    const label = `${type}.${name}`;
    if (kind === list) for (const entry of item) parts.push(...field(number, fieldType, entry, label));
    else if (kind === map)
      for (const [key, entry] of Object.entries(item)) {
        const pair = Buffer.concat([...field(1, 'string', key), ...field(2, fieldType, entry, label)]);
        parts.push(varint((number << 3) | LENGTH), varint(pair.length), pair);
      }
    else parts.push(...field(number, fieldType, item, label));
  }
  return Buffer.concat(parts);
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }
  get done() {
    return this.at >= this.bytes.length;
  }
  varint() {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.done) break;
      const byte = this.bytes[this.at++];
      result |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt.asUintN(64, result);
    }
    throw new Error('Malformed protobuf integer.');
  }
  take(length) {
    if (this.at + length > this.bytes.length) throw new Error('Truncated protobuf message.');
    const start = this.at;
    this.at += length;
    return this.bytes.subarray(start, this.at);
  }
  value(wire) {
    if (wire === VARINT) return this.varint();
    if (wire === FIXED64) return this.take(8);
    if (wire === LENGTH) return this.take(Number(this.varint()));
    if (wire === FIXED32) return this.take(4);
    throw new Error('Unsupported protobuf wire type ' + wire + '.');
  }
}

// Beyond the safe range a number would change; such a value stays a BigInt.
const integer = (value) => (Number.isSafeInteger(Number(value)) ? Number(value) : value);
const read = {
  string: (raw) => raw.toString('utf8'),
  bytes: (raw) => Buffer.from(raw),
  bool: (raw) => raw !== 0n,
  int32: (raw) => Number(BigInt.asIntN(32, raw)),
  int64: (raw) => integer(BigInt.asIntN(64, raw)),
  sint64: (raw) => integer(BigInt.asIntN(64, (raw >> 1n) ^ -(raw & 1n))),
  double: (raw) => raw.readDoubleLE(0),
};
const decodeValue = (type, raw) => (read[type] ? read[type](raw) : decodeMessage(type, raw));
const emptyValue = (type) =>
  read[type] ? ({ string: '', bytes: Buffer.alloc(0), bool: false }[type] ?? 0) : decodeMessage(type, Buffer.alloc(0));

function decodeEntry(type, raw) {
  const reader = new Reader(raw);
  let key = '',
    value;
  while (!reader.done) {
    const tag = Number(reader.varint());
    const item = reader.value(tag & 7);
    if (tag >> 3 === 1) key = read.string(item);
    else if (tag >> 3 === 2) value = decodeValue(type, item);
  }
  return [key, value ?? emptyValue(type)];
}

const fieldsByNumber = new Map(
  Object.entries(MESSAGES).map(([type, fields]) => [
    type,
    new Map(Object.entries(fields).map(([name, [number, fieldType, kind]]) => [number, { name, fieldType, kind }])),
  ]),
);

/** Packed numbers (the proto3 default for repeated scalars) and single ones both add to the list. */
function decodeList(target, type, wire, raw) {
  if (wire !== LENGTH || wireOf(type) === LENGTH) {
    target.push(decodeValue(type, raw));
    return;
  }
  const packed = new Reader(raw);
  while (!packed.done) target.push(decodeValue(type, packed.value(wireOf(type))));
}

/** Decodes the protocol message `type`. Lists and maps are always present; other absent fields are undefined. */
export function decodeMessage(type, bytes) {
  const fields = fieldsByNumber.get(type);
  const result = {};
  for (const { name, kind } of fields.values()) {
    if (kind === list) result[name] = [];
    else if (kind === map) result[name] = Object.create(null);
  }
  const reader = new Reader(bytes);
  while (!reader.done) {
    const tag = Number(reader.varint());
    const wire = tag & 7;
    const raw = reader.value(wire);
    const known = fields.get(tag >>> 3);
    if (!known) continue;
    if (known.kind === list) decodeList(result[known.name], known.fieldType, wire, raw);
    else if (known.kind === map) {
      const [key, value] = decodeEntry(known.fieldType, raw);
      result[known.name][key] = value;
    } else result[known.name] = decodeValue(known.fieldType, raw);
  }
  return result;
}

/** A value as the Functions host maps it: text, bytes and fractions have a kind of their own, the rest is JSON. */
export function typedData(value) {
  if (value === null) return {};
  if (typeof value === 'string') return { string: value };
  if (Buffer.isBuffer(value)) return { bytes: value };
  if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) return { double: value };
  return {
    json: JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item)),
  };
}
