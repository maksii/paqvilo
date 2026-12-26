import { createHash } from 'node:crypto';
import { templateDataRecord } from './error-template-data.mjs';
import { expectedKeys } from './close-matches.mjs';

const SHA = /^[a-f0-9]{64}$/;
const KEYS = new Set([
  'version',
  'evidence',
  'metadataVersion',
  'sha256',
  'document',
  'annotatedDocument',
  'annotatedSha256',
  'undeclaredNavigations',
  'rowPropertyOrders',
  'expandedPropertyOrders',
  'linkedCollections',
  'entityDefinitions',
  'relationshipDefinitions',
]);
const NAME = /^\w{1,200}$/;
const MAXIMUM = 64 * 1024 * 1024;

function assertText(text, sha256, label, hashLabel) {
  if (typeof text !== 'string' || !text || text.length > MAXIMUM)
    throw new Error(`${label} must be CSDL text of at most 64 Mi characters`);
  if (!SHA.test(sha256) || createHash('sha256').update(text).digest('hex') !== sha256)
    throw new Error(`${hashLabel} must be the SHA256 of the document`);
}

// The navigations rows link although the document does not declare them, by table: [name, the one it follows or null] each.
function readUndeclaredNavigations(value, label) {
  if (value === undefined) return new Map();
  templateDataRecord(value, label);
  const entry = (item) =>
    Array.isArray(item) && item.length === 2 && NAME.test(item[0]) && (item[1] === null || NAME.test(item[1]));
  for (const [table, names] of Object.entries(value))
    if (!NAME.test(table) || !Array.isArray(names) || !names.every(entry))
      throw new Error(`${label} must give each table a list of [name, previous name or null]`);
  return new Map(Object.entries(value).map(([table, names]) => [table, names.map(([name, after]) => [name, after])]));
}

// The order the organization's own rows give their properties, by table, where it differs from the declaration order.
function readRowPropertyOrders(value, label) {
  if (value === undefined) return new Map();
  templateDataRecord(value, label);
  for (const [table, names] of Object.entries(value))
    if (
      !NAME.test(table) ||
      !Array.isArray(names) ||
      !names.every((name) => NAME.test(name)) ||
      new Set(names).size !== names.length
    )
      throw new Error(`${label} must give each table a list of distinct property names`);
  return new Map(Object.entries(value).map(([table, names]) => [table, Object.freeze([...names])]));
}

// Every table's definition as the organization's EntityDefinitions read answers it, in that order.
// The definitions the organization itself lists, each named by one property: its tables or its relationships.
function readDefinitions(value, name, label) {
  if (value === undefined) return null;
  if (
    !Array.isArray(value) ||
    value.length > 100000 ||
    !value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof item[name] === 'string' &&
        NAME.test(item[name]),
    )
  )
    throw new Error(`${label} must be a list of definitions, each with its ${name}`);
  return Object.freeze(value.map((item) => structuredClone(item)));
}

/**
 * An organization's captured default `$metadata` document. No Solution export holds the organization's full schema, so the
 * document is an explicit input. It is bound to the metadata version it was read at and never extends the local tables.
 */
export function validateDataverseMetadataDocument(value, label = 'dataverseMetadataDocument') {
  templateDataRecord(value, label);
  for (const key of Reflect.ownKeys(value))
    if (!KEYS.has(key)) throw new Error(`${label} has an unknown key${expectedKeys(KEYS)}`);
  if (value.version !== 1 || typeof value.evidence !== 'string' || !value.evidence.trim())
    throw new Error(`${label} requires version 1 and evidence`);
  if (typeof value.metadataVersion !== 'string' || !/^\d{1,20}$/.test(value.metadataVersion))
    throw new Error(`${label}.metadataVersion must be a bounded numeric string`);
  const { document, annotatedDocument } = value;
  assertText(document, value.sha256, `${label}.document`, `${label}.sha256`);
  // The `$metadata?annotations=true` text of the same metadata version, when the pack has it.
  if (annotatedDocument !== undefined || value.annotatedSha256 !== undefined)
    assertText(annotatedDocument, value.annotatedSha256, `${label}.annotatedDocument`, `${label}.annotatedSha256`);
  const container = document.slice(document.lastIndexOf('<EntityContainer '));
  const sets = [...container.matchAll(/<EntitySet Name="([^"<>&]+)"/g)].map(([, name]) => name);
  if (!document.includes('<edmx:Edmx ') || !sets.length)
    throw new Error(`${label}.document must be a CSDL document with entity sets`);
  return Object.freeze({
    metadataVersion: value.metadataVersion,
    document,
    annotatedDocument,
    sets: Object.freeze(sets),
    undeclaredNavigations: readUndeclaredNavigations(value.undeclaredNavigations, `${label}.undeclaredNavigations`),
    rowPropertyOrders: readRowPropertyOrders(value.rowPropertyOrders, `${label}.rowPropertyOrders`),
    linkedCollections: readRowPropertyOrders(value.linkedCollections, `${label}.linkedCollections`),
    expandedPropertyOrders: readRowPropertyOrders(value.expandedPropertyOrders, `${label}.expandedPropertyOrders`),
    entityDefinitions: readDefinitions(value.entityDefinitions, 'LogicalName', `${label}.entityDefinitions`),
    relationshipDefinitions: readDefinitions(
      value.relationshipDefinitions,
      'SchemaName',
      `${label}.relationshipDefinitions`,
    ),
  });
}

/** The one document the matching packs register, or null. */
export function collectDataverseMetadataDocument(packs = []) {
  let found = null;
  for (const pack of packs) {
    const property = Object.getOwnPropertyDescriptor(pack, 'dataverseMetadataDocument');
    if (!property) continue;
    if (!('value' in property)) throw new Error('dataverseMetadataDocument must be an explicit data property');
    if (property.value === undefined) continue;
    if (found) throw new Error('Matching packs have more than one dataverseMetadataDocument');
    found = validateDataverseMetadataDocument(property.value);
  }
  return found;
}

/** The registered document while the organization is still at the captured metadata version (its ETag), else null. */
export const currentMetadataDocument = (registered, etag) =>
  registered && etag === `"${registered.metadataVersion}"` ? registered : null;

/** The service document lists the container's entity sets in declaration order. */
export const importedServiceDocument = ({ sets }, origin, version) => ({
  '@odata.context': `${origin}/api/data/${version}/$metadata`,
  value: sets.map((name) => ({ name, kind: 'EntitySet', url: name })),
});

/** The navigations of a table in the order the registered document declares them, its base types first. */
export function documentNavigationOrder(registered) {
  return propertiesOf(registered, /<NavigationProperty Name="([^"]+)"/g);
}
/** The navigations a row of a table links: the declared ones without those of the common base, and the undeclared ones in place. */
export function documentLinkedNavigations(registered) {
  const order = documentNavigationOrder(registered);
  if (!order) return undefined;
  const linked = new Map();
  return (name) => {
    if (!linked.has(name)) {
      const common = new Set(order(COMMON_BASE));
      const names = order(name)?.filter((item) => !common.has(item));
      for (const [item, after] of (names && registered.undeclaredNavigations.get(name)) ?? [])
        if (!names.includes(item)) names.splice(names.indexOf(after) + 1, 0, item);
      linked.set(name, names);
    }
    return linked.get(name);
  };
}
/** The collection-valued navigations of a table in the order its rows link them, where the document's pack states them. */
export const documentLinkedCollections = (registered) => (name) => registered?.linkedCollections?.get(name);
/**
 * The property order of a table in the registered document, its base types first: the order every JSON row is written in.
 * It also holds for a document of an earlier metadata version. The rows of a table may hold a column the document leaves
 * out: an organization has its number counters, and more columns below an expansion than in its own read (live open24
 * star.010).
 */
export function documentPropertyOrder(registered) {
  const declared = propertiesOf(registered, /<Property Name="([^"]+)"/g);
  if (!declared || !(registered.rowPropertyOrders?.size || registered.expandedPropertyOrders?.size)) return declared;
  // A table whose rows were read in another order ranks the properties they hold that way, the others after them.
  const orders = new Map();
  return (name, { expanded = false } = {}) => {
    const order = declared(name);
    const below = expanded && registered.expandedPropertyOrders?.get(name);
    const rows = below || registered.rowPropertyOrders?.get(name);
    if (!order || !rows) return order;
    const key = `${below ? 'expanded' : 'row'}:${name}`;
    if (!orders.has(key)) {
      const held = new Set(rows);
      orders.set(key, [...rows, ...order.filter((item) => !held.has(item))]);
    }
    return orders.get(key);
  };
}
const COMMON_BASE = 'crmbaseentity';
// Operations the platform answers on a user without declaring them.
const UNDECLARED_OPERATIONS = {
  Action: { systemuser: ['InviteUser', 'PromoteToAdmin'] },
  Function: { systemuser: ['RetrieveDashboardForms'] },
};
/**
 * The operations bound to one row of a table, actions before functions, in the order the registered document declares them:
 * { name, parameters, shared }, shared when functions of that name are bound to several tables.
 */
export function documentRowOperations(registered) {
  if (!registered) return undefined;
  let tables;
  const read = () => {
    const found = { Action: new Map(), Function: new Map() };
    const bound = new Map();
    for (const [, kind, name, body] of registered.document.matchAll(
      /<(Action|Function) Name="([^"]+)" IsBound="true"[^>]*>([\s\S]*?)<\/\1>/g,
    )) {
      const [binding, ...rest] = [...body.matchAll(/<Parameter Name="([^"]+)" Type="([^"]+)"/g)];
      const table = /^[\w.]+\.(\w+)$/.exec(binding?.[2] ?? '')?.[1];
      if (kind === 'Function') bound.set(name, (bound.get(name) ?? 0) + 1);
      if (!table) continue;
      if (!found[kind].has(table)) found[kind].set(table, []);
      found[kind].get(table).push({ name, parameters: rest.map(([, parameter]) => parameter) });
    }
    for (const [kind, tables] of Object.entries(UNDECLARED_OPERATIONS))
      for (const [table, names] of Object.entries(tables)) {
        const all = [...(found[kind].get(table) ?? []), ...names.map((name) => ({ name, parameters: [] }))];
        found[kind].set(
          table,
          all.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
        );
      }
    return (table) => [
      ...(found.Action.get(table) ?? []).map((item) => ({ ...item, shared: false })),
      ...(found.Function.get(table) ?? []).map((item) => ({ ...item, shared: bound.get(item.name) > 1 })),
    ];
  };
  return (table) => {
    tables ??= read();
    return tables(table);
  };
}
/**
 * The properties of a structured type in the registered document, its base types first: a map of name to
 * { name, type, collection, navigation, structured }.
 */
export function documentTypeLayout(registered) {
  if (!registered) return undefined;
  let types;
  const layouts = new Map();
  const read = () => {
    const found = new Map();
    for (const [, name, head, body] of registered.document.matchAll(
      /<(?:EntityType|ComplexType) Name="([^"]+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:EntityType|ComplexType)>)/g,
    ))
      found.set(name, { base: /BaseType="[^"]*\.([^".]+)"/.exec(head)?.[1], body: body ?? '' });
    return found;
  };
  const layout = (name) => {
    types ??= read();
    if (!types.has(name)) return undefined;
    if (!layouts.has(name)) {
      const { base, body } = types.get(name);
      const properties = new Map((base && layout(base)) ?? []);
      for (const [, tag, property, type] of body.matchAll(
        /<(Property|NavigationProperty) Name="([^"]+)" Type="([^"]+)"/g,
      )) {
        const element = type
          .replace(/^Collection\((.*)\)$/, '$1')
          .split('.')
          .at(-1);
        properties.set(property, {
          name: property,
          type: element,
          collection: type.startsWith('Collection('),
          navigation: tag === 'NavigationProperty',
          structured: types.has(element),
        });
      }
      layouts.set(name, properties);
    }
    return layouts.get(name);
  };
  return layout;
}
function propertiesOf(registered, pattern) {
  if (!registered) return undefined;
  const { document } = registered;
  const orders = new Map();
  const read = (name) => {
    const start = document.indexOf(`<EntityType Name="${name}"`);
    if (start < 0) return undefined;
    // An abstract base may be a single empty element.
    const tag = document.slice(start, document.indexOf('>', start) + 1);
    const text = tag.endsWith('/>') ? tag : document.slice(start, document.indexOf('</EntityType>', start));
    const base = /^[^>]*\sBaseType="[^"]*\.([^".]+)"/.exec(text)?.[1];
    const own = [...text.matchAll(pattern)].map(([, property]) => property);
    return [...new Set([...((base && order(base)) ?? []), ...own])];
  };
  const order = (name) => {
    if (!orders.has(name)) orders.set(name, read(name));
    return orders.get(name);
  };
  return (name) => (/^\w+$/.test(name) ? order(name) : undefined);
}
