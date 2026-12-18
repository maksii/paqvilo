// The full shape RetrieveMetadataChanges writes for a ComplexEntityMetadata or Complex*AttributeMetadata item: every
// property of its type, in declaration order with the primitive ones (enums and collections of primitives included)
// before the complex ones, the base type's before the derived type's.
import { PLATFORM_TYPES } from './dataverse-operation-contracts.mjs';
import { METADATA_ENTITY_TYPE_CSDL } from './dataverse-metadata-contracts.mjs';

const PLATFORM = new Map(
  PLATFORM_TYPES.filter(([kind]) => kind === 'ComplexType').map(([, head, ...rest]) => [
    head.Name,
    {
      base: head.BaseType?.replace(/^mscrm\./, '') ?? null,
      properties: rest.filter(([kind]) => kind === 'Property').map(([, property]) => property),
    },
  ]),
);

// The EntityType declarations of the metadata document: { base, properties } with navigation properties as complex ones.
const DECLARED = new Map();
for (const [, name, base, body] of METADATA_ENTITY_TYPE_CSDL.matchAll(
  /<EntityType Name="(\w+)"(?: BaseType="mscrm\.(\w+)")?(?: \/>|>([\s\S]*?)<\/EntityType>)/g,
)) {
  const properties = [];
  for (const [, tag, attributes] of (body ?? '').matchAll(/<(Property|NavigationProperty) ([^>]*?)\/?>/g)) {
    const read = (key) => new RegExp(`${key}="([^"]*)"`).exec(attributes)?.[1];
    properties.push({
      Name: read('Name'),
      Type: read('Type'),
      Nullable: read('Nullable'),
      navigation: tag !== 'Property',
    });
  }
  DECLARED.set(name, { base: base ?? null, properties });
}
const COMPLEX = new Set([
  ...PLATFORM.keys(),
  ...DECLARED.keys(),
  ...[...METADATA_ENTITY_TYPE_CSDL.matchAll(/<ComplexType Name="(\w+)"/g)].map(([, name]) => name),
]);
// Booleans the metadata document declares non-nullable (the complex types do not repeat the facet).
const REQUIRED_BOOLEANS = new Set(
  [...DECLARED.values()].flatMap(({ properties }) =>
    properties.filter((p) => p.Type === 'Edm.Boolean' && p.Nullable === 'false').map((p) => p.Name),
  ),
);
const elementOf = (type) => String(type ?? '').replace(/^Collection\((.*)\)$/, '$1');
const isComplex = (property) => property.navigation || COMPLEX.has(elementOf(property.Type).replace(/^mscrm\./, ''));

// The derived attribute type's own properties: the declared chain below AttributeMetadata, without the global option set
// navigation (an option set is written once, as OptionSet) and the supported date range, which the complex date and time
// type does not carry (live gaps ops.retrieve-metadata-changes).
const NOT_COMPLEX = new Set(['GlobalOptionSet', 'MinSupportedValue', 'MaxSupportedValue']);
function derivedOf(name) {
  const own = PLATFORM.get(name);
  if (own) return own.properties;
  const declared = DECLARED.get(name.replace(/^Complex/, ''));
  if (declared?.base == null || declared.base === 'MetadataBase') return [];
  const chain = [];
  for (let at = declared; at && at.base !== null; at = DECLARED.get(at.base)) {
    if (at === DECLARED.get('AttributeMetadata')) break;
    chain.unshift(at.properties.filter((p) => !NOT_COMPLEX.has(p.Name)));
  }
  return chain.flat();
}

// Properties a type writes even when not asked: a file column's create and update validity and its required level, the
// level without the name of its managed property (live gaps ops.retrieve-metadata-changes, a file column).
// Members a type writes even when the query does not name them (live cov-operations metadata-changes-relationship-key-query).
const ALWAYS = {
  ComplexFileAttributeMetadata: new Set(['IsValidForCreate', 'IsValidForUpdate', 'RequiredLevel']),
  ComplexOneToManyRelationshipMetadata: new Set(['RelationshipType']),
  ComplexManyToManyRelationshipMetadata: new Set(['RelationshipType']),
  ComplexEntityKeyMetadata: new Set(['EntityKeyIndexStatus']),
};
const unasked = (name, value) =>
  name === 'RequiredLevel' && value && typeof value === 'object'
    ? { ...value, ManagedPropertyLogicalName: null }
    : value;

const FLAT_TYPES = new Set([
  'ComplexEntityMetadata',
  'ComplexAttributeMetadata',
  'ComplexEntityKeyMetadata',
  'ComplexOneToManyRelationshipMetadata',
  'ComplexManyToManyRelationshipMetadata',
]);
const orders = new Map();
/** The property list of a complex metadata type, in the order the platform writes it; null for an unknown type. */
function complexPropertyOrder(name) {
  if (orders.has(name)) return orders.get(name);
  let order = null;
  if (FLAT_TYPES.has(name)) {
    const props = PLATFORM.get(name).properties;
    order = [...props.filter((p) => !isComplex(p)), ...props.filter(isComplex)];
  } else if (/^Complex\w+AttributeMetadata$/.test(name)) {
    const base = PLATFORM.get('ComplexAttributeMetadata').properties;
    const derived = derivedOf(name);
    order = [
      ...base.filter((p) => !isComplex(p)),
      ...derived.filter((p) => !isComplex(p)),
      ...base.filter(isComplex),
      ...derived.filter(isComplex),
    ];
  }
  orders.set(name, order);
  return order;
}

/**
 * The item with every property of its type: an asked property keeps its value (null when absent), an unasked one is
 * null except the id, an empty collection and a non-nullable Boolean (false). A derived attribute type names itself in
 * AttributeTypeName; one with no properties of its own (uniqueidentifier, virtual) is written as the base type, untyped
 * (live gaps ops.retrieve-metadata-changes).
 */
export function completeMetadataItem(item, typeName, asked, { typed = true, source = item } = {}) {
  const derived = /^Complex(\w+)AttributeMetadata$/.exec(typeName)?.[1];
  const own = derived && derivedOf(typeName).length > 0;
  const type = derived && !own ? 'ComplexAttributeMetadata' : typeName;
  const order = complexPropertyOrder(type);
  if (!order) return item;
  const out = {};
  if (typed && type !== 'ComplexAttributeMetadata' && item['@odata.type'] != null)
    out['@odata.type'] = item['@odata.type'];
  for (const property of order)
    out[property.Name] = completedValue(property, item, asked, { source, type, own, derived });
  return out;
}

const ATTRIBUTE_TYPE_CODES = new Set([
  'Boolean',
  'Customer',
  'DateTime',
  'Decimal',
  'Double',
  'Integer',
  'Lookup',
  'Memo',
  'Money',
  'Owner',
  'PartyList',
  'Picklist',
  'State',
  'Status',
  'String',
  'Uniqueidentifier',
  'CalendarRules',
  'Virtual',
  'BigInt',
  'ManagedProperty',
  'EntityName',
]);
// The AttributeTypeCode member a derived type stands for, else the item's own value.
const writtenAttributeType = (derived, value) => (ATTRIBUTE_TYPE_CODES.has(derived) ? derived : (value ?? null));

/** One property of a completed item: its asked value, the value its type always writes, or its unasked default. */
function completedValue(property, item, asked, { source, type, own, derived }) {
  const name = property.Name;
  const value = item[name];
  if (name === 'AttributeTypeName' && !asked(name)) return own ? { Value: `${derived}Type` } : null;
  // A derived type names the attribute type it is written as (live cov2-operations
  // metadata-changes-not-equals-and-greater-than: ownerid, a LookupAttributeMetadata, writes Lookup unasked; the untyped
  // uniqueidentifier image id writes null).
  if (name === 'AttributeType' && !asked(name))
    return own ? writtenAttributeType(derived, source[name] ?? value) : null;
  if (asked(name)) return value ?? null;
  if (name === 'MetadataId' || ALWAYS[type]?.has(name)) return unasked(name, source[name] ?? null);
  if (property.Type?.startsWith('Collection(')) return [];
  if (property.Type === 'Edm.Boolean' && (property.Nullable === 'false' || REQUIRED_BOOLEANS.has(name))) return false;
  return null;
}

/**
 * A value of a platform complex type with its members as the platform writes them: the primitive ones in declaration
 * order, then the complex ones, then members the type does not declare; nested values of a declared complex type follow
 * the same rule (live cov-operations retrieve-entity-combined-filters relationships).
 */
export function inPlatformOrder(value, typeName) {
  if (Array.isArray(value)) return value.map((item) => inPlatformOrder(item, typeName));
  const properties = PLATFORM.get(typeName)?.properties;
  if (!properties || value === null || typeof value !== 'object') return value;
  const declared = [...properties.filter((p) => !isComplex(p)), ...properties.filter(isComplex)];
  const out = {};
  if (value['@odata.type'] !== undefined) out['@odata.type'] = value['@odata.type'];
  for (const property of declared)
    if (Object.hasOwn(value, property.Name))
      out[property.Name] = inPlatformOrder(value[property.Name], elementOf(property.Type).replace(/^mscrm\./, ''));
  for (const [key, item] of Object.entries(value)) if (!Object.hasOwn(out, key)) out[key] = item;
  return out;
}

/** Whether a declared attribute type below AttributeMetadata is the base of other attribute types (EnumAttributeMetadata). */
export function isIntermediateAttributeType(name) {
  if (name === 'AttributeMetadata' || DECLARED.get(name)?.base == null) return false;
  return [...DECLARED.values()].some(({ base }) => base === name);
}
