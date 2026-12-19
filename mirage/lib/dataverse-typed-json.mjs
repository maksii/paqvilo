// The full form of metadata items and operation answers: every value states its type, and an item states its address and what
// it leads to. Evidence: live open28 and open29 full.*.
import { isExactNumeric } from './exact-numeric.mjs';

const NS = 'Microsoft.Dynamics.CRM.';
// JSON tells these types by itself.
const PLAIN = new Set(['String', 'Int32', 'Boolean', 'Double', 'Untyped']);
const TYPED = new Set([
  'Guid',
  'DateTimeOffset',
  'Date',
  'Int64',
  'Int16',
  'Byte',
  'SByte',
  'Decimal',
  'Single',
  'Binary',
  'Duration',
]);
const typeName = (type) => (PLAIN.has(type) || TYPED.has(type) ? type : NS + type);
const isObject = (value) =>
  value !== null && typeof value === 'object' && !isExactNumeric(value) && !Buffer.isBuffer(value);
const actualType = (value, declared) => {
  const own = value['@odata.type'];
  return typeof own === 'string' ? own.split('.').at(-1) : declared;
};

/** A value of a declared type with the type of each part. `layoutOf(type)` gives a structured type's properties. */
export function typedJson(value, declared, layoutOf) {
  if (Array.isArray(value)) return value.map((item) => typedJson(item, declared, layoutOf));
  if (!isObject(value)) return value;
  const type = actualType(value, declared);
  const layout = layoutOf(type);
  if (!layout) return value;
  const out = { '@odata.type': `#${NS}${type}` };
  for (const [key, item] of Object.entries(value)) {
    if (key === '@odata.type') continue;
    const property = layout.get(key);
    if (property && !property.navigation) Object.assign(out, typeAnnotation(key, item, property));
    out[key] = property ? typedJson(item, property.type, layoutOf) : item;
  }
  return out;
}
/** The annotation of one property's value: a collection always has one, a single value where JSON does not tell its type. */
export function typeAnnotation(key, value, { type, collection, structured }) {
  if (value == null) return {};
  if (collection) return { [`${key}@odata.type`]: `#Collection(${typeName(type)})` };
  return structured || PLAIN.has(type) ? {} : { [`${key}@odata.type`]: `#${typeName(type)}` };
}

// Where a metadata item is: its id, its edit link, and the path its navigations are below. An item of a set has an absolute
// id; one below another item is named from there.
function placeOf(type, item, root, parent) {
  const key = `(${item.MetadataId})`;
  if (type === 'EntityMetadata') return { id: `${root}EntityDefinitions${key}`, edit: `EntityDefinitions${key}` };
  if (type.endsWith('RelationshipMetadata')) {
    const edit = `RelationshipDefinitions${key}/${NS}${type}`;
    return { id: root + edit, edit: `${edit}/${NS}${type}` };
  }
  // A managed property has no derived types: its edit link is its id (live open43 managed.item.full).
  if (type === 'ManagedPropertyMetadata')
    return { id: `${root}ManagedPropertyDefinitions${key}`, edit: `ManagedPropertyDefinitions${key}` };
  if (type === 'EntityKeyMetadata') return { id: `${parent}/Keys${key}`, edit: `${parent}/Keys${key}` };
  if (type.endsWith('AttributeMetadata')) {
    const id = `${parent}/Attributes${key}`;
    return { id, edit: type === 'AttributeMetadata' ? id : `${id}/${NS}${type}` };
  }
  if (parent) return { id: parent, edit: parent };
  const edit = `GlobalOptionSetDefinitions${key}`;
  return { id: root + edit, edit: `${edit}/${NS}${type}` };
}

/**
 * A metadata item in full form. `parent` is the path of the item it belongs to; `select` and `expand` are the options it was
 * read with: a whole item links all its navigations, a selected one those it expands.
 */
export function fullMetadataItem(item, declared, { root, parent = null, select = '', expand = [], layoutOf }) {
  const type = actualType(item, declared);
  const layout = layoutOf(type);
  if (!layout || item.MetadataId == null) return typedJson(item, declared, layoutOf);
  const { id, edit } = placeOf(type, item, root, parent);
  const values = Object.fromEntries(Object.entries(item).filter(([key]) => !layout.get(key)?.navigation));
  const { '@odata.type': named, ...typed } = typedJson(values, type, layoutOf);
  const out = { '@odata.type': named, '@odata.id': id, '@odata.editLink': edit, ...typed };
  const navigations = [...layout.values()].filter((property) => property.navigation);
  // Expanded navigations are written in the order $expand names them (live open29 full.002).
  const expanded = expand.flatMap((option) => navigations.find(({ name }) => name === option.name) ?? []);
  for (const property of [
    ...(select && !select.split(',').includes('*') ? [] : navigations.filter((other) => !expanded.includes(other))),
    ...expanded,
  ]) {
    const { name } = property;
    out[`${name}@odata.associationLink`] = `${root}${edit}/${name}/$ref`;
    out[`${name}@odata.navigationLink`] = `${root}${edit}/${name}`;
    const value = item[name];
    if (!expanded.includes(property) || value === undefined) continue;
    if (property.collection) out[`${name}@odata.type`] = `#Collection(${NS}${property.type})`;
    const nested = {
      root,
      parent: property.collection ? edit : `${id}/${name}`,
      select: expand.find((option) => option.name === name).select,
      layoutOf,
    };
    const full = (entry) => (entry ? fullMetadataItem(entry, property.type, nested) : entry);
    out[name] = Array.isArray(value) ? value.map(full) : full(value);
  }
  return out;
}
