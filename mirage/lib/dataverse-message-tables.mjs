// The request and response definitions of SDK messages: sdkmessagepair, sdkmessagerequest, sdkmessagerequestfield,
// sdkmessageresponse and sdkmessageresponsefield, which code generators read (Early Bound Generator, pac modelbuilder).
// Read-only. dataverse-sdk-message-definitions.json holds the platform messages of the catalogue as a live organization
// returned them (FetchXML reads, 2026-12-04). The rows of custom APIs are computed from the customapi rows by the rules
// those reads show: two pairs per API, one per endpoint; a Target field in position 0 for an API bound to a record, none for
// one bound to a table; binding information on the api/data side only. No live API had a Float or Money value.
import fs from 'node:fs';
import { customMessageRows, messageParametersOf, messagePropertiesOf } from './custom-process-actions.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { bindOrganizationMapEntry } from './store-hooks.mjs';

const NAMESPACE = '5f0a5bd9-0c5e-4d55-9b0e-6d6f2a6b7c11';
const FILE = new URL('./dataverse-sdk-message-definitions.json', import.meta.url);
const ENDPOINTS = ['2011/Organization.svc', 'api/data'];
const CORE = 'mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089';
const SDK = 'Microsoft.Xrm.Sdk, Version=9.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35';
const REFERENCE = `Microsoft.Xrm.Sdk.EntityReference, ${SDK}`;
// By type code (customapirequestparameter.type and customapiresponseproperty.type).
const CLR = [
  `System.Boolean, ${CORE}`,
  `System.DateTime, ${CORE}`,
  `System.Decimal, ${CORE}`,
  `Microsoft.Xrm.Sdk.Entity, ${SDK}`,
  `Microsoft.Xrm.Sdk.EntityCollection, ${SDK}`,
  REFERENCE,
  `System.Double, ${CORE}`,
  `System.Int32, ${CORE}`,
  `Microsoft.Xrm.Sdk.Money, ${SDK}`,
  `Microsoft.Xrm.Sdk.OptionSetValue, ${SDK}`,
  `System.String, ${CORE}`,
  `System.String[], ${CORE}`,
  `System.Guid, ${CORE}`,
];
const lookup = (table) => ({ dataverseType: 'lookup', lookupTargets: [table] });
const TEXT = { dataverseType: 'nvarchar' };
const INT = { dataverseType: 'int' };
const TABLES = {
  sdkmessagepair: {
    sdkmessageid: lookup('sdkmessage'),
    namespace: TEXT,
    endpoint: TEXT,
    sdkmessagebindinginformation: TEXT,
    customizationlevel: INT,
  },
  sdkmessagerequest: {
    sdkmessagepairid: lookup('sdkmessagepair'),
    name: TEXT,
    primaryobjecttypecode: TEXT,
    customizationlevel: INT,
  },
  sdkmessagerequestfield: {
    sdkmessagerequestid: lookup('sdkmessagerequest'),
    name: TEXT,
    publicname: TEXT,
    clrparser: TEXT,
    parser: TEXT,
    parameterbindinginformation: TEXT,
    optional: { dataverseType: 'bit' },
    position: INT,
    customizationlevel: INT,
  },
  sdkmessageresponse: { sdkmessagerequestid: lookup('sdkmessagerequest'), customizationlevel: INT },
  sdkmessageresponsefield: {
    sdkmessageresponseid: lookup('sdkmessageresponse'),
    name: TEXT,
    publicname: TEXT,
    value: TEXT,
    clrformatter: TEXT,
    formatter: TEXT,
    position: INT,
    parameterbindinginformation: TEXT,
    customizationlevel: INT,
  },
};

// By binding type (customapi.bindingtype).
const SCOPES = { 1: 'Entity', 2: 'EntitySet' };

function bindingOf(api, typeCodes) {
  const table = api.boundentitylogicalname || null;
  const kind = table ? Number(api.bindingtype ?? 0) : 0;
  const code = kind ? typeCodes.get(table) : null;
  return {
    table: kind ? table : 'none',
    record: kind === 1,
    information: code ? `${SCOPES[kind]}:${code}` : null,
  };
}

const targetField = (web) => ({
  name: 'Target',
  clrparser: REFERENCE,
  parser: REFERENCE,
  parameterbindinginformation: web ? 'Bound:TRUE' : null,
  optional: false,
  position: 0,
});

const emptyRows = () => Object.fromEntries(Object.keys(TABLES).map((table) => [table, []]));

// Adds one pair with its request and response. `response` is null for a message that answers nothing.
function addDefinition(rows, key, { pair, request, requestFields, response, level }) {
  const add = (table, suffix, row) => {
    const id = uuidV5(NAMESPACE, `${table}:${key}${suffix}`);
    rows[table].push({ [`${table}id`]: id, ...row, customizationlevel: level });
    return id;
  };
  const sdkmessagepairid = add('sdkmessagepair', '', pair);
  const sdkmessagerequestid = add('sdkmessagerequest', '', { sdkmessagepairid, ...request });
  for (const field of requestFields)
    add('sdkmessagerequestfield', `:${field.name}`, { sdkmessagerequestid, publicname: null, ...field });
  if (!response) return;
  const sdkmessageresponseid = add('sdkmessageresponse', '', { sdkmessagerequestid });
  for (const field of response)
    add('sdkmessageresponsefield', `:${field.name}`, { sdkmessageresponseid, publicname: null, ...field });
}

const cells = (text) =>
  text
    .split('|')
    .filter(Boolean)
    .map((row) => row.split(' ').map((cell) => (cell === '-' ? null : cell)));

function platformRows(messages) {
  const file = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const requests = file.requests.map((text) =>
    cells(text).map(([name, type, optional, position, parameterbindinginformation = null]) => ({
      name,
      clrparser: file.types[type],
      parser: null,
      parameterbindinginformation,
      optional: optional === '1',
      position: Number(position),
    })),
  );
  const responses = file.responses.map((text) =>
    cells(text).map(([name, type, position, value, parameterbindinginformation = null]) => ({
      name,
      value: value ?? name,
      clrformatter: file.types[type],
      formatter: null,
      parameterbindinginformation,
      position: Number(position),
    })),
  );
  const rows = emptyRows();
  for (const [name, text] of Object.entries(file.messages))
    for (const [index, pair] of cells(text).entries()) {
      const [endpoint, namespace, request, response, table, requestName, binding = null] = pair;
      addDefinition(rows, `${name}:${index}`, {
        pair: {
          sdkmessageid: messages.get(name),
          namespace: file.namespaces[namespace],
          endpoint: file.endpoints[endpoint],
          sdkmessagebindinginformation: binding,
        },
        request: { name: requestName ?? name, primaryobjecttypecode: table ?? 'none' },
        requestFields: requests[request],
        response: responses[response] ?? null,
        level: 0,
      });
    }
  return rows;
}

function customApiRows(store, messages, definitions) {
  const rows = emptyRows();
  const typeCodes = new Map(definitions.map((table) => [table.LogicalName, table.ObjectTypeCode]));
  for (const api of customMessageRows(store).filter((row) => messages.has(row.uniquename))) {
    const name = api.uniquename;
    const binding = bindingOf(api, typeCodes);
    const parameters = messageParametersOf(store, api).map((row, index) => ({
      name: row.uniquename,
      clrparser: CLR[Number(row.type)],
      parser: CLR[Number(row.type)],
      parameterbindinginformation: null,
      optional: row.isoptional === true,
      position: index + 1,
    }));
    const response = messagePropertiesOf(store, api).map((row, index) => ({
      name: row.uniquename,
      value: row.uniquename,
      clrformatter: CLR[Number(row.type)],
      formatter: CLR[Number(row.type)],
      parameterbindinginformation: null,
      position: index + 1,
    }));
    for (const endpoint of ENDPOINTS) {
      const web = endpoint === 'api/data';
      addDefinition(rows, `${name}:${endpoint}`, {
        pair: {
          sdkmessageid: messages.get(name),
          namespace: 'http://schemas.microsoft.com/xrm/2011/new/',
          endpoint,
          sdkmessagebindinginformation: web ? binding.information : null,
        },
        request: { name, primaryobjecttypecode: binding.table },
        requestFields: binding.record ? [targetField(web), ...parameters] : parameters,
        response,
        level: 1,
      });
    }
  }
  return rows;
}

function seed(store) {
  for (const [table, columns] of Object.entries(TABLES)) {
    store.state.mappings[table] = {
      logicalName: table,
      entitySet: `${table}s`,
      idColumn: `${table}id`,
      userConfigured: true,
      dataverseOnly: true,
      metadataAttributes: 'declared',
      // A copy: the state may change, and every runtime of the process reads the same constants.
      fields: { [`${table}id`]: { dataverseType: 'primarykey' }, ...structuredClone(columns) },
      relationships: {},
    };
    store.state.tables[table] = [];
  }
}

function install(api) {
  const { store } = api;
  let platform;
  let rows;
  let rowsKey;
  for (const table of Object.keys(TABLES))
    bindOrganizationMapEntry(api, 'computedTables', table, () => {
      const key = `${store.dataRevision()}|${Object.keys(store.state.mappings).length}`;
      if (key !== rowsKey) {
        const messages = new Map(store.tableRows('sdkmessage').map((row) => [row.name, row.sdkmessageid]));
        platform ??= platformRows(messages); // the ids of the platform messages never change
        const custom = customApiRows(store, messages, api.metadata.entities());
        rows = Object.fromEntries(Object.keys(TABLES).map((name) => [name, [...platform[name], ...custom[name]]]));
        rowsKey = key;
      }
      return rows[table];
    });
  return store.transact(() => seed(store));
}

const describe = () => ({
  name: 'dataverse-message-tables',
  version: 1,
  kind: 'dataverse-extension',
  level: 'behaviour',
  requires: [],
  principal: 'caller',
  stateOwner: 'store',
  lifecycle: 'per-request',
});

export const EXTENSION = {
  name: 'dataverse-message-tables',
  install,
  reset: (api) => api.store.transact(() => seed(api.store)),
  seedMappings: (api) => seed(api.store),
  describe,
};
