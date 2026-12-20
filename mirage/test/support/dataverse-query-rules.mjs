// An invented schema behind a running local Dataverse Web API, for tests that check query rules over loopback HTTP:
// widgets made by a maker, with parts below them, tags linked many-to-many, a currency, a choice, an image and a file.
import { emptyState } from '../../lib/data.mjs';
import { jsonOf, signedInDataverse } from './signed-in-dataverse.mjs';

export const APP = '10000000-0000-4000-8000-0000000000a1';
export const MAKER = (n) => `30000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const WIDGET = (n) => `40000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const PART = (n) => `50000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const TAG = (n) => `60000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const CURRENCY = '70000000-0000-4000-8000-000000000001';
let secrets = 0;

const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });

function state() {
  const s = emptyState();
  s.mappings.maker = {
    logicalName: 'maker',
    entitySet: 'makers',
    idColumn: 'makerid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: { name: text, region: text, rating: { dataverseType: 'int' } },
    relationships: { maker_widgets: { entity: 'widget', from: 'makerid', to: 'makerid', many: true } },
  };
  s.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: {
      name: text,
      note: text,
      qty: { dataverseType: 'int' },
      size: { dataverseType: 'int' },
      lang: { dataverseType: 'int' },
      amount: { dataverseType: 'decimal' },
      price: { dataverseType: 'money' },
      transactioncurrencyid: lookup('transactioncurrency'),
      kind: {
        dataverseType: 'picklist',
        options: [
          { value: 1, label: 'Zinc' },
          { value: 2, label: 'Brass' },
        ],
      },
      photo: { dataverseType: 'image', canStoreFullImage: true },
      doc: { dataverseType: 'file', MaxSizeInKB: 64 },
      stamp: { dataverseType: 'datetime' },
      makerid: lookup('maker'),
    },
    relationships: {
      makerid: { entity: 'maker', from: 'makerid', to: 'makerid', many: false },
      widget_parts: { entity: 'part', from: 'widgetid', to: 'widgetid', many: true },
      widget_tags: {
        entity: 'tag',
        from: 'widgetid',
        to: 'tagid',
        many: true,
        intersect: { entity: 'widget_tag', from: 'widgetid', to: 'tagid' },
      },
    },
  };
  s.mappings.part = {
    logicalName: 'part',
    entitySet: 'parts',
    idColumn: 'partid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: { name: text, rank: { dataverseType: 'int' }, widgetid: lookup('widget') },
    relationships: { widgetid: { entity: 'widget', from: 'widgetid', to: 'widgetid', many: false } },
  };
  s.mappings.tag = {
    logicalName: 'tag',
    entitySet: 'tags',
    idColumn: 'tagid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: { name: text },
  };
  s.mappings.widget_tag = {
    logicalName: 'widget_tag',
    entitySet: 'widget_tags',
    idColumn: 'widget_tagid',
    fields: { widgetid: lookup('widget'), tagid: lookup('tag') },
  };
  s.tables.maker = [
    { makerid: MAKER(1), name: 'Acme', region: 'North', rating: 5 },
    { makerid: MAKER(2), name: 'Bolt', region: 'South', rating: null },
  ];
  s.tables.widget = [
    { widgetid: WIDGET(1), name: 'w1', note: null, qty: 1, size: 1, lang: -1, amount: 1.5, kind: 1, makerid: MAKER(1) },
    {
      widgetid: WIDGET(2),
      name: 'w2',
      note: 'n2',
      qty: 2,
      size: 3,
      lang: 1033,
      amount: 2.5,
      kind: 2,
      makerid: MAKER(1),
    },
    {
      widgetid: WIDGET(3),
      name: 'w3',
      note: 'n3',
      qty: null,
      size: 3,
      lang: null,
      amount: null,
      kind: 1,
      makerid: MAKER(2),
    },
  ];
  s.tables.part = [
    { partid: PART(1), name: 'p1', rank: 1, widgetid: WIDGET(1) },
    { partid: PART(2), name: 'p2', rank: 2, widgetid: WIDGET(1) },
    { partid: PART(3), name: 'p3', rank: 3, widgetid: WIDGET(2) },
  ];
  s.tables.tag = [{ tagid: TAG(1), name: 't1' }];
  s.tables.widget_tag = [{ widget_tagid: '80000000-0000-4000-8000-000000000001', widgetid: WIDGET(1), tagid: TAG(1) }];
  return s;
}

/**
 * Starts the API over the invented schema (`configure(state)` may change it first) with one System Administrator
 * application. `get(path, headers)` answers `{ status, headers, text, json }` for a path below /api/data/v9.2/.
 */
export async function queryRulesApi(t, { configure } = {}) {
  const variable = `PAQ_QUERY_RULES_SECRET_${process.pid}_${++secrets}`;
  const s = state();
  configure?.(s);
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: variable,
    state: s,
    settings: { tds: { enabled: false } },
  });
  const base = `${api.origin}/api/data/v9.2/`;
  const send = async (path, { headers, ...init } = {}) => {
    const response = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...headers } });
    const body = await response.text();
    const json = jsonOf(body);
    return { status: response.status, headers: response.headers, text: body.replaceAll(base, ''), json };
  };
  const get = (path, headers = {}) => send(path, { headers });
  const request = (method, path, body) =>
    send(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { store, api, get, request, base };
}

/**
 * The widgets path of a FetchXML read of the names under one condition: a value attribute, or one <value> per item of an
 * array.
 */
export const conditionPath = (attribute, operator, value) =>
  `widgets?${fetchXml(
    `<attribute name="name"/><order attribute="name"/><filter><condition attribute="${attribute}" operator="${operator}"${
      Array.isArray(value)
        ? `>${value.map((item) => `<value>${item}</value>`).join('')}</condition>`
        : ` value="${value}"/>`
    }</filter>`,
  )}`;

/** The FetchXML query string of an entity body: `widgets?` + fetch(...). */
export const fetchXml = (body, attributes = '', entity = 'widget') =>
  `fetchXml=${encodeURIComponent(`<fetch${attributes}><entity name="${entity}">${body}</entity></fetch>`)}`;
