// An invented schema behind a running local Dataverse Web API, for tests that address rows by key over loopback HTTP:
// widgets with an alternate key on their code, a file and an image column and an owner, with parts below them. Requests go
// out through node:http so a path reaches the listener as it is written (fetch would rewrite a backslash or a dot segment).
import http from 'node:http';
import { emptyState } from '../../lib/data.mjs';
import { jsonOf, signedInDataverse } from './signed-in-dataverse.mjs';

export const APP = '10000000-0000-4000-8000-0000000000b1';
export const WIDGET = (n) => `40000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const PART = (n) => `50000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const MISSING = '4fffffff-0000-4000-8000-0000000000ff';
export const ROOT = '/api/data/v9.2/';
let secrets = 0;

const text = { dataverseType: 'nvarchar' };

function state() {
  const s = emptyState();
  s.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    nameColumn: 'name',
    schemaComplete: true,
    alternateKeys: [{ name: 'code_key', attributes: ['code'] }],
    fields: {
      name: text,
      code: text,
      note: text,
      qty: { dataverseType: 'int' },
      doc: { dataverseType: 'file', MaxSizeInKB: 64 },
      photo: { dataverseType: 'image', canStoreFullImage: false },
      ownerid: { dataverseType: 'owner' },
    },
    relationships: {
      widget_parts: { entity: 'part', from: 'widgetid', to: 'widgetid', many: true },
    },
  };
  s.mappings.part = {
    logicalName: 'part',
    entitySet: 'parts',
    idColumn: 'partid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: { name: text, rank: { dataverseType: 'int' }, widgetid: { dataverseType: 'lookup', targets: ['widget'] } },
    relationships: { widgetid: { entity: 'widget', from: 'widgetid', to: 'widgetid', many: false } },
  };
  s.tables.widget = [
    { widgetid: WIDGET(1), name: 'w1', code: 'c-1', note: null, qty: 1 },
    { widgetid: WIDGET(2), name: 'w2', code: 'c-2', note: 'n2', qty: 2 },
  ];
  s.tables.part = [
    { partid: PART(1), name: 'p1', rank: 1, widgetid: WIDGET(1) },
    { partid: PART(2), name: 'p2', rank: 2, widgetid: null },
  ];
  return s;
}

function request(origin, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    const req = http.request({ host: url.hostname, port: url.port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Starts the API over the invented schema (`configure(state)` may change it first) with one System Administrator
 * application. `send(method, path, { body, headers, anonymous })` sends `path` below /api/data/v9.2/ as written and answers
 * `{ status, headers, text, json, bytes }`; a body that is not a Buffer or a string is sent as JSON.
 */
export async function keyRulesApi(t, { configure, metadataDocument } = {}) {
  const variable = `PAQ_KEY_RULES_SECRET_${process.pid}_${++secrets}`;
  const s = state();
  configure?.(s);
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: variable,
    state: s,
    settings: { tds: { enabled: false } },
    metadataDocument,
  });
  const send = async (method, path, { body, headers = {}, anonymous = false } = {}) => {
    const json = body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string';
    const payload = json ? JSON.stringify(body) : body;
    const answer = await request(
      api.origin,
      method,
      ROOT + path,
      {
        ...(anonymous ? {} : { authorization: `Bearer ${token}` }),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
      payload,
    );
    const text = answer.bytes.toString('utf8');
    const parsed = jsonOf(text);
    return { ...answer, text, json: parsed };
  };
  const rows = (table) => store.state.tables[table];
  return { store, api, send, rows, base: `${api.origin}${ROOT}` };
}

/** The error of an answer as [status, code, message]. */
export const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
