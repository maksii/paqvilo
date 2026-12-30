// Test support for the loopback Azure endpoints: providers over a bare store, a REST client that signs requests by the
// published rules (written apart from the endpoint's own code) and a small AMQP 1.0 client that shows every frame it gets.
import http from 'node:http';
import net from 'node:net';
import { createHmac } from 'node:crypto';
import {
  AMQP_HEADER,
  CODE,
  decodeMessage,
  described,
  encodeMessage,
  frame,
  readFrame,
  SASL_HEADER,
  sym,
  uint,
} from '../../lib/amqp-client.mjs';
import { connectionSettings } from '../../lib/connection-settings.mjs';
import { DataStore, emptyState } from '../../lib/data.mjs';
import { closeProviders, composeProviders } from '../../lib/organization-providers.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

/** `Name=value;` pairs of a connection string; a value may contain `=`. */
export const parts = (text) =>
  Object.fromEntries(
    text
      .split(';')
      .filter(Boolean)
      .map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]),
  );

/** Providers with started endpoints over a bare store, or over `options.store`. */
export async function startEndpoints(
  t,
  { providers = {}, connections, clock, stateDirectory = null, ...options } = {},
) {
  const store = options.store ?? (await new DataStore({ state: emptyState(), ...(clock ? { clock } : {}) }).init());
  const notes = [];
  const composed = await composeProviders({
    store,
    config: {
      providers: { azureEndpoints: true, ...providers },
      ...(connections ? { connections: connectionSettings(connections) } : {}),
    },
    stateDirectory,
    ...(clock ? { clock } : {}),
    diagnostic: (note) => notes.push(note),
  });
  ownedFixture(t).add(() => closeProviders(composed));
  await composed.azureEndpoints?.start();
  const { storage, serviceBus } = composed.azureEndpoints?.connectionStrings() ?? {};
  return {
    store,
    notes,
    providers: composed,
    endpoints: composed.azureEndpoints,
    broker: composed.messaging.broker,
    ...(storage ? restClients(storage) : {}),
    ...(serviceBus ? { serviceBus: parts(serviceBus) } : {}),
  };
}

/** { blob, queue, table }: request functions for a storage connection string. */
export function restClients(connectionString) {
  const { AccountName: account, AccountKey: key, ...endpoints } = parts(connectionString);
  const client = (service, endpoint) => (method, path, options) =>
    signedRequest({ service, endpoint, account, key, method, path, ...options });
  return {
    account,
    blob: client('blob', endpoints.BlobEndpoint),
    queue: client('queue', endpoints.QueueEndpoint),
    table: client('table', endpoints.TableEndpoint),
  };
}

const sign = (key, text) => createHmac('sha256', Buffer.from(key, 'base64')).update(text, 'utf8').digest('base64');
export const signText = sign;

// https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key
function sharedKey({ account, key, method, url, headers }) {
  const signed = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const at = (name) => signed[name] ?? '';
  const lines = [
    method,
    at('content-encoding'),
    at('content-language'),
    at('content-length') === '0' ? '' : at('content-length'),
    at('content-md5'),
    at('content-type'),
    '',
    at('if-modified-since'),
    at('if-match'),
    at('if-none-match'),
    at('if-unmodified-since'),
    at('range'),
  ];
  for (const name of Object.keys(signed).sort()) if (name.startsWith('x-ms-')) lines.push(`${name}:${signed[name]}`);
  lines.push(`/${account}${url.pathname}`);
  for (const name of [...new Set(url.searchParams.keys())].sort())
    lines.push(`${name.toLowerCase()}:${url.searchParams.getAll(name).sort().join(',')}`);
  return `SharedKey ${account}:${sign(key, lines.join('\n'))}`;
}
// The Tables client signs with Shared Key Lite: the date and the resource.
const sharedKeyLite = ({ account, key, url, headers }) => {
  const comp = url.searchParams.get('comp');
  const resource = `/${account}${url.pathname}${comp ? `?comp=${comp}` : ''}`;
  return `SharedKeyLite ${account}:${sign(key, `${headers['x-ms-date']}\n${resource}`)}`;
};

/** → { status, reason, headers, text, bytes, json() }. authorization: a header value, or null to send none. */
export async function signedRequest({
  service,
  endpoint,
  account,
  key,
  method,
  path = '',
  headers = {},
  body = '',
  ...rest
}) {
  const url = new URL(`${endpoint}${path}`);
  const content = Buffer.from(body);
  const sent = {
    'x-ms-date': new Date().toUTCString(),
    'x-ms-version': '2021-12-02',
    'content-length': String(content.length),
    ...headers,
  };
  const authorization =
    rest.authorization === undefined
      ? (service === 'table' ? sharedKeyLite : sharedKey)({ account, key, method, url, headers: sent })
      : rest.authorization;
  if (authorization) sent.authorization = authorization;
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers: sent, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode,
          reason: response.statusMessage,
          headers: response.headers,
          bytes,
          text: bytes.toString('utf8'),
          json: () => JSON.parse(bytes.toString('utf8')),
        });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(content);
  });
}

const CHUNK = 60_000; // payload bytes of one frame, whose limit is 64 KiB
const GUARD_MS = 20_000; // hang guard only

/**
 * One AMQP connection and session. link() attaches; every incoming performative is kept in `frames` and next(match) waits for
 * the first one that match accepts and removes it.
 */
export async function amqpConnection(t, { port, mechanism = 'MSSBCBS', response = Buffer.alloc(0) }) {
  const socket = net.connect({ host: '127.0.0.1', port });
  ownedFixture(t).add(() => socket.destroy());
  const frames = [],
    waiting = new Set();
  let input = Buffer.alloc(0),
    closed = false,
    handles = 0,
    transfers = 0;
  const settle = () => {
    for (const wait of waiting) wait();
  };
  socket.on('error', () => {});
  socket.on('close', () => {
    closed = true;
    settle();
  });
  socket.on('data', (chunk) => {
    input = Buffer.concat([input, chunk]);
    for (;;) {
      if (input.length >= 8 && input.subarray(0, 4).toString() === 'AMQP') {
        frames.push({ header: input.subarray(0, 8) });
        input = input.subarray(8);
        continue;
      }
      const item = readFrame(input, 1024 * 1024);
      if (!item) break;
      input = input.subarray(item.size);
      if (item.performative)
        frames.push({ code: item.performative.descriptor, fields: item.performative.value, payload: item.payload });
    }
    settle();
  });
  function next(match) {
    return new Promise((resolve, reject) => {
      const guard = setTimeout(() => finish(() => reject(new Error('No matching AMQP frame arrived.'))), GUARD_MS);
      function finish(done) {
        clearTimeout(guard);
        waiting.delete(look);
        done();
      }
      function look() {
        const index = frames.findIndex(match);
        if (index >= 0) return finish(() => resolve(frames.splice(index, 1)[0]));
        if (closed) finish(() => reject(new Error('The connection closed.')));
      }
      waiting.add(look);
      look();
    });
  }
  const code = (value) => (item) => item.code === value;
  const send = (channel, performative, payload) => socket.write(frame(0, channel, performative, payload));

  socket.write(SASL_HEADER);
  await next((item) => item.header);
  const mechanisms = (await next(code(CODE.saslMechanisms))).fields[0];
  socket.write(frame(1, 0, described(CODE.saslInit, [sym(mechanism), response])));
  const outcome = (await next(code(CODE.saslOutcome))).fields[0];
  if (outcome !== 0) return { mechanisms, outcome };
  socket.write(AMQP_HEADER);
  await next((item) => item.header);
  send(0, described(CODE.open, ['test-client', '127.0.0.1']));
  send(0, described(CODE.begin, [null, uint(0), uint(5000), uint(5000)]));
  await next(code(CODE.begin));

  /** Attaches a link; filter is the source's filter map, properties are those of the link, and coordinator targets the transaction controller. → { attach, detach?, send(payload), grant(credit), receive(), settle(id, state) } */
  async function link(
    address,
    {
      role = 'receiver',
      settled = false,
      target = null,
      name = `link-${handles}`,
      filter,
      properties,
      coordinator,
    } = {},
  ) {
    const handle = handles++,
      receiver = role === 'receiver';
    const terminus = (kind, value) =>
      described(kind, filter && kind === CODE.source ? [value, ...Array(6).fill(null), filter] : [value]);
    send(
      0,
      described(CODE.attach, [
        name,
        uint(handle),
        receiver,
        settled ? 1 : 0,
        0,
        terminus(CODE.source, receiver ? address : null),
        coordinator ? described(CODE.coordinator, [null]) : terminus(CODE.target, receiver ? target : address),
        null,
        null,
        receiver ? null : uint(0),
        ...(properties ? [null, null, null, properties] : []),
      ]),
    );
    const attach = (await next((item) => item.code === CODE.attach && item.fields[0] === name)).fields;
    const refused = attach[receiver ? 5 : 6] == null;
    if (refused) {
      const detach = await next((item) => item.code === CODE.detach && item.fields[0] === handle);
      return { attach, error: detach.fields[2]?.value ?? null };
    }
    let received = 0;
    return {
      attach,
      transfer(payload, { format = 0 } = {}) {
        const id = transfers++;
        for (let start = 0; start === 0 || start < payload.length; start += CHUNK) {
          const more = start + CHUNK < payload.length,
            head = [uint(handle), uint(id), Buffer.from([id]), uint(format), false, more];
          send(0, described(CODE.transfer, head), payload.subarray(start, start + CHUNK));
        }
        return id;
      },
      async send(payload, options) {
        const id = this.transfer(payload, options);
        const { fields } = await next(
          (item) => item.code === CODE.disposition && item.fields[0] && item.fields[1] === id,
        );
        return fields[4];
      },
      grant(credit, { drain = false } = {}) {
        const flow = [uint(0), uint(5000), uint(transfers), uint(5000), uint(handle), uint(received), uint(credit)];
        send(0, described(CODE.flow, [...flow, null, drain]));
      },
      async receive() {
        const chunks = [];
        let first = null,
          more = true;
        while (more) {
          const item = await next((entry) => entry.code === CODE.transfer && entry.fields[0] === handle);
          first ??= item.fields;
          more = item.fields[5] === true;
          chunks.push(item.payload);
        }
        received += 1;
        const payload = Buffer.concat(chunks);
        return { id: first[1], tag: first[2], settled: first[4], ...decodeMessage(payload), payload };
      },
      detach: () => send(0, described(CODE.detach, [uint(handle), true])),
      detached: () => next((item) => item.code === CODE.detach && item.fields[0] === handle),
      drained: () => next((item) => item.code === CODE.flow && item.fields[4] === handle && item.fields[8] === true),
      async settle(id, state) {
        send(0, described(CODE.disposition, [true, uint(id), uint(id), false, state]));
        const { fields } = await next(
          (item) => item.code === CODE.disposition && !item.fields[0] && item.fields[1] === id,
        );
        return fields[4];
      },
    };
  }
  /** Opens a request/response pair on $cbs or <entity>/$management: call(application properties, body) → the reply. byName:
   * the reply link has no target address, so requests name the link itself, as the client for Node.js does on $cbs. */
  async function requests(address, { byName = false } = {}) {
    const replyTo = `replies-${handles}`;
    const sender = await link(address, { role: 'sender' });
    const receiver = await link(address, byName ? { name: replyTo } : { target: replyTo });
    receiver.grant?.(50);
    let count = 0;
    return {
      sender,
      receiver,
      async call(applicationProperties, body) {
        const id = `request-${count++}`;
        await sender.send(encodeMessage({ properties: [id, null, null, null, replyTo], applicationProperties, body }));
        return receiver.receive();
      },
    };
  }
  return { mechanisms, outcome, link, requests, frames, send: (performative) => send(0, performative) };
}

/** A SharedAccessSignature token for a resource, as the SDKs make it. */
export function busToken(resource, { key, keyName = 'RootManageSharedAccessKey', expires = Date.now() + 600_000 }) {
  const uri = encodeURIComponent(resource),
    expiry = Math.floor(expires / 1000);
  const signature = createHmac('sha256', key).update(`${uri}\n${expiry}`).digest('base64');
  return `SharedAccessSignature sr=${uri}&sig=${encodeURIComponent(signature)}&se=${expiry}&skn=${keyName}`;
}
export const SAS_TOKEN_TYPE = 'servicebus.windows.net:sastoken';
