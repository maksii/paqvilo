// A hand-built TDS 8 client for the TDS endpoint suites (dataverse-tds-protocol, dataverse-tds-integration, trace-tds): TLS
// first with ALPN tds/8.0 against a loopback certificate, PRELOGIN, LOGIN7 with a FEDAUTH access token, SQL_BATCH and RPC.
// Replies are read whole: the assertions search their bytes or read their result sets with readTdsReply.
import { once } from 'node:events';
import tls from 'node:tls';
import { TDS, createMessageReader, encodePrelogin, writeMessage } from '../../lib/dataverse-tds-framing.mjs';
import { decodeTypedValue, encodeTypedValue } from '../../lib/dataverse-tds-types.mjs';

export const utf16 = (value) => Buffer.from(value, 'utf16le');
const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

// LOGIN7 (MS-TDS 2.2.6.4): the 94-byte fixed header, UTF-16LE variable data, and a FeatureExt with FEDAUTH (SecurityToken,
// library 1) carrying the access token.
export function login7({ user = 'tester', database = 'org', application = 'paqvilo-test', token }) {
  const fixed = Buffer.alloc(94);
  fixed.writeUInt32LE(0x74000004, 4);
  fixed.writeUInt32LE(4096, 8);
  fixed.writeUInt8(0x10, 27); // OptionFlags3: FeatureExt present
  const variable = [];
  let at = 94;
  const put = (slot, value) => {
    const data = utf16(value);
    fixed.writeUInt16LE(at, slot);
    fixed.writeUInt16LE(value.length, slot + 2);
    variable.push(data);
    at += data.length;
  };
  put(36, 'client-host');
  put(40, user);
  put(48, application);
  put(52, 'mirage');
  put(60, application + '-lib');
  put(68, database);
  const tokenBytes = utf16(token);
  const fedAuthData = Buffer.concat([Buffer.from([0x03]), u32(tokenBytes.length), tokenBytes]); // options (lib 1 << 1 | echo), token
  const feature = Buffer.concat([Buffer.from([0x02]), u32(fedAuthData.length), fedAuthData, Buffer.from([0xff])]);
  fixed.writeUInt16LE(at, 56); // ibExtension: where the FeatureExt pointer DWORD sits
  variable.push(u32(at + 4), feature);
  const body = Buffer.concat([fixed, ...variable]);
  body.writeUInt32LE(body.length, 0);
  return body;
}

// SQL_BATCH: ALL_HEADERS with a transaction descriptor, then UTF-16LE text.
export function sqlBatch(sql) {
  const headers = Buffer.alloc(22);
  headers.writeUInt32LE(22, 0);
  headers.writeUInt32LE(18, 4);
  headers.writeUInt16LE(2, 8);
  headers.writeUInt32LE(1, 18);
  return Buffer.concat([headers, utf16(sql)]);
}

// A TDS 8 connection trusting only ca: send(type, payload) writes one message, next() resolves with the next whole reply
// payload.
export async function connectTds(port, ca) {
  const socket = tls.connect({ host: '127.0.0.1', port, ALPNProtocols: ['tds/8.0'], ca });
  socket.on('error', () => {});
  await once(socket, 'secureConnect');
  const queue = [];
  const waiting = [];
  socket.on(
    'data',
    createMessageReader((type, payload) => {
      const resume = waiting.shift();
      if (resume) resume(payload);
      else queue.push(payload);
    }),
  );
  return {
    socket,
    send: (type, payload) => writeMessage(socket, type, payload),
    next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiting.push(resolve))),
    close: () => socket.destroy(),
  };
}

// PRELOGIN (encryption on, FEDAUTH required), then LOGIN7 with the token: the client and the login reply.
export async function tdsLogin(port, token, ca, application) {
  const client = await connectTds(port, ca);
  client.send(
    TDS.PRELOGIN,
    encodePrelogin({ version: Buffer.from([12, 0, 0, 0, 0, 0]), encryption: 0x01, fedAuthRequired: 0x01 }),
  );
  await client.next();
  client.send(TDS.LOGIN7, login7({ token, application }));
  return { client, reply: await client.next() };
}

// One SQL batch: resolves with its whole reply.
export function tdsQuery(client, sql) {
  client.send(TDS.SQL_BATCH, sqlBatch(sql));
  return client.next();
}

// One sp_executesql RPC: resolves with its whole reply. params: [{ name, type, value, ... }], typed as a column of
// dataverse-tds-types.mjs.
export function tdsRpc(client, sql, params) {
  const word = (value) => {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(value);
    return bytes;
  };
  const argument = (name, column, value) =>
    Buffer.concat([Buffer.from([name.length]), utf16(name), Buffer.from([0]), encodeTypedValue(column, value)]);
  const declaration = params.map(({ name, type }) => `${name} ${type}`).join(', ');
  const payload = Buffer.concat([
    sqlBatch(''),
    word(0xffff),
    word(10), // sp_executesql
    word(0),
    argument('', { type: 'nvarchar' }, sql),
    argument('', { type: 'nvarchar' }, declaration),
    ...params.map(({ name, value, ...column }) => argument(name, column, value)),
  ]);
  client.send(TDS.RPC, payload);
  return client.next();
}

const TYPE_INFO_SIZE = { 0x28: 1, 0x6a: 4, 0x6c: 4, 0xe7: 8 };
// The result sets of a reply: { columns: [{ name, id, max }], rows } each. id is the wire type (0xe7 nvarchar, 0xa7
// varchar), max is set for a (max) column, and a row holds what decodeTypedValue reads. An ERROR token rejects.
export function readTdsReply(reply) {
  const sets = [];
  let at = 0;
  const columnsAt = () => {
    const count = reply.readUInt16LE(at);
    at += 2;
    return Array.from({ length: count === 0xffff ? 0 : count }, () => {
      const start = at + 6;
      const info = reply.subarray(start, start + (TYPE_INFO_SIZE[reply[start]] ?? 2));
      const nameAt = start + info.length;
      const name = reply.toString('utf16le', nameAt + 1, nameAt + 1 + reply[nameAt] * 2);
      at = nameAt + 1 + reply[nameAt] * 2;
      return { name, id: info[0], max: info[0] === 0xe7 && info.readUInt16LE(1) === 0xffff, info };
    });
  };
  while (at < reply.length) {
    const token = reply[at++];
    if (token === 0x81) sets.push({ columns: columnsAt(), rows: [] });
    else if (token === 0xd1) {
      const set = sets.at(-1);
      set.rows.push(
        set.columns.map(({ info }) => {
          const typed = decodeTypedValue(Buffer.concat([info, reply.subarray(at)]));
          at += typed.next - info.length;
          return typed.value;
        }),
      );
    } else if (token === 0xaa) {
      const length = reply.readUInt16LE(at + 8) * 2;
      throw Object.assign(new Error(reply.toString('utf16le', at + 10, at + 10 + length)), {
        number: reply.readInt32LE(at + 2),
      });
    } else if (token === 0x79) at += 4;
    else at += 12; // DONE, DONEPROC, DONEINPROC
  }
  return sets;
}
