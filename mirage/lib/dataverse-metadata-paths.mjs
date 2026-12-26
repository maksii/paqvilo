// What follows a metadata item or set in a path: a property, its raw value, a count or the references of a set.
// Evidence: live open27 table, tableRaw, column, columnTyped, relation, relationTyped, global, globalTyped and path.
import { DataError } from './data-error.mjs';
import { rawText } from './dataverse-records.mjs';
import { httpMetadata, metadataProperty, metadataTypeLayout } from './dataverse-metadata.mjs';
import { typeAnnotation, typedJson } from './dataverse-typed-json.mjs';

const NS = 'Microsoft.Dynamics.CRM.';
const PRIMITIVES = new Set(['String', 'Int32', 'Int64', 'Boolean', 'Double', 'Decimal', 'Guid', 'DateTimeOffset']);
const BOM = '﻿';
const error = (status, message, code = '0x80060888', extra = {}) =>
  new DataError(message, status, 'InvalidRequest', { httpStatus: status, innerCode: code, route: true, ...extra });
// What the metadata service refuses after routing: the answer carries what an engine error does, without its annotations.
const refusal = (status, message, code) => error(status, message, code, { route: false, unannotated: true });
// The key names of each metadata set and navigation, spelled exactly: a key name in another case, or one of another set,
// is no key of the type (live cov11-operations 1797705449828 r11-key-name-case-and-foreign-key-names: logicalname= and
// LOGICALNAME= on EntityDefinitions and Attributes, name=/NAME= and LogicalName= on GlobalOptionSetDefinitions,
// schemaname=/SCHEMANAME= and LogicalName= on RelationshipDefinitions and OneToManyRelationships, SchemaName= on
// Attributes, all 400; open30 path.048, open43 managed.key.two). MetadataId= is a key of the choice and managed-property
// sets only; on the others the service compares it as a string (cov11 *.metadataid-key: 400 0x80044183).
const KEY_NAMES = {
  EntityDefinitions: ['LogicalName'],
  RelationshipDefinitions: ['SchemaName'],
  GlobalOptionSetDefinitions: ['Name', 'MetadataId'],
  ManagedPropertyDefinitions: ['LogicalName', 'MetadataId'],
  Attributes: ['LogicalName'],
  Keys: ['LogicalName'],
  OneToManyRelationships: ['SchemaName'],
  ManyToOneRelationships: ['SchemaName'],
  ManyToManyRelationships: ['SchemaName'],
};
/** A set or navigation is addressed by one key of its type only. */
export function assertMetadataKey(set, key) {
  const name = /^\s*(\w+)\s*=/.exec(key ?? '')?.[1];
  const named = String(key ?? '').match(/(?:^|,)\s*\w+\s*=/g)?.length ?? 0;
  if (!name || !KEY_NAMES[set] || (named === 1 && KEY_NAMES[set].includes(name))) return;
  if (named === 1 && name === 'MetadataId')
    throw error(
      400,
      'Property MetadataId of type System.Nullable`1[System.Guid] cannot be compared with a condition value of type System.String',
      '0x80044183',
    );
  const type = `${NS}${BASES[set]}`;

  throw error(
    400,
    `The key in the request URI is not valid for resource '${type}'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource '${type}'.`,
  );
}
export const unknownSegment = (name) => error(404, `Resource not found for the segment '${name}'`);
const text = (body) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: BOM + body });
// The base type of the items of a set or navigation: an uncast item has the properties of this type only.
const BASES = {
  EntityDefinitions: 'EntityMetadata',
  RelationshipDefinitions: 'RelationshipMetadataBase',
  GlobalOptionSetDefinitions: 'OptionSetMetadataBase',
  ManagedPropertyDefinitions: 'ManagedPropertyMetadata',
  Attributes: 'AttributeMetadata',
  Keys: 'EntityKeyMetadata',
  OneToManyRelationships: 'OneToManyRelationshipMetadata',
  ManyToOneRelationships: 'OneToManyRelationshipMetadata',
  ManyToManyRelationships: 'ManyToManyRelationshipMetadata',
  OptionSet: 'OptionSetMetadata',
  GlobalOptionSet: 'OptionSetMetadata',
};
// The sets the references of a table's columns name, by column type.
const ATTRIBUTE_SETS = {
  AttributeMetadata: 'AttributeDefinitions',
  DecimalAttributeMetadata: 'DecimalAttributeMetadataDefinitions',
};
const attributeSet = (type) => ATTRIBUTE_SETS[type] ?? type.replace(/Metadata$/, 'Definitions');
const bareKey = (key) => `(${key.replace(/^\s*(?:LogicalName|SchemaName|Name)=/i, '')})`;

function rawValue(value, property) {
  if (property.collection) throw error(400, '$value cannot be applied to a collection.');
  if (property.structured) throw refusal(405, ' $value on ComplexProperty is not supported.');
  if (value == null) return { status: 204 };
  // A choice is written as the name of the class that holds it.
  return text(PRIMITIVES.has(property.type) ? rawText(value, property.type) : 'Microsoft.AspNet.OData.EdmEnumObject');
}

/** The answer for one property of an item; `context` is the path of the item and `full` asks for the types. */
export function metadataPropertyAnswer(item, property, { context, full }) {
  const value = item[property.name];
  if (value == null || (Array.isArray(value) && !value.length)) return { status: 204 };
  let shaped = property.structured && !property.collection ? value : { value };
  if (full) {
    // A list names the type of each item and none of its own (live open29 full.076).
    if (property.structured && property.collection)
      shaped = { value: typedJson(value, property.type, metadataTypeLayout) };
    else if (property.structured) shaped = typedJson(shaped, property.type, metadataTypeLayout);
    else shaped = { ...(property.collection ? {} : typeAnnotation('', value, property)), value };
  }
  return { status: 200, body: { '@odata.context': `${context}/${property.name}`, ...shaped } };
}

const countRefusal = (segment) =>
  error(
    404,
    `The request URI is not valid. $count cannot be applied to the segment '${segment}' since $count can only follow an entity set, a collection navigation property, a structural property of collection type, an operation returning collection type or an operation import returning collection type.`,
  );

/**
 * A path below a metadata item or set. `read(route)` answers the route of the item or set itself, `contextOf(suffix)` writes a
 * context URL and `methodNotAllowed()` is the refusal of a path that takes no GET.
 */
export function metadataPath(route, options) {
  const { key, segment, segmentKey, subSegment, property: name, final } = route;
  const base = { ...route, property: undefined, final: undefined, below: undefined };
  const owned = ownedProperty(route);
  const tail = [...(route.below ?? []), ...(final ? [final] : [])];
  if (owned && tail.length) return walkedPath(route, { ...owned, tail }, base, options);
  const many = segment ? segmentKey == null && subSegment == null : key == null;
  if (name == null && final) return finalSegmentPath(route, base, many, options);
  return propertyPath(route, base, options);
}

/**
 * The property a path names and who owns it: the family of its parent (a table or set item, a cast set item, an item below
 * a table, a cast item below a table), the parent's type and the property's name; null when the path names none.
 */
function ownedProperty({ set, key, segment, segmentKey, cast, subSegment, property }) {
  if (key == null) return null;
  // A table's property is a segment of its own.
  if (set === 'EntityDefinitions' && segment && !BASES[segment])
    return { family: 'item', owner: 'EntityMetadata', name: segment };
  if (property == null || (segment && segmentKey == null)) return null;
  if (segment)
    return {
      family: cast ? 'memberCast' : 'member',
      owner: BASES[subSegment] ?? cast ?? BASES[segment],
      name: property,
    };
  return { family: cast ? 'itemCast' : 'item', owner: cast ?? BASES[set], name: property };
}

/**
 * The options a path that names a property reads: undefined when it names none or reads them as before (a primitive
 * value), null when it refuses before any option, or the complex form, which refuses every option (live open42 complex.*,
 * open43 below.*.top, simple.IsAuditEnabled.*). A list of values counted keeps the form.
 */
export function propertyOptionScope(route) {
  const owned = ownedProperty(route);
  if (!owned) return undefined;
  const property = metadataProperty(owned.owner, owned.name);
  if (!property) return null;
  if (!property.structured || property.navigation) return undefined;
  const tail = [...(route.below ?? []), ...(route.final ? [route.final] : [])];
  const counted = property.collection && tail.length === 1 && tail[0] === '$count';
  return owned.family === 'memberCast' || (tail.length && !counted) ? null : { form: 'complex' };
}

// What a declared value is for the path parser: a complex value, a collection, a primitive or an enumeration member.
function kindOf(property) {
  if (property.collection) return 'collection';
  if (property.structured) return 'complex';
  return property.edm.startsWith('Edm.') ? 'primitive' : 'enumeration';
}
const notImplemented = () =>
  error(500, 'The method or operation is not implemented.', '0x0', {
    routing: true,
    exception: 'System.NotImplementedException',
  });
const lastSegment = (name) =>
  error(
    404,
    `The request URI is not valid. The segment '${name}' must be the last segment in the URI because it is one of the following: $ref, $batch, $count, $value, $metadata, a named media resource, an action, a noncomposable function, an action import, a noncomposable function import, an operation with void return type, or an operation import with void return type.`,
  );
// The segment a value of each kind takes after it: the next step, or the parser's refusal (live open43 below.*).
const NEXT = {
  complex(at, name) {
    if (name === '$count') throw countRefusal(at.name);
    if (name === '$ref') throw notImplemented();
    if (name === '$value') return { name, kind: name };
    const member = metadataProperty(at.type, name);
    if (!member) throw unknownSegment(name);
    return { ...member, kind: kindOf(member) };
  },
  collection(at, name) {
    if (name === '$count') return { name, kind: name };
    if (name === '$value') throw error(400, '$value cannot be applied to a collection.');
    if (name === '$ref')
      throw error(
        400,
        `The request URI is not valid. $ref cannot be applied to the segment '${at.name}' since $ref can only follow an entity segment or entity collection segment.`,
      );
    throw error(
      400,
      `The request URI is not valid. Since the segment '${at.name}' refers to a collection, this must be the last segment in the request URI or it must be followed by an function or action that can be bound to it otherwise all intermediate segments must refer to a single resource.`,
    );
  },
  // A primitive takes its raw value only (live open30 path.020 to path.032).
  primitive(at, name) {
    if (name === '$value') return { name, kind: name };
    throw error(
      404,
      `The segment '${name}' in the request URI is not valid. The segment '${at.name}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
    );
  },
  enumeration(at, name) {
    if (name === '$value') return { name, kind: name };
    if (name === '$count') throw countRefusal(at.name);
    throw error(404, `Resource not found for the segment '${name}'.`);
  },
  $value: (at) => {
    throw lastSegment(at.name);
  },
  $count: (at) => {
    throw lastSegment(at.name);
  },
};

/** The steps of a path below a property, segment by segment by type, as the service's path parser reads them. */
function walk(property, tail) {
  const steps = [{ ...property, kind: kindOf(property) }];
  for (const name of tail) steps.push(NEXT[steps.at(-1).kind](steps.at(-1), name));
  return steps;
}

// What the service does with a path the parser took, by the family of its parent and the kinds of its steps; any other
// path takes no GET (live open43 below.*). Each pattern is tried in order.
const HANDLERS = {
  item: [
    [/^complex\/\$value$/, 'complexValue'],
    [/^complex\/complex\b/, 'noResource'],
    [/^complex\/collection\/\$count$/, 'notAllowed'],
    [/^complex\/\w+(?:\/\$value)?$/, 'nested'],
    [/^(?:primitive|enumeration)\/\$value$/, 'raw'],
    [/^collection\/\$count$/, 'list'],
  ],
  itemCast: [
    [/^complex\/\$value$/, 'complexValue'],
    [/^complex\/\w+$/, 'complexMember'],
    [/^(?:primitive|enumeration)\/\$value$/, 'raw'],
    [/^collection\/\$count$/, 'list'],
  ],
  member: [],
  memberCast: [],
};

// A relationship's own properties are never read (live open27 relation).
const relationshipFault = () => refusal(500, 'Object reference not set to an instance of an object.', '0x0');
// The item that owns the property: a table is looked up as EntityMetadata, any other item is read as its route reads it.
function ownerItem(route, base, { read, metadata }) {
  if (route.set === 'RelationshipDefinitions') throw relationshipFault();
  if (route.property != null) return read(base).body;
  const item = metadata.entity(route.key, { http: true });
  if (!item) throw missingTable(route.key);
  return httpMetadata(item, 'EntityMetadata');
}

const ACTIONS = {
  complexValue: () => {
    throw refusal(405, ' $value on ComplexProperty is not supported.');
  },
  noResource: ({ options }) => {
    throw options.noResource();
  },
  notAllowed: ({ options }) => {
    throw options.methodNotAllowed();
  },
  nested: ({ owned, steps }) => {
    throw error(
      405,
      `GET on nested property is not supported. Entity name = ${owned.owner}, property = ${owned.name}, nested property = ${steps[1].name}`,
      '0x80060888',
      { repeatRequestId: true },
    );
  },
  complexMember: () => {
    throw error(501, 'Get on properties of complextype is not supported', '0x8006088a', { repeatRequestId: true });
  },
  raw: ({ route, base, owned, steps, options }) => rawValue(ownerItem(route, base, options)[owned.name], steps[0]),
  // A counted list answers its items under the type of one (live open43 below.setCast.Options/$count).
  list: ({ route, base, owned, steps, options }) => {
    if (route.property == null) return options.read({ ...base, counted: true });
    const value = ownerItem(route, base, options)[owned.name] ?? [];
    return { status: 200, body: { '@odata.context': options.contextOf(`${NS}${steps[0].type}`), value } };
  },
};

/** A path below a property: the parser reads it by type, then the family of its parent answers it. */
function walkedPath(route, owned, base, options) {
  const property = metadataProperty(owned.owner, owned.name);
  if (!property) throw error(400, `The URI segment '${owned.tail[0]}' is invalid after the segment '${owned.name}'.`);
  const steps = walk(property, owned.tail);
  const shape = steps.map((step) => step.kind).join('/');
  const action = HANDLERS[owned.family].find(([pattern]) => pattern.test(shape))?.[1] ?? 'notAllowed';
  return ACTIONS[action]({ route, base, owned, steps, options });
}

/** A path that ends in $count, $value or $ref below an item or set, or in a table's property. */
function finalSegmentPath(route, base, many, { read, metadata, contextOf, methodNotAllowed }) {
  const { set, segment, cast, final } = route;
  // A table's property is a segment of its own.
  if (segment && set === 'EntityDefinitions' && !BASES[segment])
    return tablePropertySegment(route, base, { read, metadata, methodNotAllowed });
  if (final === '$count') {
    if (!many) throw countRefusal(segment ?? set);
    if (segment && cast) throw methodNotAllowed();
    return text(String(read(base).body.value.length));
  }
  if (final === '$value') {
    if (many) throw error(400, '$value cannot be applied to a collection.');
    throw methodNotAllowed();
  }
  if (!segment || (many && cast))
    throw error(500, 'The method or operation is not implemented.', '0x0', {
      routing: true,
      exception: 'System.NotImplementedException',
    });
  if (!many || !BASES[segment]) throw methodNotAllowed();
  const { value } = read(base).body;
  return {
    status: 200,
    body: {
      '@odata.context': contextOf('Collection($ref)'),
      value: value.map((item) => ({ '@odata.id': referenceId(contextOf, segment, item) })),
    },
  };
}

/** The address of one item of a set below a table, as a $ref answer names it. */
function referenceId(contextOf, segment, item) {
  const root = contextOf('').replace('$metadata#', '');
  const typeName = String(item['@odata.type'] ?? BASES[segment])
    .split('.')
    .at(-1);
  return `${root}${attributeSet(typeName)}(${item.MetadataId})`;
}

/** A table's own property read as a segment: its $value, or the $count of its privileges. */
function tablePropertySegment({ key, segment, final }, base, { read, metadata, methodNotAllowed }) {
  const own = metadataProperty('EntityMetadata', segment);
  if (!own) {
    if (final === '$value') throw error(400, `The URI segment '$value' is invalid after the segment '${segment}'.`);
    throw unknownSegment(segment);
  }
  if (final === '$count' && segment === 'Privileges') return read({ ...base, counted: true });
  if (final === '$count') throw countRefusal(segment);
  if (final !== '$value') throw methodNotAllowed();
  const item = metadata.entity(key, { http: true });
  if (!item) throw missingTable(key);
  return rawValue(httpMetadata(item, 'EntityMetadata')[segment], own);
}

/** A path that ends in a property of an item. */
function propertyPath(route, base, { read, contextOf, methodNotAllowed, full }) {
  const { set, key, segment, segmentKey, cast, subSegment, property: name } = route;
  const type = cast && !subSegment ? cast : BASES[subSegment ?? segment ?? set];
  const property = metadataProperty(type, name);
  assertPropertyPath(route, property, methodNotAllowed);
  const item = read(base).body;
  if (segment && property.collection && !property.structured) {
    const answer = metadataPropertyAnswer(item, property, { context: '', full });
    if (answer.body) answer.body['@odata.context'] = contextOf(`Collection(Edm.${property.type})`);
    return answer;
  }
  const parent = segment ? `${set}${bareKey(key)}/${segment}${bareKey(segmentKey)}` : `${set}${bareKey(key)}`;
  return metadataPropertyAnswer(item, property, {
    context: contextOf(parent + (cast ? `/${NS}${cast}` : '')),
    full,
  });
}

/** Refuse a property path the service does not read, before the item is read. */
function assertPropertyPath({ set, cast, property: name }, property, methodNotAllowed) {
  if (!property) throw unknownSegment(name);
  if (set === 'RelationshipDefinitions') throw relationshipFault();
  if (cast && set === 'EntityDefinitions') throw methodNotAllowed();
}

/** A relationship that does not exist, named by the type a cast URL reads (live cov9-operations 1797672111399
 * r9-relationship-create-learn-menu-and-navigation-names.named.read: OneToManyRelationshipMetadata With Id = ...). */
export const missingRelationship = (key, cast = 'RelationshipMetadataBase') =>
  refusal(404, `${cast} With Id = ${key} does not exist.`);
/** A definition a write (PUT or DELETE) names by an id it does not have: OptionSetMetadataBase, EntityMetadata (live
 * cov12-operations 1797711799942 r12-delete-definitions-by-absent-metadataid.*.bare). */
export const missingDefinition = (type, key) =>
  new DataError(`${type} With Id = ${String(key ?? '').trim()} does not exist.`, 404, 'NotFound', {
    innerCode: '0x80060888',
    httpStatus: 404,
  });
/** The key of a definition write: a write reads MetadataId=x as a name, never as the id (live cov12-operations
 * 1797711799942 r12-delete-definitions-by-metadataid.*.metadataid-key, existing and absent ids alike: "Attribute with key
 * 'LogicalName='<id>''", "specified schema name: <id>"), so it becomes `<nameProperty>='x'`; any other key is unchanged. */
export function metadataIdAsName(key, nameProperty) {
  const text = String(key ?? '').trim();
  if (!text.startsWith('MetadataId=')) return text;
  return `${nameProperty}='${text.slice('MetadataId='.length).replaceAll("'", '')}'`;
}
/** A table no property or privilege of which can be read; its navigations name it `Entity`. */

export const missingTable = (key, kind = 'EntityMetadata') => refusal(404, `${kind} With Id = ${key} does not exist.`);
/** An item a navigation of a table does not hold; read through a cast, the message names its type (live q17w-s7 p.metadata.41). */
export const missingMember = (navigation, segmentKey, key, cast = null) => {
  const typed = cast ? ` with attribute type ${cast}` : '';
  return refusal(
    404,
    `Navigation property ${navigation} With Id = ${segmentKey}${typed} does not exist on Metadata Entity with ID = ${key}`,
  );
};
/** A global choice that does not exist, named or by its id. */
export const missingChoice = (name, id) =>
  error(
    404,
    `Could not find an optionset with name ${name ?? ''} and id ${id ?? '00000000-0000-0000-0000-000000000000'}.`,
    '0x80040217',
    {
      nosniff: true,
      repeatRequestId: true,
      route: false,
      platformName: 'ObjectDoesNotExist',
      service: 'Microsoft.Crm.Sdk.Metadata.MetadataServiceProvider',
      serviceMessage: 'RetrieveOptionSet',
    },
  );
