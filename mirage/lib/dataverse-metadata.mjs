import { createRevisionMemo } from './revision-memo.mjs';
import {
  METADATA_ENTITY_SETS,
  METADATA_ENTITY_TYPE_CSDL,
  metadataEntityTypeCsdl,
  METADATA_ENTITY_SET_CSDL,
} from './dataverse-metadata-contracts.mjs';
// Dataverse metadata for the simulated Web API: EntityDefinitions, Attributes, Keys,
// RelationshipDefinitions and GlobalOptionSetDefinitions. A Solution schema table wins over the
// store mapping of the same name; virtual tables are read-only fallbacks.
import { isDateOnlyField } from './dataverse-values.mjs';
import { decimalParts, decimalText } from './exact-numeric.mjs';
import { createHash } from 'node:crypto';
import { mappedODataPropertyOrder } from './odata-property-order.mjs';
import { importedIdOf, metadataComponentName, metadataUuidV5 } from './metadata-component-id.mjs';
import { parseSolutionXml, pickLabel } from './solution-xml.mjs';
import { ATTRIBUTE_TYPE_NAMES, attributeMetadata, isSecurableLookup } from './attribute-metadata.mjs';
import { tableFields } from './solution-fields.mjs';
import { connectionReference, pluralizeEntitySetName, standardTable } from './solution-standard.mjs';
import {
  ACCESS_RIGHTS,
  hasTablePrivileges,
  ownershipOf,
  organizationPrivilegeName,
  ownershipTypeName,
  securitySchemaName,
  privilegeId,
  privilegeName,
  privilegeNounOf,
} from './dataverse-security.mjs';
import { expiredVersionStamp } from './dataverse-changes.mjs';
import { DataError } from './data-error.mjs';
import {
  inverseShadowsColumn,
  mappedColumns,
  isCustomizableTable,
  mappedInverseName,
  OWNER_COLUMNS,
  SYSTEM_COLUMNS,
  relationshipsOf,
  selfInverseName,
  optimisticConcurrencyOf,
  standardEntitySet,
  standardFields,
  standardGlobalOptionSets,
  standardNoteTables,
  standardRelationshipsFor,
  standardTableDef,
} from './dataverse-standard.mjs';
import { editedChoices, withEditedOptions } from './column-options.mjs';
import { cascadeAction } from './relationship-cascade.mjs';
import { ENUM_MEMBERS, MANAGED_MEMBERS } from './dataverse-soap-contracts.mjs';
import { withRollupCompanions } from './dataverse-rollup.mjs';
import { PLATFORM_TYPES, platformCsdl } from './dataverse-operation-contracts.mjs';
import { implicitAttributes } from './dataverse-implicit-attributes.mjs';
import { completeMetadataItem, inPlatformOrder } from './dataverse-metadata-shape.mjs';
import { managedPropertyDefinitions } from './dataverse-managed-properties.mjs';
import {
  createdThroughWebApi,
  implicitLookupRelationships,
  implicitRelationships,
  platformNavigations,
  platformLookup,
  PLATFORM_LOOKUPS,
} from './dataverse-implicit-relationships.mjs';
import {
  BASE_CURRENCY,
  CUSTOM_COLUMN_DEFAULTS,
  CUSTOM_TABLE_DEFAULTS,
  managed,
  MEDIA_COLUMN,
  collectionSchemaName,
  companionColumn,
  recordedColumn,
  systemColumn,
} from './dataverse-metadata-defaults.mjs';

// The metadata structured types of the CSDL (contracts first, then the platform complex types): base type and
// properties in declaration order, with each property's element type and whether it is a navigation.
const unqualified = (type) =>
  String(type)
    .replace(/^Collection\((.*)\)$/, '$1')
    .split('.')
    .at(-1);
function metadataTypeModel() {
  const types = new Map();
  const add = (kind, attrs, children) => {
    if ((kind !== 'EntityType' && kind !== 'ComplexType') || types.has(attrs.Name)) return;
    const properties = children
      .filter(([tag]) => tag === 'Property' || tag === 'NavigationProperty')
      .map(([tag, property]) => ({
        name: property.Name,
        type: unqualified(property.Type),
        // The qualified name a refusal quotes (Edm.String, Microsoft.Dynamics.CRM.AttributeTypeCode).
        edm: String(property.Type)
          .replace(/^Collection\((.*)\)$/, '$1')
          .replace(/^mscrm\./, 'Microsoft.Dynamics.CRM.'),
        collection: String(property.Type).startsWith('Collection('),
        navigation: tag === 'NavigationProperty',
        owner: attrs.Name,
      }));
    types.set(attrs.Name, { base: attrs.BaseType ? unqualified(attrs.BaseType) : null, properties });
  };
  for (const node of parseSolutionXml(`<Schema>${METADATA_ENTITY_TYPE_CSDL}</Schema>`).children)
    add(
      node.name,
      node.attrs,
      node.children.map((child) => [child.name, child.attrs]),
    );
  for (const [kind, attrs, ...children] of PLATFORM_TYPES) add(kind, attrs, children);
  return types;
}

let metadataTypes;
const layouts = new Map();
// Metadata JSON writes a type's properties in three groups: primitive and enum values (collections of them included),
// then complex values (and collections of them), then navigations. Within a group the base type's declarations come
// first, each in CSDL order. Nested values follow their own declared or actual type.
function metadataLayout(name) {
  metadataTypes ??= metadataTypeModel();
  if (!metadataTypes.has(name)) return null;
  if (!layouts.has(name)) {
    const lineage = [];
    for (let type = name; type && metadataTypes.has(type); type = metadataTypes.get(type).base)
      lineage.unshift(metadataTypes.get(type));
    const groups = [[], [], []];
    for (const { properties } of lineage)
      for (const property of properties) {
        const structured = metadataTypes.has(property.type);
        groups[property.navigation ? 2 : Number(structured)].push(property);
      }
    layouts.set(name, new Map(groups.flat().map((property, index) => [property.name, { ...property, index }])));
  }
  return layouts.get(name);
}

// The conditions of a metadata filter and of the filters it nests.
function* conditionsOf(filter) {
  for (const condition of Array.isArray(filter?.Conditions) ? filter.Conditions : []) yield condition;
  for (const nested of Array.isArray(filter?.Filters) ? filter.Filters : []) yield* conditionsOf(nested);
}

/**
 * Refusals of a RetrieveMetadataChanges query before it runs (live cov-operations metadata-changes-in-or,
 * metadata-changes-unknown-property): a condition value is one primitive, wrapped as Object (an array is refused by the
 * JSON reader), and a table condition names an EntityMetadata property.
 */
function assertEntityQuery(query) {
  const queries = [query, query?.AttributeQuery, query?.RelationshipQuery, query?.KeyQuery];
  for (const conditions of queries.map((part) => conditionsOf(part?.Criteria)))
    for (const condition of conditions) assertCondition(condition);
  const layout = metadataLayout('EntityMetadata');
  for (const { PropertyName: name } of conditionsOf(query?.Criteria))
    if (typeof name === 'string' && layout && !layout.has(name))
      throw new DataError(`The type EntityMetadata does not have a property named ${name}`, 400, 'InvalidRequest', {
        innerCode: '0x80044183',
      });
}

const CONDITION_OPERATORS = new Set(['Equals', 'NotEquals', 'In', 'NotIn', 'GreaterThan', 'LessThan']);
// One metadata condition as the service reads it: its Value holds one primitive, and its operator is a
// MetadataConditionOperator member, else the enumeration parse fails (live cov2-operations metadata-changes-unknown-operator).
function assertCondition(condition) {
  const value = condition?.Value;
  if (typeof condition?.ConditionOperator === 'string' && !CONDITION_OPERATORS.has(condition.ConditionOperator))
    throw new DataError(`Requested value '${condition.ConditionOperator}' was not found.`, 500, 'InvalidRequest', {
      innerCode: '0x0',
      httpStatus: 500,
    });
  if (Array.isArray(value?.Value))
    throw new DataError(
      "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', stage: 'reader' },
    );
}

/**
 * A metadata item with every structural property of its type: a missing one takes defaults[<declaring type>][name], else
 * null (an empty collection); a collection never stays null.
 */
function completeMetadata(item, typeName, defaults = {}) {
  const layout = metadataLayout(typeName);
  if (!layout) return item;
  for (const property of layout.values()) {
    if (property.navigation) continue;
    if (!Object.hasOwn(item, property.name)) item[property.name] = missingMetadataValue(property, defaults);
    else if (property.collection && item[property.name] == null) item[property.name] = [];
  }
  return item;
}

// The value of a property the item lacks: the declaring type's default, else an empty collection or null.
function missingMetadataValue(property, defaults) {
  const fallback = defaults[property.owner];
  if (fallback && Object.hasOwn(fallback, property.name)) return structuredClone(fallback[property.name]);
  return property.collection ? [] : null;
}

/** The properties of a metadata type, its base types' included: name to { name, type, collection, navigation, structured }. */
export function metadataTypeLayout(name) {
  const layout = metadataLayout(name);
  return (
    layout &&
    new Map([...layout].map(([key, property]) => [key, { ...property, structured: metadataTypes.has(property.type) }]))
  );
}
/** The structural and navigation property names of a metadata type, its base types' included. */
export const metadataPropertyNames = (type) => new Set(metadataLayout(type)?.keys() ?? []);
/** The navigations of a metadata type, its base types' included. */
export const metadataNavigationNames = (type) =>
  new Set([...(metadataLayout(type)?.values() ?? [])].filter((item) => item.navigation).map((item) => item.name));
/** One property of a metadata type: its element type, and whether it is a collection, a navigation or a structured value. */
export function metadataProperty(type, name) {
  const property = metadataLayout(type)?.get(name);
  return property ? { ...property, structured: metadataTypes.has(property.type) } : null;
}
/** The declared (element) type of one property of a metadata type; null when the type has no such property. */
export const metadataPropertyType = (type, property) => metadataLayout(type)?.get(property)?.type ?? null;

// A copy without the named navigation members, except those $expand lists.
function withoutNavigations(item, names, expand) {
  const expanded = new Set(listOf(expand));
  const drop = names.filter((name) => Object.hasOwn(item, name) && !expanded.has(name));
  if (!drop.length) return item;
  const out = { ...item };
  for (const name of drop) delete out[name];
  return out;
}

// Numbers as the JSON writer spells their Edm type: an integral Edm.Double keeps its ".0", Edm.Decimal never uses an
// exponent, and Edm.Int64 is exact (a Double past its range is the range's end).
const INT64 = ['-9223372036854775808', '9223372036854775807'];
// Number rounds both Int64 limits to magnitudes of 2^63. Use the same exact text in JSON and SOAP.
export function metadataInt64Limit(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 2 ** 63) return null;
  return INT64[value > 0 ? 1 : 0];
}

function primitiveJson(value, type) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  let text = null;
  if (type === 'Double' && Number.isInteger(value) && Math.abs(value) < 1e21) text = `${value}.0`;
  else if (type === 'Decimal' && /e/i.test(String(value))) text = decimalText(decimalParts(value));
  else if (type === 'Int64') text = metadataInt64Limit(value);
  return text === null ? value : { $type: 'DataverseNumeric', numericType: 'Literal', value: text, lexeme: text };
}

const CRM_TYPE = '#Microsoft.Dynamics.CRM.';
/**
 * A metadata value as the Web API writes it: properties in the CSDL layout of its type (its @odata.type, else the
 * declared type), annotations first and unknown members last, without the SDK-only ExtensionData. A nested value whose
 * @odata.type is its declared type loses the redundant discriminator; the root keeps what its route decided.
 */
export function httpMetadata(value, declared, { root = true } = {}) {
  if (Array.isArray(value)) return value.map((item) => httpMetadata(item, declared, { root }));
  if (value === null || typeof value !== 'object') return value;
  const actual = typeof value['@odata.type'] === 'string' ? castName(value['@odata.type']) : declared;
  const layout = metadataLayout(actual) ?? new Map();
  const keys = Object.keys(value).filter((key) => key !== 'ExtensionData');
  // Expanded navigations follow the properties in the order $expand names them (the order they were added).
  const rank = (key) => {
    if (key.startsWith('@')) return -1;
    const property = layout.get(key);
    if (!property) return Infinity;
    return property.navigation ? Number.MAX_SAFE_INTEGER : property.index;
  };
  const ordered = keys.map((key, index) => ({ key, index, rank: rank(key) }));
  ordered.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const out = {};
  for (const { key } of ordered) {
    if (key === '@odata.type' && !root && value[key] === CRM_TYPE + declared) continue;
    const type = layout.get(key)?.type;
    out[key] = type ? httpMetadata(primitiveJson(value[key], type), type, { root: false }) : value[key];
  }
  return out;
}

const CREATION_FACTS = [
  'ColumnNumber',
  'CreatedOn',
  'ModifiedOn',
  'IntroducedVersion',
  'IsValidForForm',
  'IsValidForGrid',
];
const PREFIX = /^[a-z0-9]+_/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_TYPE_CODES = {
  account: 1,
  contact: 2,
  opportunity: 3,
  lead: 4,
  annotation: 5,
  systemuser: 8,
  team: 9,
  businessunit: 10,
  organization: 1019,
  privilege: 1023,
  role: 1036,
  systemuserroles: 1037,
  roleprivileges: 1024,
  teamroles: 2021,
  teammembership: 1038,
  queue: 2020,
  transactioncurrency: 9105,
  task: 4212,
  email: 4202,
  phonecall: 4210,
  appointment: 4201,
  activitypointer: 4200,
  post: 8001,
  webresource: 9333,
  savedquery: 1039,
  systemform: 1030,
  solution: 7100,
  sourcecontrolcomponentpayload: 34596, // its digest is the one of customapiresponseproperty
};
// dataverseType -> [AttributeType, @odata.type stem, AttributeTypeName], shared with attribute-metadata.mjs.
// Multi-select, file, image and virtual columns report AttributeType Virtual.
const TYPES = ATTRIBUTE_TYPE_NAMES;
// Columns built from the compact shape even when exported (no file/image branch in attribute-metadata.mjs).
const COMPACT_TYPES = new Set(['file', 'image', 'virtual', 'partylist', 'managedproperty']);
const CHOICE_TYPES = new Set(['picklist', 'multiselectpicklist', 'state', 'status']);
// EntityFilters flags (RetrieveEntity): Default and Entity are 1, All is 15.
const ENTITY_FILTERS = { default: 1, entity: 1, attributes: 2, privileges: 4, relationships: 8, all: 15 };
const ENTITY_COLLECTION_FILTERS = ENTITY_FILTERS.attributes | ENTITY_FILTERS.privileges | ENTITY_FILTERS.relationships;
// DeletedMetadataFilters flags (Web API enum: no Entity member, Default stands for entities).
const DELETED_FILTERS = { default: 1, attribute: 2, relationship: 4, label: 8, optionset: 16, all: 31 };
// Deleted kinds in filter order: [DeletedMetadata key, filter bit, change-log kind].
const DELETED_KINDS = [
  ['Default', 1, 'entity'],
  ['Attribute', 2, 'attribute'],
  ['Relationship', 4, 'relationship'],
  ['OptionSet', 16, 'optionset'],
];
// SecurityPrivilegeMetadata.PrivilegeType by right; the rights of a table follow dataverse-security.mjs (organization-owned: no Assign or Share).
const PRIVILEGE_TYPE = { Create: 1, Read: 2, Write: 3, Delete: 4, Assign: 5, Share: 6, Append: 7, AppendTo: 8 };
const ORGANIZATION_RIGHTS = ['Create', 'Read', 'Write', 'Delete', 'Append', 'AppendTo'];
const OPTION_SET_TYPES = ['Picklist', 'State', 'Status', 'Boolean'];
const PRIVILEGE_DEFAULTS = { SecurityPrivilegeMetadata: { CanBeRecordFilter: false } };
// Organization.ExpireSubscriptionsInDays, default 90. The simulator does not read the org setting.
const EXPIRE_DAYS = 90;
const DAY_MS = 86400000;
// ServerVersionStamp / ClientVersionStamp text: "<seq>!MM/dd/yyyy HH:mm:ss" (UTC).
const STAMP = /^(\d+)!(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/;
const CHANGE_TRACKING = 'Org.OData.Capabilities.V1.ChangeTracking';
// SecurityTypes (flags enum) by RelationshipBehavior. Native answers exactly these pairs: 0 None, 1 Append, 2 ParentChild.
const RELATIONSHIP_SECURITY = ['None', 'Append', 'ParentChild'];
// AssociatedMenuConfiguration as native returns it for one relationship; natively Behavior and Order vary by relationship.
const associatedMenu = () => ({
  Behavior: 'DoNotDisplay',
  Group: 'Details',
  Label: { LocalizedLabels: [], UserLocalizedLabel: null },
  Order: null,
  AvailableOffline: true,
  Icon: null,
  IsCustomizable: false,
  MenuId: null,
  QueryApi: null,
  ViewId: '00000000-0000-0000-0000-000000000000',
});
// Shape keys a mapping's dataverseMetadata may not replace.
const OVERRIDE_SKIP = new Set([
  '@odata.type',
  'MetadataId',
  'LogicalName',
  'EntityLogicalName',
  'AttributeType',
  'AttributeTypeName',
  'HasChanged',
  'IsAuditEnabled',
  'IsSecured',
]);
const REQUIRED = {
  none: 'None',
  systemrequired: 'SystemRequired',
  applicationrequired: 'ApplicationRequired',
  required: 'ApplicationRequired',
};
const REQUIRED_NAMES = ['None', 'SystemRequired', 'ApplicationRequired', 'Recommended']; // AttributeRequiredLevel, by number
const READ_ONLY = new Set([
  'createdon',
  'modifiedon',
  'createdby',
  'modifiedby',
  'versionnumber',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
]);
// Principal tables (systemuser, team) derive from the mscrm.principal base type, whose key is ownerid.
const PRINCIPAL_TABLES = new Set(['systemuser', 'team']);
const ORGANIZATION_LOOKUP = {
  dataverseType: 'lookup',
  targets: ['organization'],
  label: 'Organization',
  schemaName: 'OrganizationId',
  validForCreate: false,
  validForUpdate: false,
};

// A missing owner column alone is insufficient evidence of organization ownership.
function implicitOrganizationLookup(src) {
  if (src.def || src.isVirtual || src.fields.organizationid || src.m?.metadataAttributes === 'declared') return false;
  if (src.logical === 'importjob') return src.m?.dataverseOnly === true;
  // A table created through the metadata Web API gets it as a Solution's does (assumed from the platform lookups the
  // service gives a created user-owned table, live cov6-operations 1797653526063 r6-second-parental-relationship-conflict).
  if ((!src.s && !createdThroughWebApi(src)) || !PREFIX.test(src.logical) || src.s?.isCustomEntity === false)
    return false;
  const type = src.s?.tableType ?? src.m?.tableType ?? src.m?.dataverseMetadata?.TableType;
  if (
    type === 'Elastic' ||
    src.s?.isIntersect ||
    src.m?.intersect ||
    (src.s?.isActivity ?? src.m?.dataverseMetadata?.IsActivity)
  )
    return false;
  const ownership = src.s?.ownership ?? src.m?.ownership;
  return src.ownership === 'org' && (ownership === 8 || /^org(?:ani[sz]ation)?owned$/i.test(ownership));
}

const organizationNavigation = (lookup, target) => lookup === 'organizationid' && target === 'organization';
const FILTER_KEYWORDS = new Set(['and', 'or', 'not', 'eq', 'ne', 'true', 'false', 'null']);

const capitalize = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : null);
const listItems = (value) => {
  if (value == null) return [];
  return Array.isArray(value) ? value : String(value).split(',');
};
const listOf = (value) =>
  listItems(value)
    .map((item) => String(item).trim())
    .filter(Boolean);
const castName = (cast) =>
  String(cast)
    .replace(/^#/, '')
    .replace(/^Microsoft\.Dynamics\.CRM\./, '');
// Casts accepted on Attributes: the AttributeMetadata derived EntityTypes of the native CSDL. The leaf types
// this module emits (TYPES stems) match by exact type; the Enum base matches its enum stems; the base matches every column.
// Owner and Customer have no derived type in the CSDL (their columns are LookupAttributeMetadata), so casting to them is unknown.
// ponytail: a stem added to TYPES is accepted here automatically; a CSDL type this module never emits matches no column.
const ENUM_STEMS = new Set(['Picklist', 'MultiSelectPicklist', 'State', 'Status', 'EntityName']);
const ATTRIBUTE_CASTS = new Set([
  'AttributeMetadata',
  'EnumAttributeMetadata',
  'ManagedPropertyAttributeMetadata',
  ...Object.values(TYPES).map(([, stem]) => `${stem}AttributeMetadata`),
]);
const castMatches = (name, attribute) => {
  if (name === 'AttributeMetadata') return true;
  if (name === 'EnumAttributeMetadata') return ENUM_STEMS.has(stemOf(attribute));
  return attribute['@odata.type'] === `#Microsoft.Dynamics.CRM.${name}`;
};
// A named key's value is matched exactly: logical and schema names are case-sensitive keys (live cov11-operations
// 1797705449828 r11-key-value-case-table .upper/.mixed/.schema and r11-key-value-case-column: 404 for 'CONTACT', 'Contact',
// 'FIRSTNAME', 'FirstName'). A bare name (an internal caller's) is folded where it is looked up.
const keyName = (text) => /^(?:LogicalName|SchemaName)=['"]?([^'")]+)['"]?$/.exec(String(text))?.[1] ?? null;
const unsupported = (message) => Object.assign(new Error(message), { status: 400, code: 'UnsupportedQuery' });
const xmlEscape = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c],
  );
// csdl writer: xmlElement(tag, attrs, ...children) returns indented lines; null attributes are skipped, children may nest.
function xmlElement(tag, attrs, ...children) {
  const text = Object.entries(attrs)
    .filter(([, v]) => v != null)
    .map(([k, v]) => ` ${k}="${xmlEscape(v)}"`)
    .join('');
  const body = children.flat(Infinity);
  return body.length ? [`<${tag}${text}>`, ...body.map((line) => `  ${line}`), `</${tag}>`] : [`<${tag}${text} />`];
}
// Operation and structured type declarations use the compact form below. Add the Web API
// facets to bare response properties only, keeping explicitly declared facets intact.
const OWN_IMPORT = /<(?:Action|Function)Import\b[^>]*\/>/g;
function httpPropertyFacets(text) {
  return text.replace(
    /(<Property Name="\w+" Type="(Edm\.String|Collection\(Edm\.String\)|Edm\.Decimal)") \/>/g,
    (_, declaration, type) => declaration + (type === 'Edm.Decimal' ? ' Scale="Variable" />' : ' Unicode="false" />'),
  );
}
const xmlFixed = (text) => text.split('\n').filter(Boolean);
const labelText = (block) => block?.UserLocalizedLabel?.Label ?? null;
const byName = (a, b) => {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
};
const KEYS = 'OData.Community.Keys.V1';
function vocabularyReference(namespace) {
  return xmlElement(
    'edmx:Reference',
    { Uri: `https://vocabularies.odata.org/${namespace}.xml` },
    xmlElement('edmx:Include', { Namespace: namespace, Alias: namespace.split('.')[2] }),
    xmlElement('edmx:IncludeAnnotations', { TermNamespace: namespace }),
  );
}

function keyAnnotations(keys, lookups, webApi) {
  if (!keys.length) return [];
  const prefix = webApi ? 'Keys' : KEYS;
  const records = keys.map((key) => {
    const refs = key.KeyAttributes.map((attr) => {
      const name = webApi && lookups.some((item) => item.LogicalName === attr) ? `_${attr}_value` : attr;
      return xmlElement(
        'Record',
        { Type: `${prefix}.PropertyRef` },
        xmlElement('PropertyValue', { Property: 'Alias', String: name }),
        xmlElement('PropertyValue', { Property: 'Name', PropertyPath: name }),
      );
    });
    return xmlElement(
      'Record',
      { Type: `${prefix}.AlternateKey` },
      xmlElement('PropertyValue', { Property: 'Key' }, xmlElement('Collection', {}, refs)),
    );
  });
  return xmlElement('Annotation', { Term: `${prefix}.AlternateKeys` }, xmlElement('Collection', {}, records));
}
const DESCRIPTION = 'Org.OData.Core.V1.Description';
const COMPUTED = 'Org.OData.Core.V1.Computed';
// CSDL property type per AttributeMetadata type stem (attribute-metadata.mjs mapping); lookups are Guids behind _<name>_value.
const EDM = {
  UniqueIdentifier: 'Edm.Guid',
  Lookup: 'Edm.Guid',
  String: 'Edm.String',
  Memo: 'Edm.String',
  EntityName: 'Edm.String',
  MultiSelectPicklist: 'Edm.String',
  Integer: 'Edm.Int32',
  Picklist: 'Edm.Int32',
  State: 'Edm.Int32',
  Status: 'Edm.Int32',
  BigInt: 'Edm.Int64',
  Decimal: 'Edm.Decimal',
  Money: 'Edm.Decimal',
  Double: 'Edm.Double',
  Boolean: 'Edm.Boolean',
  DateTime: 'Edm.DateTimeOffset',
  File: 'Edm.Binary',
  Image: 'Edm.Binary',
  ManagedProperty: 'mscrm.BooleanManagedProperty',
};
const stemOf = (attribute) =>
  attribute['@odata.type'].replace(/^#Microsoft\.Dynamics\.CRM\./, '').replace(/AttributeMetadata$/, '');
// Change log: state.dataverse.metadataLog, appended by the metadata writers (the service reads it through changeLog).
// One entry per changed item: { seq, at, op, kind, logical, name }
//   seq      integer, 1-based, strictly increasing: a writer appends with last seq + 1. The server stamp is the last seq.
//   at       when the change happened (ISO string, Date or epoch ms); its UTC time is the time part of the stamp.
//   op       'add' | 'change' | 'delete'
//   kind     'entity' | 'attribute' | 'relationship' | 'optionset'
//   logical  table logical name for entity and attribute entries, else null
//   name     attribute LogicalName, relationship SchemaName or option set Name
// MetadataIds are derived here, so writers log names only. Entries are never trimmed; a stamp below the first entry is expired.
// Change responses keep these base keys; each expansion is filtered by the query section named here.
const CHANGE_KEYS = new Set(['@odata.type', 'MetadataId', 'LogicalName', 'HasChanged']);
const NESTED = {
  Attributes: 'AttributeQuery',
  Keys: 'KeyQuery',
  OneToManyRelationships: 'RelationshipQuery',
  ManyToOneRelationships: 'RelationshipQuery',
  ManyToManyRelationships: 'RelationshipQuery',
};
const ALIASES = { AttributeTypeCode: 'AttributeType' };
const ENTITY_CHILD_COLLECTIONS = new Set([...Object.keys(NESTED), 'Privileges']);

export { metadataComponentId } from './metadata-component-id.mjs';

// Localized label block; labels is an lcid-keyed object (Solution exports), fallback a plain text.
function labelBlock(labels, fallback, lcid) {
  const entries = Object.entries(labels ?? {})
    .filter(([code, text]) => /^\d+$/.test(code) && text !== undefined && text !== null && text !== '')
    .map(([code, text]) => [Number(code), String(text)]);
  if (!entries.length && fallback) entries.push([lcid, String(fallback)]);
  const label = ([code, text]) => ({
    Label: text,
    LanguageCode: code,
    IsManaged: false,
    MetadataId: null,
    HasChanged: null,
  });
  const user = entries.find(([code]) => code === lcid) ?? entries[0];
  return { LocalizedLabels: entries.map(label), UserLocalizedLabel: user ? label(user) : null };
}

// LabelLanguages=<lcid,...>: keeps only those LocalizedLabels entries, anywhere in the shape. No languages = unchanged.
function limitLabels(value, languages) {
  const wanted = listOf(languages).map(Number);
  if (!wanted.length) return value;
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== 'object') return node;
    const out = {};
    for (const [key, child] of Object.entries(node)) {
      out[key] =
        key === 'LocalizedLabels' && Array.isArray(child)
          ? child.filter((label) => wanted.includes(label.LanguageCode))
          : walk(child);
    }
    return out;
  };
  return walk(value);
}

// Flag enum value: a number, a flag name list ("Attributes,Relationships") or the enum form Microsoft.Dynamics.CRM.Type'All'. Absent = fallback.
function flagBits(value, table, fallback, type) {
  if (value == null || value === '') return fallback;
  if (/^\d+$/.test(String(value))) return Number(value);
  let bits = 0;
  for (const part of String(value)
    .split(/[,|+\s]+/)
    .filter(Boolean)) {
    const bit =
      table[
        part
          .replace(/^Microsoft\.Dynamics\.CRM\.\w+/i, '')
          .replaceAll("'", '')
          .toLowerCase()
      ];
    if (!bit) throw unsupported(`Unknown ${type} value '${part}'.`);
    bits |= bit;
  }
  return bits;
}
const entityFilterBits = (value) => flagBits(value, ENTITY_FILTERS, ENTITY_FILTERS.entity, 'EntityFilters');
const deletedBits = (value) => flagBits(value, DELETED_FILTERS, 0, 'DeletedMetadataFilters'); // absent: no deleted items (the docs need both a stamp and a filter)

// ManagedProperty flags arrive as booleans or as { Value } (BooleanManagedProperty); a missing value is false.
const boolOf = (value) => (value !== null && typeof value === 'object' ? value.Value === true : value === true);
const auditFlag = (value, canBeChanged, name) => ({
  Value: boolOf(value),
  CanBeChanged: canBeChanged,
  ManagedPropertyLogicalName: name,
});

// As the connection relationships of the import (solution-schema.mjs): the export says it, else the reference that lists
// the relationships of a standard table. What the metadata API wrote wins. Another table gets no answer here.
function connectionsFlag({ s, m, logical }) {
  const written = m?.dataverseMetadata?.IsConnectionsEnabled;
  const enabled = written ?? s?.connections ?? (connectionReference(logical) ? true : undefined);
  return enabled === undefined ? {} : { IsConnectionsEnabled: managed('canmodifyconnectionsettings', boolOf(enabled)) };
}

// Mapping dataverseMetadata: a key the shape already has takes the mapping's value (identity keys excluded).
function withOverrides(shape, overrides) {
  for (const [key, value] of Object.entries(overrides ?? {}))
    if (!OVERRIDE_SKIP.has(key) && Object.hasOwn(shape, key)) shape[key] = value;
  return shape;
}

const optionOf = (o, lcid) => ({
  Value: o.value,
  Label: labelBlock(o.labels, o.label ?? String(o.value), lcid),
  Description: labelBlock(o.descriptionLabels, null, lcid),
  Color: o.color ?? null,
  IsManaged: false,
  ExternalValue: o.externalValue ?? null,
  ParentValues: [],
  Tag: null,
  IsHidden: o.isHidden ?? false,
  MetadataId: null,
  HasChanged: null,
  ...(o.state !== undefined ? { State: o.state } : {}),
  ...(o.defaultStatus !== undefined ? { DefaultStatus: o.defaultStatus } : {}),
});

// $filter over metadata: eq/ne, and/or/not, parentheses, string/number/GUID/boolean/null and
// enum literals (Namespace.Type'Member'). '+' separates tokens outside string literals.
const TOKEN =
  /^[\s+]*(?:(\()|(\))|'((?:[^']|'')*)'|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])|(-?\d+(?:\.\d+)?)|([a-z_][\w.]*(?:\/[a-z_]\w*)*)(?:'((?:[^']|'')*)')?)/i; // NOSONAR: regex kept: a rewrite would change matches or captures

function toToken(m) {
  if (m[1]) return { t: '(' };
  if (m[2]) return { t: ')' };
  if (m[3] !== undefined) return { t: 'lit', v: m[3].replaceAll("''", "'") };
  if (m[4]) return { t: 'lit', v: m[4] };
  if (m[5]) return { t: 'lit', v: Number(m[5]) };
  if (m[7] !== undefined) return { t: 'lit', v: m[7].replaceAll("''", "'") };
  return { t: 'id', v: m[6] };
}

function tokenize(text) {
  const tokens = [];
  let rest = text;
  while (/[^\s+]/.test(rest)) {
    const m = TOKEN.exec(rest);
    if (!m) throw unsupported(`Unsupported $filter syntax: ${text}`);
    tokens.push(toToken(m));
    rest = rest.slice(m[0].length);
  }
  return tokens;
}

// Each open parenthesis is one level. The limit lives in the parser, so every caller of it is protected.
const MAX_FILTER_NESTING = 100;
const filterNestingError = () =>
  new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
    innerCode: '0x80060888',
    route: true,
  });

// Microsoft.Dynamics.CRM.In and NotIn over metadata name one property and a list of values: the same as a run of eq or ne
// (live cov-operations md-filter-crm-in).
const MEMBERSHIP_CALL =
  /Microsoft\.Dynamics\.CRM\.(In|NotIn)\(\s*PropertyName\s*=\s*'(\w+(?:\/\w+)*)'\s*,\s*PropertyValues\s*=\s*\[([^\]]*)\]\s*\)/g;
const LIST_VALUE = /'(?:[^']|'')*'|[^,\s]+/g;
function withMembershipCalls(text) {
  return text.replace(MEMBERSHIP_CALL, (call, name, property, list) => {
    const values = list.match(LIST_VALUE) ?? [];
    if (!values.length) return call;
    const operator = name === 'In' ? 'eq' : 'ne';
    const terms = values.map((value) => `${property} ${operator} ${value}`);
    return `(${terms.join(name === 'In' ? ' or ' : ' and ')})`;
  });
}

function parseFilter(text) {
  const tokens = tokenize(text);
  let i = 0;
  let depth = 0;
  const fail = () => {
    throw unsupported(`Unsupported $filter expression: ${text}`);
  };
  const word = (w) => tokens[i]?.t === 'id' && tokens[i].v === w;
  const orExpr = () => {
    let node = andExpr();
    while (word('or')) {
      i++;
      node = { op: 'or', a: node, b: andExpr() };
    }
    return node;
  };
  const andExpr = () => {
    let node = notExpr();
    while (word('and')) {
      i++;
      node = { op: 'and', a: node, b: notExpr() };
    }
    return node;
  };
  // A run of `not` is consumed in a loop: an even run cancels out and an odd run is one negation, whatever its length.
  const notExpr = () => {
    let negations = 0;
    while (word('not')) {
      i++;
      negations++;
    }
    const node = comparison();
    return negations % 2 === 1 ? { op: 'not', a: node } : node;
  };
  const nestedOrExpr = () => {
    if (++depth > MAX_FILTER_NESTING) throw filterNestingError();
    try {
      return orExpr();
    } finally {
      depth -= 1;
    }
  };
  const comparison = () => {
    if (tokens[i]?.t === '(') {
      i++;
      const node = nestedOrExpr();
      if (tokens[i]?.t !== ')') fail();
      i++;
      return node;
    }
    const left = tokens[i];
    const op = tokens[i + 1];
    if (left?.t !== 'id' || FILTER_KEYWORDS.has(left.v) || op?.t !== 'id' || !['eq', 'ne'].includes(op.v)) fail();
    i += 2;
    const right = tokens[i++];
    const path = left.v.split('/');
    if (right?.t === 'lit') return { op: op.v, path, value: right.v };
    if (right?.t === 'id' && ['true', 'false', 'null'].includes(right.v))
      return { op: op.v, path, value: right.v === 'null' ? null : right.v === 'true' };
    return fail();
  };
  const node = orExpr();
  if (i !== tokens.length) fail();
  return node;
}

function equal(a, b) {
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  if (typeof a === 'string' && typeof b === 'string' && GUID.test(a) && GUID.test(b))
    return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

// Property names address own properties only: an inherited Object member is never a metadata value.
const ownProperty = (current, key) => (current == null || !Object.hasOwn(current, key) ? undefined : current[key]);

// A condition on a path through a label is refused (live cov-operations md-filter-label-path).
function assertNoLabelCondition(node, items) {
  if (node.a) assertNoLabelCondition(node.a, items);
  if (node.b) assertNoLabelCondition(node.b, items);
  const first = node.path?.length > 1 ? node.path[0] : null;
  if (first && items.some((item) => Array.isArray(item?.[first]?.LocalizedLabels)))
    throw new DataError(`Conditions based on property ${first} is not supported`, 400, 'InvalidRequest', {
      innerCode: '0x80044183',
    });
}

function evaluate(node, item) {
  if (node.op === 'and') return evaluate(node.a, item) && evaluate(node.b, item);
  if (node.op === 'or') return evaluate(node.a, item) || evaluate(node.b, item);
  if (node.op === 'not') return !evaluate(node.a, item);
  const value = node.path.reduce(ownProperty, item);
  const same = equal(value, node.value);
  return node.op === 'eq' ? same : !same;
}

// RetrieveMetadataChanges conditions: Value.Type picks the coercion; Guid and enum text compare through equal().
// A plain JSON value (Web API) is taken as it is; a typed { Type, Value } is coerced by its type.
function coerceValue(value) {
  if (Array.isArray(value)) return value.map(coerceValue);
  if (value === null || typeof value !== 'object') return value ?? null;
  const type = String(value.Type ?? '');
  const raw = value.Value ?? null;
  if (type.endsWith('[]')) return listOf(raw);
  if (type.endsWith('Boolean')) return String(raw).toLowerCase() === 'true';
  if (/(Int16|Int32|Int64|Decimal|Double)$/.test(type)) return Number(raw);
  return raw;
}

// Nested Value properties (RequiredLevel/Value style) compare by their Value.
const unwrap = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && 'Value' in value ? value.Value : value;
const nodesOf = (value) => {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
};

function conditionMatches(item, c) {
  const actual = unwrap(item[ALIASES[c.PropertyName] ?? c.PropertyName]);
  const want = coerceValue(c.Value);
  switch (c.ConditionOperator) {
    case 'Equals':
      return equal(actual, want);
    case 'NotEquals':
      return !equal(actual, want);
    case 'In':
      return [want].flat().some((v) => equal(actual, v));
    case 'NotIn':
      return ![want].flat().some((v) => equal(actual, v));
    case 'GreaterThan':
      return actual > want;
    case 'LessThan':
      return actual < want;
    default:
      throw unsupported(`Unsupported metadata condition: ${c.ConditionOperator}`);
  }
}

// Conditions and nested Filters combine under the one FilterOperator (And when absent). Nothing to test matches every item.
function matchesAll(item, criteria) {
  const conditions = nodesOf(criteria?.Conditions);
  const filters = nodesOf(criteria?.Filters);
  if (!conditions.length && !filters.length) return true;
  const results = [...conditions.map((c) => conditionMatches(item, c)), ...filters.map((f) => matchesAll(item, f))];
  const or = String(criteria.FilterOperator ?? 'And').toLowerCase() === 'or' || String(criteria.FilterOperator) === '1';
  return or ? results.some(Boolean) : results.every(Boolean);
}

// Scalar entity criteria can reject a table before its columns and relationships are expanded.
// Preserve the full evaluation path for criteria that explicitly inspect a child collection.
function criteriaNeedsChildren(criteria) {
  return (
    nodesOf(criteria?.Conditions).some((condition) => ENTITY_CHILD_COLLECTIONS.has(condition.PropertyName)) ||
    nodesOf(criteria?.Filters).some(criteriaNeedsChildren)
  );
}

// ManagedProperty<T> members (MANAGED_MEMBERS, the table the SOAP writer shares) are objects in the JSON too: a plain value
// becomes { Value, CanBeChanged, ManagedPropertyLogicalName }. Members already in that shape are left as they are.
function managedMembers(meta, contracts) {
  for (const contract of contracts) {
    for (const [name, logical] of Object.entries(MANAGED_MEMBERS[contract] ?? {})) {
      const value = meta[name];
      if (value === undefined || (value !== null && typeof value === 'object')) continue;
      meta[name] = { Value: value, CanBeChanged: true, ManagedPropertyLogicalName: logical };
    }
  }
  return meta;
}

// attribute-metadata.mjs reports enum members by number (the grid shape: Format, ImeMode); the Web API names them, as the
// SOAP serializer does through the same table (ENUM_MEMBERS).
const ENUM_MEMBERS_BY_CONTRACT = Map.groupBy(Object.entries(ENUM_MEMBERS), ([key]) => key.slice(0, key.indexOf('.')));
function enumMembers(meta, contracts) {
  for (const contract of contracts) {
    for (const [key, names] of ENUM_MEMBERS_BY_CONTRACT.get(contract) ?? []) {
      const name = key.slice(contract.length + 1);
      if (typeof meta[name] === 'number' && names[meta[name]] !== undefined) meta[name] = names[meta[name]];
    }
  }
  return meta;
}

// One requested item: null when its Criteria fails; else the base keys plus the requested properties (all when none are named).
// With a property list, or all properties (live cov2-operations metadata-changes-all-properties), the platform writes every property of the complex type, the entity without its type, and the
// attributes by logical name; HasChanged is null in a full read (live gaps ops.retrieve-metadata-changes).
function completeChange(entity, query, full, source, rank = () => 0) {
  const askedIn = (props) => {
    const names = listOf(props?.PropertyNames);
    return (name) =>
      props?.AllProperties === true ||
      names.includes(name) ||
      (CHANGE_KEYS.has(name) && !(full && name === 'HasChanged'));
  };
  const changed = (item) => (full ? { ...item, HasChanged: null } : item);
  const out = completeMetadataItem(changed(entity), 'ComplexEntityMetadata', askedIn(query.Properties), {
    typed: false,
    source,
  });
  const sources = new Map((source.Attributes ?? []).map((attribute) => [attribute.LogicalName, attribute]));
  if (Array.isArray(entity.Attributes)) {
    const asked = askedIn(query.AttributeQuery?.Properties ?? { AllProperties: true });
    out.Attributes = [...entity.Attributes]
      .sort((a, b) => (a.LogicalName < b.LogicalName ? -1 : Number(a.LogicalName > b.LogicalName)))
      .map((attribute) =>
        // Nested values keep the member order of RetrieveEntity (live cov2-operations metadata-changes-all-properties).
        nestedInPlatformOrder(
          completeMetadataItem(
            changed(attribute),
            String(attribute['@odata.type'] ?? '').replace('#Microsoft.Dynamics.CRM.', ''),
            asked,
            { source: sources.get(attribute.LogicalName) ?? attribute },
          ),
        ),
      );
  }
  // Keys and relationships are complete items of their complex types too, untyped; the platform's file, image and
  // duplicate detection relationships come first (live cov-operations metadata-changes-relationship-key-query).
  for (const [name, type, section, id] of CHANGE_CHILDREN) {
    if (!Array.isArray(entity[name])) continue;
    const asked = askedIn(query[section]?.Properties ?? { AllProperties: true });
    const own = new Map((source[name] ?? []).map((child) => [child[id], child]));
    // Many-to-one relationships keep the Web API's order of them (live cov2-operations metadata-changes-all-properties).
    const ordered =
      name !== 'OneToManyRelationships'
        ? entity[name]
        : leadingFirst(
            [...entity[name]].sort((a, b) => rank(a[id]) - rank(b[id])),
            name,
            (child) => own.get(child[id]) ?? child,
          );
    out[name] = ordered.map((child) =>
      inPlatformOrder(
        completeMetadataItem(changed(child), type, asked, { typed: false, source: own.get(child[id]) ?? child }),
        type,
      ),
    );
  }
  return withoutExtensionData(out);
}

const CHANGE_CHILDREN = [
  ['Keys', 'ComplexEntityKeyMetadata', 'KeyQuery', 'LogicalName'],
  ['OneToManyRelationships', 'ComplexOneToManyRelationshipMetadata', 'RelationshipQuery', 'SchemaName'],
  ['ManyToOneRelationships', 'ComplexOneToManyRelationshipMetadata', 'RelationshipQuery', 'SchemaName'],
  ['ManyToManyRelationships', 'ComplexManyToManyRelationshipMetadata', 'RelationshipQuery', 'SchemaName'],
];

// A value without the SDK-only ExtensionData members, at any depth.
function withoutExtensionData(value) {
  if (Array.isArray(value)) return value.map(withoutExtensionData);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'ExtensionData')
      .map(([key, item]) => [key, withoutExtensionData(item)]),
  );
}

// Member order of the nested complex values of a RetrieveEntity attribute (live cov-operations
// retrieve-entity-by-name-empty-id): a managed property writes its value first; an option and an option set write their
// primitive members, then the members of a derived type ('*'), then the labels.
const MANAGED_ORDER = ['Value', 'CanBeChanged', 'ManagedPropertyLogicalName'];
const OPTION_ORDER = [
  '@odata.type',
  'Value',
  'Color',
  'IsManaged',
  'ExternalValue',
  'ParentValues',
  'Tag',
  'IsHidden',
  'MetadataId',
  'HasChanged',
  '*',
  'Label',
  'Description',
];
const OPTION_SET_ORDER = [
  '@odata.type',
  'ParentOptionSetName',
  'IsCustomOptionSet',
  'IsGlobal',
  'IsManaged',
  'Name',
  'ExternalTypeName',
  'OptionSetType',
  'IntroducedVersion',
  'MetadataId',
  'HasChanged',
  'TrueOption',
  'FalseOption',
  'Options',
  '*',
  'Description',
  'DisplayName',
  'IsCustomizable',
];

const LEADING = new Set(['fileattachment', 'imagedescriptor', 'duplicaterecord']);
const RELATIONSHIP_LISTS = [
  ['OneToManyRelationships', 'ComplexOneToManyRelationshipMetadata', 'ReferencingEntity'],
  ['ManyToOneRelationships', 'ComplexOneToManyRelationshipMetadata', 'ReferencedEntity'],
  ['ManyToManyRelationships', 'ComplexManyToManyRelationshipMetadata', 'Entity2LogicalName'],
];

/** A relationship list with the platform's file, image and duplicate detection relationships first. */
function leadingFirst(list, name, sourceOf = (r) => r) {
  const side = RELATIONSHIP_LISTS.find(([listName]) => listName === name)?.[2];
  const leading = (r) => LEADING.has(sourceOf(r)[side]);
  return [...list.filter(leading), ...list.filter((r) => !leading(r))];
}

/** The object with its members in the order given; members the order does not name take the '*' place. */
function inMemberOrder(value, order) {
  const rank = (key) => (order.includes(key) ? order.indexOf(key) : order.indexOf('*'));
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => rank(a) - rank(b)));
}

/** A nested value of a RetrieveEntity attribute with its members in the platform's order, at any depth. */
function nestedInPlatformOrder(value, key) {
  if (Array.isArray(value)) return value.map((item) => nestedInPlatformOrder(item, key));
  if (value === null || typeof value !== 'object') return value;
  const ordered = Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, nestedInPlatformOrder(item, name)]),
  );
  if ('ManagedPropertyLogicalName' in value) return inMemberOrder(ordered, MANAGED_ORDER);
  if (key === 'OptionSet') return inMemberOrder(ordered, OPTION_SET_ORDER);
  if (key === 'Options' || key === 'TrueOption' || key === 'FalseOption') return inMemberOrder(ordered, OPTION_ORDER);
  return ordered;
}

/**
 * The entity of a RetrieveEntity answer over HTTP: every property of the complex type, the collections asked for filled. An
 * attribute names its complex type (live cov-operations retrieve-entity-by-name-empty-id).
 */
const completeEntityAnswer = (entity) => {
  const out = completeMetadataItem(entity, 'ComplexEntityMetadata', (name) => name in entity, { typed: false });
  if (Array.isArray(entity.Attributes))
    out.Attributes = entity.Attributes.map((attribute) => {
      const type =
        String(attribute['@odata.type'] ?? '')
          .replace('#Microsoft.Dynamics.CRM.', 'Complex')
          .replace('ComplexComplex', 'Complex') || 'ComplexAttributeMetadata';
      const item = nestedInPlatformOrder(completeMetadataItem(withoutExtensionData(attribute), type, () => true));
      if (item['@odata.type'] != null) item['@odata.type'] = CRM_TYPE + type;
      // Numbers are spelled as their declared Edm type writes them (an integral double keeps its ".0").
      const layout = metadataLayout(type.replace(/^Complex/, '')) ?? new Map();
      for (const [name, value] of Object.entries(item)) item[name] = primitiveJson(value, layout.get(name)?.type);
      // An option set of the declared type is written untyped.
      if (item.OptionSet?.['@odata.type'] === CRM_TYPE + 'OptionSetMetadata') {
        const { '@odata.type': _declared, ...optionSet } = item.OptionSet; // NOSONAR: the declared type is left out
        item.OptionSet = optionSet;
      }
      return item;
    });
  // The message lists the platform's file, image and duplicate detection relationships first (live cov-operations
  // retrieve-entity-combined-filters), and writes each item in its complex type's order.
  for (const [name, type] of RELATIONSHIP_LISTS)
    if (Array.isArray(entity[name])) out[name] = inPlatformOrder(leadingFirst(entity[name], name), type);
  // A key is the complex key type, untyped and without the job id.
  if (Array.isArray(entity.Keys))
    out.Keys = entity.Keys.map((key) =>
      completeMetadataItem(withoutExtensionData(key), 'ComplexEntityKeyMetadata', () => true, { typed: false }),
    );
  return out;
};

function projectChange(item, section, checkCriteria = true) {
  if (checkCriteria && !matchesAll(item, section?.Criteria)) return null;
  const props = section?.Properties ?? { AllProperties: true };
  const names = listOf(props.PropertyNames);
  const out = {};
  for (const [key, value] of Object.entries(item)) {
    if (CHANGE_KEYS.has(key) || props.AllProperties === true || names.includes(key)) out[key] = value;
  }
  if (typeof out['@odata.type'] === 'string')
    out['@odata.type'] = out['@odata.type'].replace('#Microsoft.Dynamics.CRM.', '#Microsoft.Dynamics.CRM.Complex');
  return out;
}

const CSDL_TYPES = `<EntityType Name="crmbaseentity" Abstract="true" />
<EntityType Name="expando" BaseType="mscrm.crmbaseentity" OpenType="true" />
<EntityType Name="crmmodelbaseentity" Abstract="true" />
<EntityType Name="principal" BaseType="mscrm.crmbaseentity" Abstract="true">
  <Key>
    <PropertyRef Name="ownerid" />
  </Key>
  <Property Name="ownerid" Type="Edm.Guid" />
</EntityType>















<EnumType Name="SchemaType">
  <Member Name="Standard" />
  <Member Name="Core" />
  <Member Name="Full" />
  <Member Name="Uno" />
</EnumType>



<ComplexType Name="MetadataConditionValue">
  <Property Name="Type" Type="Edm.String" />
  <Property Name="Value" Type="Edm.String" />
</ComplexType>


<ComplexType Name="MetadataQueryExpression">
  <Property Name="Properties" Type="mscrm.MetadataPropertiesExpression" />
  <Property Name="Criteria" Type="mscrm.MetadataFilterExpression" />
</ComplexType>`;

// Bound to the role table, so emitted only when that table exists.
const CSDL_ROLE_ACTIONS = `<Action Name="AddPrivilegesRole" IsBound="true">
  <Parameter Name="entity" Type="mscrm.role" Nullable="false" />
  <Parameter Name="Privileges" Type="Collection(mscrm.RolePrivilege)" />
</Action>`;

// Bound to the systemuser table, so emitted only when that table exists.
const CSDL_USER_FUNCTIONS = `<Function Name="RetrieveUserPrivileges" IsBound="true">
  <Parameter Name="entity" Type="mscrm.systemuser" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveUserPrivilegesResponse" Nullable="false" />
</Function>
<Function Name="RetrievePrincipalAccess" IsBound="true">
  <Parameter Name="entity" Type="mscrm.systemuser" Nullable="false" />
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <ReturnType Type="mscrm.RetrievePrincipalAccessResponse" Nullable="false" />
</Function>`;

const CSDL_OPERATIONS = `<Function Name="WhoAmI">
  <ReturnType Type="mscrm.WhoAmIResponse" Nullable="false" />
</Function>
<Function Name="RetrieveMetadataChanges">
  <Parameter Name="Query" Type="mscrm.EntityQueryExpression" />
  <Parameter Name="ClientVersionStamp" Type="Edm.String" />
  <Parameter Name="DeletedMetadataFilters" Type="mscrm.DeletedMetadataFilters" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveMetadataChangesResponse" Nullable="false" />
</Function>
<Function Name="RetrieveVersion">
  <ReturnType Type="mscrm.RetrieveVersionResponse" Nullable="false" />
</Function>
<Function Name="RetrieveCurrentOrganization">
  <Parameter Name="AccessType" Type="mscrm.EndpointAccessType" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveCurrentOrganizationResponse" Nullable="false" />
</Function>
<Function Name="RetrieveTotalRecordCount">
  <Parameter Name="EntityNames" Type="Collection(Edm.String)" />
  <ReturnType Type="mscrm.RetrieveTotalRecordCountResponse" Nullable="false" />
</Function>
<Action Name="CreateMultiple" IsBound="true">
  <Parameter Name="entityset" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
  <Parameter Name="Targets" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
  <ReturnType Type="mscrm.CreateMultipleResponse" Nullable="false" />
</Action>
<Action Name="UpdateMultiple" IsBound="true">
  <Parameter Name="entityset" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
  <Parameter Name="Targets" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
</Action>
<Action Name="UpsertMultiple" IsBound="true">
  <Parameter Name="entityset" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
  <Parameter Name="Targets" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
</Action>
<Action Name="DeleteMultiple" IsBound="true">
  <Parameter Name="entityset" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
  <Parameter Name="Targets" Type="Collection(mscrm.crmbaseentity)" Nullable="false" />
</Action>
<Action Name="GrantAccess">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="PrincipalAccess" Type="mscrm.PrincipalAccess" />
</Action>
<Action Name="ModifyAccess">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="PrincipalAccess" Type="mscrm.PrincipalAccess" />
</Action>
<Action Name="RevokeAccess">
  <Parameter Name="Target" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="Revokee" Type="mscrm.crmbaseentity" Nullable="false" />
</Action>`;

const CSDL_IMPORTS = `<FunctionImport Name="WhoAmI" Function="mscrm.WhoAmI" IncludeInServiceDocument="false" />
<FunctionImport Name="RetrieveVersion" Function="mscrm.RetrieveVersion" IncludeInServiceDocument="false" />
<FunctionImport Name="RetrieveCurrentOrganization" Function="mscrm.RetrieveCurrentOrganization" IncludeInServiceDocument="false" />
<FunctionImport Name="RetrieveTotalRecordCount" Function="mscrm.RetrieveTotalRecordCount" IncludeInServiceDocument="false" />
<FunctionImport Name="RetrieveMetadataChanges" Function="mscrm.RetrieveMetadataChanges" IncludeInServiceDocument="false" />
<ActionImport Name="GrantAccess" Action="mscrm.GrantAccess" />
<ActionImport Name="ModifyAccess" Action="mscrm.ModifyAccess" />
<ActionImport Name="RevokeAccess" Action="mscrm.RevokeAccess" />`;

function fromMapping(logical, nav, rel) {
  // Writer-stored labels (relationship writer: displayLabels / descriptionLabels on the mapping relationship) travel with the record.
  const labels = {
    displayLabels: rel.displayLabels,
    descriptionLabels: rel.descriptionLabels,
    relationshipBehavior: rel.relationshipBehavior,
    introducedVersion: rel.introducedVersion,
    isCustomizable: rel.isCustomizable,
    isManaged: rel.managedLayer === true || rel.isManaged,
    isCustomRelationship: rel.isCustomRelationship,
    isValidForAdvancedFind: rel.isValidForAdvancedFind,
    securityTypes: rel.securityTypes,
    dataverseMetadata: rel.dataverseMetadata,
    associatedMenu: rel.associatedMenu,
    menu1: rel.menu1,
    menu2: rel.menu2,
  };
  const schemaName = relationshipSchemaName(logical, nav, rel);
  if (rel.intersect) {
    return {
      ...labels,
      type: 'N:N',
      schemaName,
      intersectEntity: rel.intersect.entity,
      entity1: logical,
      attribute1: rel.intersect.from,
      nav1: nav,
      entity2: rel.entity,
      attribute2: rel.intersect.to,
      nav2: rel.partner ?? null,
    };
  }
  if (!rel.many) {
    // Lookup on this table: the table is the referencing side.
    return {
      ...labels,
      type: '1:N',
      schemaName,
      referencedEntity: rel.entity,
      referencedAttribute: rel.to,
      referencingEntity: logical,
      referencingAttribute: rel.from,
      referencedNav: rel.partner ?? null,
      referencingNav: nav,
      cascade: rel.cascade,
      hierarchical: rel.hierarchical === true,
    };
  }
  return {
    ...labels,
    type: '1:N',
    schemaName,
    referencedEntity: logical,
    referencedAttribute: rel.from,
    referencingEntity: rel.entity,
    referencingAttribute: rel.to,
    referencedNav: nav,
    referencingNav: rel.partner ?? null,
    cascade: rel.cascade,
    hierarchical: rel.hierarchical === true,
  };
}

// The relationships of a lookup to several tables that have one navigation name in common: the mapping keeps the one that
// the service binds, and `shared` names the others. $metadata can name a navigation only once: it leaves them out.
const mappedRecords = (logical, nav, { shared = [], ...rel }) => [
  fromMapping(logical, nav, rel),
  ...shared.map((other) => ({
    ...fromMapping(logical, nav, { ...rel, ...other, partner: other.schemaName }),
    sharesNavigation: true,
  })),
];

function addOwnerNavigation(navs, logical, lookup) {
  if (!PRINCIPAL_TABLES.has(logical))
    navs.get(logical).push({
      name: lookup.LogicalName,
      target: null,
      type: 'mscrm.principal',
      lookup: lookup.LogicalName,
      partner: null,
    });
}

function addLookupTargetNavigations(navs, logical, lookup, known, oneToMany, singleNav) {
  for (const target of lookup.Targets ?? []) {
    if (!known.has(target)) continue;
    const rel = oneToMany.find(
      (r) =>
        r.referencingEntity === logical &&
        r.referencingAttribute === lookup.LogicalName &&
        r.referencedEntity === target,
    );
    if (rel?.sharesNavigation) continue;
    // Standard tables can expose a structural organization GUID without a navigation or binding.
    if (!rel && organizationNavigation(lookup.LogicalName, target) && standardTableDef(logical)) continue;
    navs.get(logical).push({
      name: rel?.referencingNav ?? singleNav(lookup, target),
      target,
      type: `mscrm.${target}`,
      lookup: lookup.LogicalName,
      referencedAttribute: rel?.referencedAttribute,
      partner: rel?.referencedNav ?? rel?.schemaName ?? null,
    });
  }
}

function declaresNavigation(rel, logical, name) {
  const left = rel.nav1 ?? rel.schemaName;
  if (rel.entity1 === logical && left === name) return true;
  if (rel.entity2 !== logical) return false;
  return rel.entity1 === logical
    ? selfInverseName(left, rel.nav2, rel.schemaName) === name
    : (rel.nav2 ?? rel.schemaName) === name;
}

// Explicit navigations take precedence over the generated inverse, just as in webApiRelationships.
function secondNavigation(r, left, navs, manyToMany, tables) {
  if (r.entity1 !== r.entity2) return r.nav2 ?? r.schemaName;
  const logical = r.entity1;
  const { src } = tables.get(logical);
  const mapped = src.m?.relationships;
  const name = mapped?.[left]
    ? mappedInverseName(logical, left, mapped[left], mapped)
    : selfInverseName(left, r.nav2, r.schemaName);
  if (!name) return null;
  if (Object.hasOwn(mapped ?? {}, name)) {
    const existing = mapped[name];
    return existing.intersect?.entity === r.intersectEntity &&
      existing.entity === logical &&
      (existing.schemaName ?? existing.intersect?.entity) === r.schemaName
      ? name
      : null;
  }
  if (inverseShadowsColumn(src, name) || navs.get(logical).some((nav) => nav.name === name)) return null;
  const declared = manyToMany.some((rel) => rel !== r && declaresNavigation(rel, logical, name));
  return declared ? null : name;
}

// A mapped self lookup may name a singular target instead of a Targets array.
// Only a matching, explicit relationship supplies a route. A field alone cannot name one.
function addMappedSelfLookup(navs, source, lookup, rel) {
  const { src } = source;
  const field = src.fields[lookup.LogicalName];
  const name = rel.referencingNav;
  if (
    src.s ||
    src.def ||
    src.isVirtual ||
    !name ||
    field?.target !== src.logical ||
    field.targets ||
    field.lookupTargets
  )
    return;
  const mapping = own(src.m?.relationships, name);
  if (
    mapping?.many !== false ||
    mapping.entity !== src.logical ||
    mapping.from !== lookup.LogicalName ||
    mapping.to !== src.idColumn ||
    mapping.intersect
  )
    return;
  if (
    lookup.IsValidODataAttribute === false ||
    !/^[A-Za-z_]\w*$/.test(name) ||
    name === (rel.referencedNav ?? rel.schemaName)
  )
    return;
  if (name !== lookup.LogicalName && inverseShadowsColumn(src, name)) return;
  navs.get(src.logical).push({
    name,
    target: src.logical,
    type: `mscrm.${src.logical}`,
    lookup: lookup.LogicalName,
    partner: rel.referencedNav,
  });
}

// Some standard relationships use a scalar GUID, including an inherited activity column.
// The catalog supplies the navigation actually routed by standardNavigation.
function addScalarNavigation(navs, tables, rel) {
  const source = tables.get(rel.referencingEntity);
  if (!source.src.def || !source.src.m || !tables.get(rel.referencedEntity).src.m || !rel.referencingNav) return;
  const explicit = source.src.m.relationships ?? {};
  const mapping = Object.hasOwn(explicit, rel.referencingNav)
    ? explicit[rel.referencingNav]
    : standardRelationshipsFor(rel.referencingEntity)[rel.referencingNav];
  if (
    mapping?.many !== false ||
    mapping.entity !== rel.referencedEntity ||
    mapping.from !== rel.referencingAttribute ||
    mapping.to !== rel.referencedAttribute
  )
    return;
  const column = source.attributes.find((a) => a.LogicalName === mapping.from);
  if (
    !column ||
    (column.IsValidODataAttribute === false && !column.IsPrimaryId) ||
    stemOf(column) !== 'UniqueIdentifier'
  )
    return;
  navs.get(rel.referencingEntity).push({
    name: rel.referencingNav,
    target: mapping.entity,
    type: `mscrm.${mapping.entity}`,
    scalar: mapping.from,
    referencedAttribute: mapping.to,
    partner: rel.referencedNav ?? rel.schemaName,
  });
}

function addCsdlRelationshipNavigations(navs, oneToMany, manyToMany, lookupOf, singleNav, tables) {
  const intersections = new Set(manyToMany.map((rel) => rel.intersectEntity));
  for (const r of oneToMany) {
    if (r.sharesNavigation) continue;
    const lookup = lookupOf(r.referencingEntity, r.referencingAttribute);
    if (!lookup && !intersections.has(r.referencingEntity)) addScalarNavigation(navs, tables, r);
    if (lookup?.AttributeType === 'Lookup' && !lookup.Targets?.length && r.referencingEntity === r.referencedEntity)
      addMappedSelfLookup(navs, tables.get(r.referencingEntity), lookup, r);
    navs.get(r.referencedEntity).push({
      name: r.referencedNav ?? r.schemaName,
      target: r.referencingEntity,
      type: `Collection(mscrm.${r.referencingEntity})`,
      partner: r.referencingNav ?? (lookup ? singleNav(lookup, r.referencedEntity) : r.referencingAttribute),
    });
  }
  for (const r of manyToMany) {
    // The Solution and relationship metadata can use one navigation name for both roles.
    // Only the Web API surface qualifies the second end of a self-referencing N:N.
    const left = r.nav1 ?? r.schemaName;
    const right = secondNavigation(r, left, navs, manyToMany, tables);
    navs.get(r.entity1).push({ name: left, target: r.entity2, type: `Collection(mscrm.${r.entity2})`, partner: right });
    if (right)
      navs
        .get(r.entity2)
        .push({ name: right, target: r.entity1, type: `Collection(mscrm.${r.entity1})`, partner: left });
  }
}

function deduplicateCsdlNavigations(navs) {
  for (const [logical, entries] of navs) {
    const seen = new Set();
    navs.set(
      logical,
      entries.filter((entry) => {
        // Source relationships win in relationshipRecords. Multiple records can
        // describe one identical HTTP navigation with different inverse names;
        // retain its first source declaration, never merge differing targets.
        const identity = JSON.stringify([entry.name, entry.target, entry.type, entry.lookup ?? null]);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      }),
    );
  }
}

function compareLogicalNames(a, b) {
  if (a.LogicalName < b.LogicalName) return -1;
  if (a.LogicalName > b.LogicalName) return 1;
  return 0;
}

function sourcePropertyComparator(src) {
  const declared = mappedODataPropertyOrder(src.m) ?? mappedODataPropertyOrder(src.s);
  const rank = new Map((declared ?? []).map((name, index) => [name, index]));
  return (a, b) => {
    const left = rank.get(a.name),
      right = rank.get(b.name);
    if (left === right) return byName(a, b);
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return left - right;
  };
}

function applyStandardWriteFlags(src, name, meta) {
  // Attribute metadata for these standard write-only properties is more restrictive than the table catalog.
  if (src.def?.attributes?.[name] && meta.IsValidForRead === false) {
    if (name === 'subscriptionid' || (src.logical === 'solution' && name === 'thumbprint'))
      meta.IsValidForUpdate = false;
    if (src.logical === 'organization' && (name === 'telemetryinstrumentationkey' || name === 'tokenkey'))
      meta.IsValidForCreate = false;
  }
}

// Preserve existing local read exclusions. For nested facts use attributeOf's precedence:
// a Dataverse override wins over exported facts, and compact attributes use synthesized flags.
export function unreadableField(field) {
  if (field?.validForRead === false) return true;
  const override = field?.dataverseMetadata?.IsValidForRead;
  if (typeof override === 'boolean') return !override;
  if (field?.columnMetadata?.validForRead !== false) return false;
  return !COMPACT_TYPES.has(String(field.columnMetadata.type ?? field.dataverseType ?? '').toLowerCase());
}

// Exported access flags can describe a retired attribute. Explicit OData facts take precedence.
function applyAttributeVisibility(src, name, facts, meta) {
  if (src.def?.primaryIdAttribute === name && src.idColumn === name) {
    // Standard exports mark even immutable keys as updatable. The app module key is an exception.
    if (src.logical !== 'appmodule') meta.IsValidForUpdate = false;
    if (src.def.isActivity && src.logical !== 'activitypointer') meta.IsValidODataAttribute = false;
  }
  applyStandardWriteFlags(src, name, meta);
  if (meta.IsValidForCreate === false && meta.IsValidForRead === false && meta.IsValidForUpdate === false)
    meta.IsValidODataAttribute = false;
  if (typeof facts.isValidODataAttribute === 'boolean') meta.IsValidODataAttribute = facts.isValidODataAttribute;
}

function buildCsdlProperties(attributes, src, edm, annotations, webApi) {
  return attributes
    .filter((attribute) => attribute.IsValidODataAttribute !== false || attribute.LogicalName === src.idColumn)
    .map((attribute) => {
      const lookup = stemOf(attribute) === 'Lookup';
      const isId = attribute.LogicalName === src.idColumn;
      return {
        name: lookup ? `_${attribute.LogicalName}_value` : attribute.LogicalName,
        type: edm(attribute, src.fields[attribute.LogicalName]),
        id: isId,
        scale: ['Decimal', 'Money'].includes(stemOf(attribute)),
        computed: lookup || isId,
        label: labelText(attribute.DisplayName),
      };
    })
    .sort(sourcePropertyComparator(src))
    .map((property) =>
      xmlElement(
        'Property',
        {
          Name: property.name,
          Type: property.type,
          Unicode: webApi && property.type === 'Edm.String' ? 'false' : null,
          Nullable: property.id && !webApi ? 'false' : null,
          Scale: property.scale ? 'Variable' : null,
        },
        annotations && property.label ? xmlElement('Annotation', { Term: DESCRIPTION, String: property.label }) : [],
        annotations && property.computed ? xmlElement('Annotation', { Term: COMPUTED, Bool: 'true' }) : [],
      ),
    );
}

function csdlConstraint(navigation, tables, attributes) {
  if (navigation.scalar && !attributes.some((field) => field.LogicalName === navigation.scalar)) return [];
  if (!navigation.lookup && !navigation.scalar) return [];
  const target = tables.get(navigation.target);
  const reference = navigation.referencedAttribute;
  const declared =
    reference &&
    reference !== target?.src.idColumn &&
    target?.attributes.some(
      (field) =>
        field.LogicalName === reference &&
        field.IsValidODataAttribute !== false &&
        stemOf(field) === 'UniqueIdentifier',
    );
  return xmlElement('ReferentialConstraint', {
    Property: navigation.scalar ?? `_${navigation.lookup}_value`,
    ReferencedProperty: declared ? reference : (target?.src.idColumn ?? 'ownerid'),
  });
}

function buildCsdlNavigation(logical, derived, navs, byName, partnerOf, tables, { webApi, attributes }) {
  const inheritedNavs = derived ? navs.get('activitypointer') : [];
  return navs
    .get(logical)
    .filter(
      (navigation) =>
        !inheritedNavs.some(
          (base) =>
            base.name === navigation.name &&
            base.type === navigation.type &&
            base.lookup === navigation.lookup &&
            base.target === navigation.target,
        ),
    )
    .sort(byName)
    .map((navigation) =>
      xmlElement(
        'NavigationProperty',
        {
          Name: navigation.name,
          Type: navigation.type,
          Nullable:
            (webApi && !navigation.type.startsWith('Collection(')) ||
            organizationNavigation(navigation.name, navigation.target)
              ? 'false'
              : null,
          Partner: partnerOf(logical, navigation),
        },
        csdlConstraint(navigation, tables, attributes),
      ),
    );
}

// Complete the CSDL pair without creating a writable store relationship. Source partners take precedence.
function addOrganizationPartners(tables, oneToMany) {
  if (!tables.has('organization')) return;
  for (const [logical, { src }] of tables) {
    if (!implicitOrganizationLookup(src)) continue;
    const name = `organization_${logical}`;
    if (
      oneToMany.some(
        (rel) =>
          (rel.referencingEntity === logical && rel.referencingAttribute === 'organizationid') ||
          (rel.referencedEntity === 'organization' && (rel.referencedNav ?? rel.schemaName) === name),
      )
    )
      continue;
    oneToMany.push({
      referencedEntity: 'organization',
      referencedNav: name,
      referencingEntity: logical,
      referencingAttribute: 'organizationid',
      referencingNav: 'organizationid',
    });
  }
}

// A collection contributes its named partner or the lookup column. A lookup
// contributes its named partner or the relationship schema. Reject duplicate claims.
function missingSelfRole(src, roles, name) {
  const { logical, idColumn } = src;
  const matches = roles.filter(([nav, rel]) => {
    if (rel.intersect || rel.entity !== logical || typeof rel.many !== 'boolean') return false;
    const fallback = rel.many ? rel.to : relationshipSchemaName(logical, nav, rel);
    return (rel.partner ?? fallback) === name;
  });
  if (matches.length > 1 || own(src.m.relationships, name)) return null;
  const inverse = matches[0]?.[1];
  if (!inverse) return { column: name, many: false };
  const many = inverse.many === false;
  if ((many ? inverse.to : inverse.from) !== idColumn) return null;
  const column = many ? inverse.from : inverse.to;
  if ((many || column !== name) && inverseShadowsColumn(src, name)) return null;
  const schemaName = relationshipSchemaName(logical, ...matches[0]).toLowerCase();
  if (
    roles.some(
      ([nav, rel]) => rel !== inverse && relationshipSchemaName(logical, nav, rel).toLowerCase() === schemaName,
    )
  )
    return null;
  return { column, many, inverse };
}

// File and image columns are built from their type alone (synthesize); the export's audit and CanModify* facts apply.
function withExportedFlags(attribute, facts = {}) {
  const flags = [
    ['canModifySearchSettings', 'IsValidForAdvancedFind'],
    ['canModifyRequirementLevelSettings', 'RequiredLevel'],
    ['canModifyIsSortableSettings', 'IsSortableEnabled'],
    ['canModifyGlobalFilterSettings', 'IsGlobalFilterEnabled'],
    ['canModifyAdditionalSettings', 'CanModifyAdditionalSettings'],
    ['isRenameable', 'IsRenameable'],
  ];
  for (const [fact, property] of flags)
    if (typeof facts[fact] === 'boolean' && attribute[property])
      attribute[property] = { ...attribute[property], CanBeChanged: facts[fact] };
  if (typeof facts.isAuditEnabled === 'boolean')
    attribute.IsAuditEnabled = { ...attribute.IsAuditEnabled, Value: facts.isAuditEnabled };
  return attribute;
}

function attributeAmong(list, key) {
  const text = String(key ?? '').trim();
  const named = keyName(text) ?? (GUID.test(text) ? null : text.toLowerCase());
  return (
    list.find((a) => (named ? a.LogicalName === named : String(a.MetadataId).toLowerCase() === text.toLowerCase())) ??
    null
  );
}

// Native base Attributes JSON omits the discriminator for primary ids, generated image ids and generic Virtual
// companions.
function genericAttribute(src, attribute) {
  if (attribute['@odata.type'] === '#Microsoft.Dynamics.CRM.AttributeMetadata' || attribute.IsPrimaryId) return true;
  if (attribute.AttributeType !== 'Uniqueidentifier') return false;
  const image = src.fields[attribute.LogicalName.replace(/id$/, '')];
  return String(image?.columnMetadata?.type ?? image?.dataverseType ?? '').toLowerCase() === 'image';
}

// Native omits the discriminator of generic columns in an expanded collection too.
function expandedHttpAttributes(src, columns, optionSets) {
  // RetrieveEntity includes local option sets (live cov-operations retrieve-entity-by-name-empty-id).
  const hidden = optionSets ? ['GlobalOptionSet'] : ['OptionSet', 'GlobalOptionSet'];
  const generic = [...hidden, '@odata.type'];
  return columns
    .toSorted(compareLogicalNames)
    .map((attribute) => withoutNavigations(attribute, genericAttribute(src, attribute) ? generic : hidden));
}

function selectMetadata(item, select) {
  const names = listOf(select);
  if (!names.length) return item;
  const out = {};
  for (const key of ['@odata.type', 'MetadataId']) if (Object.hasOwn(item, key)) out[key] = item[key];
  for (const name of names) {
    const top = name.split('/')[0];
    if (Object.hasOwn(item, top)) out[top] = item[top];
  }
  // Entity() materializes these navigation arrays only for an explicit $expand. A sibling scalar $select
  // must not discard them; this also covers expanded empty collections without inventing missing metadata.
  // They keep the item's order, which is the order $expand named them.
  for (const name of Object.keys(item)) if (Object.hasOwn(NESTED, name)) out[name] = item[name];
  return out;
}

// A platform template must never fill in an authored record.
function addImplicitRelationships(records, src) {
  for (const rel of implicitRelationships(src)) {
    const key = rel.schemaName.toLowerCase();
    if (!records.has(key)) records.set(key, rel);
  }
}

// An exported column of a custom table, with the facts its kind implies.
function exportedColumnAttribute(src, attribute, byName) {
  const name = attribute.LogicalName;
  const out = { ...attribute };
  if (out['@odata.type'] === '#Microsoft.Dynamics.CRM.FileAttributeMetadata' || out.IsPrimaryImage != null)
    withExportedFlags(Object.assign(out, MEDIA_COLUMN), src.fields[name]?.columnMetadata);
  // A memo column can be a formula source like a text column: SourceType 0 unless the export says otherwise.
  if (out.AttributeType === 'Memo') out.SourceType ??= src.fields[name]?.columnMetadata?.sourceType ?? 0;
  out.IntroducedVersion ??= src.fields[name]?.columnMetadata?.introducedVersion ?? null;
  const base = name.endsWith('_base') ? byName.get(name.slice(0, -'_base'.length)) : null;
  if (base?.AttributeType === 'Money') Object.assign(out, BASE_CURRENCY, { CalculationOf: base.LogicalName });
  return out;
}

// changeLog: the metadataLog array (or a function returning it), see the entry shape above. extraCsdl: CSDL text appended to $metadata
// (the registry's csdlFragments()). clock: ms epoch; the seeded stamp (seq 0) is dated at creation, and expiry is measured from it.
// revision: optional key that changes whenever the tables may have changed; with it, $metadata is built once per revision.
// definitionsRevision: a key that changes with the definitions of tables, columns and relationships, or null inside a
// transaction; with it, the column definitions and the property order of a table are derived once. settled(): whether no
// transaction is open, so that what is derived now may be kept.
export function createMetadataService({
  organizationId,
  schema,
  mappings,
  mapping,
  lcid = 1033,
  virtualTables,
  globalOptionSets,
  managedProperties,
  deletedChoices,
  changeLog,
  extraCsdl,
  clock = () => Date.now(),
  revision,
  definitionsRevision = () => null,
  settled = () => true,
  observedMetadataVersion,
}) {
  const derived = createRevisionMemo(definitionsRevision, settled);
  const read = (source) => (typeof source === 'function' ? source() : source) ?? null;
  const schemaRoot = () => read(schema);
  const mappingRoot = () => read(mappings) ?? {};
  // mapping(logical): mappings()[logical] without building every mapping (source runs per table and column).
  const mappingOf = (logical) => (mapping ? (mapping(logical) ?? null) : own(mappingRoot(), logical));
  const virtualRoot = () => read(virtualTables) ?? {};
  // relationshipsOf reads only state.mappings; the service has the mappings, not the store.
  const storeOf = () => ({ state: { mappings: mappingRoot() } });
  const baseAt = clock();
  // A GUID lookup derives the id of every table; each derived name is hashed once per service.
  const metadataIds = new Map();
  const metadataIdOf = (kind, logical, name = null) => {
    const component = metadataComponentName(kind, logical, name);
    let id = metadataIds.get(component);
    if (id === undefined) {
      id = metadataUuidV5(organizationId, component).toLowerCase();
      // Request-supplied names derive ids too: the bound keeps the memo from growing without limit.
      if (metadataIds.size >= 65536) metadataIds.clear();
      metadataIds.set(component, id);
    }
    return id;
  };

  function logicalNames() {
    const names = [
      ...Object.keys(schemaRoot()?.tables ?? {}),
      ...Object.keys(mappingRoot()),
      ...Object.keys(virtualRoot().tables ?? {}),
    ];
    return [...new Set(names.map((name) => name.toLowerCase()))].sort((a, b) => Number(a > b) - Number(a < b));
  }

  // One read asks for a table's columns several times. A loaded schema object never changes (an edit yields another
  // object), so its column definitions are built once and shared: callers copy a definition before they change it.
  const solutionColumns = new WeakMap();
  function solutionColumnsOf(root, logical) {
    if (!solutionColumns.has(root)) solutionColumns.set(root, new Map());
    const tables = solutionColumns.get(root);
    if (!tables.has(logical)) tables.set(logical, tableFields(root, logical));
    return tables.get(logical);
  }

  // The export of a site writes a relationship to web roles as a member of the record. The table has the navigation property
  // of that name, and no column.
  function siteColumns(logical, columns) {
    const navigations = Object.keys(own(virtualRoot().relationships, logical) ?? {}).filter(
      (name) => columns[name]?.projected,
    );
    if (!navigations.length) return columns;
    return Object.fromEntries(Object.entries(columns).filter(([name]) => !navigations.includes(name)));
  }
  // A Solution that extends a table of the site can hold a few of its columns only: the table keeps those that the platform
  // gives it (model-driven-storage.mjs marks them as projected).
  const platformColumns = (s, columns) =>
    s.schemaComplete || s.completeFile
      ? {}
      : Object.fromEntries(Object.entries(columns).filter(([, field]) => field?.projected));

  // The columns of a table: s is its Solution schema table, m its mapping.
  function columnsOf(root, logical, s, m) {
    const thin = siteColumns(logical, mappedColumns(m));
    // API-created columns (customColumns, reapplied onto the mapping) stay above the standard columns.
    const custom = Object.fromEntries(
      Object.entries(thin).filter(
        ([, f]) => f?.columnMetadata?.isManaged === false && f?.columnMetadata?.isCustomizable === true,
      ),
    );
    const declaresColumns = s?.schemaComplete || s?.completeFile || Object.keys(s?.attributes ?? {}).length > 0;
    const fields = s
      ? {
          ...(!declaresColumns ? thin : platformColumns(s, thin)),
          ...standardFields(logical),
          ...solutionColumnsOf(root, logical),
          ...custom,
        }
      : { ...thin, ...standardFields(logical), ...custom };
    // A status or status reason without an exported definition has the system one.
    const choices = editedChoices({ dataverse: { globalOptionSets: read(globalOptionSets) } });
    const edited = choices.length ? { ...fields, ...m?.editedOptions } : (m?.editedOptions ?? {});
    for (const name of Object.keys(edited)) {
      const field = fields[name] ?? own(SYSTEM_COLUMNS, name);
      if (field) fields[name] = withEditedOptions(m, name, field, choices);
    }
    return fields;
  }

  // An exact entity set route takes priority over an extra spelling of a standard collection.
  function routedEntitySet(m, solution) {
    const set = standardEntitySet(m);
    if (set === m?.entitySet) return set;
    const claimed =
      Object.values(mappingRoot()).some((table) => table?.entitySet === set) ||
      Object.values(virtualRoot().tables ?? {}).some((table) => table.mapping?.entitySet === set) ||
      Object.values(schemaRoot()?.tables ?? {}).some(
        (table) => table !== solution && (table?.entitySetName ?? table?.entitySet) === set,
      );
    return claimed ? m.entitySet : set;
  }

  // One table as the service sees it: Solution schema table first, then store mapping, then virtual table.
  function source(name) {
    const logical = String(name ?? '').toLowerCase();
    const root = schemaRoot();
    const s = own(root?.tables, logical);
    const mapping = mappingOf(logical);
    const virtual = own(virtualRoot().tables, logical);
    const m = mapping ?? virtual?.mapping ?? null;
    if (!s && !m) return null;
    const std = standardTable(logical);
    // Standard file: Solution export > standard file > mapping. Its fields go under the Solution's.
    const def = standardTableDef(logical);
    const tableType = s?.tableType ?? m?.tableType ?? m?.dataverseMetadata?.TableType ?? def?.tableType;
    return {
      logical,
      s,
      m,
      def,
      lcid,
      isVirtual:
        s?.isVirtual ??
        (s?.tableType == null ? undefined : s.tableType === 'Virtual') ??
        m?.isVirtual ??
        (tableType == null ? undefined : tableType === 'Virtual') ??
        (!s && !mapping),
      // One ownership answer per table, shared with the security model: 'user' | 'org'.
      ownership: ownershipOf(logical, s, m),
      // A managed layer holds the table (projectManagedFlags): its system columns are managed with it.
      managedLayer: m?.dataverseMetadata?.managedLayer === true,
      // A Solution export that omits ownership takes the standard table's.
      ownershipType: !s?.ownership && def ? def.ownershipType : ownershipTypeName(logical, s, m),
      entitySet:
        s?.entitySetName ?? routedEntitySet(m, s) ?? s?.entitySet ?? std?.entitySet ?? pluralizeEntitySetName(logical),
      idColumn: s?.primaryIdAttribute ?? m?.idColumn ?? std?.primaryIdAttribute ?? `${logical}id`,
      primaryName:
        s?.primaryNameAttribute ?? def?.primaryNameAttribute ?? m?.nameColumn ?? std?.primaryNameAttribute ?? null,
      // Forms/views can introduce a table shell without declaring its columns.
      // An actual column definition retains structural authority, even when its
      // export is partial; only empty table shells supplement registered fields.
      fields: columnsOf(root, logical, s, m),
    };
  }

  function sourceFor(key) {
    const text = String(key ?? '').trim();
    const named = keyName(text);
    if (named) {
      const src = source(named);
      return src?.logical === named ? src : null;
    }

    if (GUID.test(text)) {
      const wanted = text.toLowerCase();
      const hit = logicalNames().find(
        (name) => (importedIdOf(mappingOf(name), 'entity') ?? metadataIdOf('entity', name)) === wanted,
      );
      return hit ? source(hit) : null;
    }
    return source(text);
  }

  // The SchemaName a source, the standard catalogue or the create body gives; undefined when none does.
  const statedSchemaName = (src) =>
    src.s?.schemaName ?? src.def?.schemaName ?? src.m?.dataverseMetadata?.schemaName ?? securitySchemaName(src.logical);
  const tableSchemaName = (src) => statedSchemaName(src) ?? capitalize(src.logical);

  function entityOf(src) {
    const dm = src.m?.dataverseMetadata ?? {};
    // TableType: the mapping's (elastic tables come from a create body or the standard file); Standard otherwise.
    const elastic = (src.s?.tableType ?? src.m?.tableType ?? dm.TableType ?? src.def?.tableType) === 'Elastic';
    let tableType = 'Standard';
    if (src.isVirtual) tableType = 'Virtual';
    else if (elastic) tableType = 'Elastic';
    // The platform's own tables are managed, and so are their labels, changed ones too (recorded 2026-12-24 on account,
    // contact and fax).
    const platform = Boolean(src.def);
    const tableLabels = (labels, fallback) => {
      const block = labelBlock(labels, fallback, lcid);
      for (const label of [...block.LocalizedLabels, block.UserLocalizedLabel]) if (label) label.IsManaged = platform;
      return block;
    };
    const shape = {
      TableType: tableType,
      DataSourceId: null,
      DataProviderId: null,
      MetadataId: importedIdOf(src.m, 'entity') ?? metadataIdOf('entity', src.logical),
      LogicalName: src.logical,
      SchemaName: tableSchemaName(src),
      EntitySetName: src.entitySet,
      LogicalCollectionName:
        src.s?.logicalCollectionName ?? src.def?.logicalCollectionName ?? src.m?.logicalCollectionName ?? src.entitySet,
      PrimaryIdAttribute: src.idColumn,
      PrimaryNameAttribute: src.primaryName,
      ObjectTypeCode: dm.ObjectTypeCode ?? objectTypeCode(src.logical),
      OwnershipType: src.ownershipType,
      IsCustomEntity: PREFIX.test(src.logical),
      // Only an unmanaged custom table can change it. A supplied Solution or mapping value wins over the standard one.
      IsCustomizable: {
        Value: src.s?.isCustomizable ?? isCustomizableTable(src.logical),
        CanBeChanged: PREFIX.test(src.logical) && !src.def && dm.managedLayer !== true,
        ManagedPropertyLogicalName: 'iscustomizable',
      },
      // Native answers Local for every table that is not partitioned or replicated.
      ClusterMode: 'Local',
      // Solution says so, else the standard table (the nine activitypointer-derived tables); false otherwise.
      IsActivity: Boolean(src.s?.isActivity ?? src.def?.isActivity),
      IsIntersect: Boolean(src.s?.isIntersect || src.m?.intersect),
      IsValidForAdvancedFind: true,
      IsPrivate: false,
      HasChanged: null,
      // A translated label replaces the one of its language that a Solution or the platform gives the table.
      // Labels the table writer (dataverse-metadata-tables.mjs) stores are dataverseMetadata.labels = { DisplayName, DisplayCollectionName, Description } of lcid maps.
      DisplayName: tableLabels(
        { ...(src.s?.labels ?? src.def?.labels), ...dm.labels?.DisplayName },
        src.m?.label ?? capitalize(src.logical),
      ),
      DisplayCollectionName: tableLabels(
        { ...(src.s?.collectionLabels ?? src.def?.collectionLabels), ...dm.labels?.DisplayCollectionName },
        src.m?.collectionLabel ?? capitalize(src.entitySet),
      ),
      Description: tableLabels({ ...src.s?.descriptionLabels, ...dm.labels?.Description }, null),
      // Opt-in per table: the flag marks the entity set in $metadata when annotations=true.
      ChangeTrackingEnabled: boolOf(
        src.s?.changeTrackingEnabled ?? src.m?.changeTrackingEnabled ?? dm.ChangeTrackingEnabled ?? false,
      ),
      // A supplied Solution or mapping fact wins. Else every custom, virtual and elastic table has it, a custom intersect
      // table does not, and the platform's tables differ (live list-bg-enhanced c-look entities, 2026-12-25, two runs). An
      // unknown system table is not asserted enabled or disabled.
      IsOptimisticConcurrencyEnabled:
        src.s?.isOptimisticConcurrencyEnabled ??
        src.m?.isOptimisticConcurrencyEnabled ??
        (PREFIX.test(src.logical) || src.isVirtual || elastic
          ? !(src.s?.isIntersect || src.m?.intersect)
          : optimisticConcurrencyOf(src.logical)),
      IsAuditEnabled: auditFlag(dm.IsAuditEnabled ?? src.s?.isAuditEnabled ?? false, true, 'canmodifyauditsettings'),
      ...connectionsFlag(src),
      ...(src.def ? { HasNotes: src.s?.relatedNotes ?? standardNoteTables().includes(src.logical) } : {}),
    };
    // Elastic tables take no charts or duplicate detection (the CanManyToMany message refuses their N:N relationships;
    // EntityMetadata has no such property).
    if (elastic) Object.assign(shape, { CanCreateCharts: false, IsDuplicateDetectionEnabled: false });
    const result = withOverrides(shape, dm);
    // EntityMetadata.IsManaged: a platform table, or one that a managed layer holds (dataverse-metadata-relationships.mjs
    // projectManagedFlags).
    result.IsManaged = platform || dm.managedLayer === true;
    if (src.isVirtual) result.TableType = 'Virtual';
    else result.TableType = elastic ? 'Elastic' : 'Standard';
    for (const [property, field] of [
      ['DataSourceId', 'dataSourceId'],
      ['DataProviderId', 'dataProviderId'],
    ])
      result[property] = src.s && Object.hasOwn(src.s, field) ? src.s[field] : (dm[property] ?? null);
    return result;
  }

  function synthesize(src, name, def, { attrType, typeName, type, id }) {
    const custom = PREFIX.test(name);
    const readOnly = READ_ONLY.has(name);
    let requiredDefault = 'None';
    if (id) requiredDefault = 'SystemRequired';
    else if (def.required) requiredDefault = 'ApplicationRequired';
    const required = REQUIRED[def.requiredLevel] ?? requiredDefault;
    const meta = {
      AttributeOf: null,
      AttributeType: attrType,
      AttributeTypeName: { Value: typeName },
      ColumnNumber: null,
      Description: labelBlock(def.descriptionLabels ?? null, null, lcid),
      DisplayName: labelBlock(def.labels, def.label ?? name, lcid),
      EntityLogicalName: src.logical,
      HasChanged: null,
      IsCustomAttribute: custom,
      IsCustomizable: { Value: true, CanBeChanged: custom, ManagedPropertyLogicalName: 'iscustomizable' },
      // The defaults and logical names below are guesses: only the property types are documented.
      IsRenameable: { Value: true, CanBeChanged: custom, ManagedPropertyLogicalName: 'isrenameable' },
      IsSortableEnabled: {
        Value: false,
        CanBeChanged: custom,
        ManagedPropertyLogicalName: 'canmodifyissortablesettings',
      },
      IsGlobalFilterEnabled: {
        Value: false,
        CanBeChanged: custom,
        ManagedPropertyLogicalName: 'canmodifyglobalfiltersettings',
      },
      CanModifyAdditionalSettings: {
        Value: true,
        CanBeChanged: custom,
        ManagedPropertyLogicalName: 'canmodifyadditionalsettings',
      },
      IsManaged: false,
      IsLogical: false,
      IsValidODataAttribute: true,
      IsPrimaryId: id,
      IsPrimaryName: name === src.primaryName,
      IsValidForAdvancedFind: !id,
      IsValidForCreate: def.validForCreate ?? (name === 'statecode' ? false : !readOnly),
      IsValidForRead: def.validForRead ?? true,
      IsValidForUpdate: def.validForUpdate ?? !(id || readOnly),
      LogicalName: name,
      RequiredLevel: {
        Value: required,
        CanBeChanged: true,
        ManagedPropertyLogicalName: 'canmodifyrequirementlevelsettings',
      },
      SchemaName: def.schemaName ?? capitalize(name),
    };
    if (['String', 'Memo'].includes(attrType)) meta.MaxLength = def.maxLength ?? null;
    if (['Integer', 'BigInt', 'Decimal', 'Double', 'Money'].includes(attrType))
      Object.assign(meta, { MinValue: def.minValue ?? null, MaxValue: def.maxValue ?? null });
    if (['Decimal', 'Double', 'Money'].includes(attrType))
      meta.Precision = def.precision ?? (attrType === 'Money' ? 2 : null);
    if (attrType === 'DateTime') {
      Object.assign(meta, {
        Format: isDateOnlyField(def) ? 'DateOnly' : 'DateAndTime',
        DateTimeBehavior: { Value: def.dateTimeBehavior ?? 'UserLocal' },
        // Custom, changeable columns only (CreatedOn/ModifiedOn report False).
        CanChangeDateTimeBehavior: {
          Value: custom && !readOnly,
          CanBeChanged: custom,
          ManagedPropertyLogicalName: 'canmodifybehavior',
        },
      });
    }
    if (['Lookup', 'Customer', 'Owner'].includes(attrType)) {
      const defaults = { Owner: ['systemuser', 'team'], Customer: ['account', 'contact'] }[attrType] ?? [];
      meta.Targets = def.targets ?? def.lookupTargets ?? defaults;
    }
    if (CHOICE_TYPES.has(type)) meta.OptionSet = optionSetOf(src, name, type, def);
    return meta;
  }

  function optionSetOf(src, name, type, def) {
    let options = def.options;
    let optionSetType = 'Picklist';
    if (type === 'state') {
      options = def.states ?? def.options;
      optionSetType = 'State';
    } else if (type === 'status') {
      options = def.statuses ?? def.options;
      optionSetType = 'Status';
    }
    return {
      MetadataId: metadataIdOf('optionset', src.logical, name),
      Name: `${src.logical}_${name}`,
      OptionSetType: optionSetType,
      IsGlobal: false,
      IsCustomOptionSet: false,
      IsManaged: false,
      HasChanged: null,
      Options: (options ?? []).map((o) => optionOf(o, lcid)),
    };
  }

  function bindOptionSet(meta, src, name, type, def) {
    // Global binding: the mapping's globalOptionSet, or the column writer's columnMetadata.optionSet ({ isGlobal, name }).
    const bound = def.columnMetadata?.optionSet;
    const globalName = def.globalOptionSet ?? (bound?.isGlobal ? bound.name : null);
    if (globalName) meta.GlobalOptionSet = globalNamed(globalName);
    if (meta.GlobalOptionSet) meta.OptionSet = meta.GlobalOptionSet;
    // A choice column has its choice even when the source lists no options. A local one is <table>_<column>.
    if (CHOICE_TYPES.has(type)) meta.OptionSet ??= optionSetOf(src, name, type, def);
    const set = meta.OptionSet;
    if (set && (set.MetadataId == null || set.Name == null))
      meta.OptionSet = {
        ...set,
        Name: set.Name ?? `${src.logical}_${name}`,
        MetadataId:
          set.MetadataId ?? metadataIdOf('optionset', ...(set.IsGlobal && set.Name ? [set.Name] : [src.logical, name])),
      };
  }

  // Full AttributeMetadata from exported column facts when present, else the compact shape from the field.
  // The tables a note can be about: the stated ones and each table whose notes a Solution or the metadata API switched on.
  // The platform lists exactly the tables with HasNotes (live list-bg-enhanced c-look noteTargets, 2026-12-25, two runs).
  function addNoteTables(src, name, meta) {
    if (src.logical !== 'annotation' || name !== 'objectid') return;
    const created = Object.entries(mappingRoot()).filter(
      ([, mapping]) => mapping?.dataverseMetadata?.HasNotes === true,
    );
    meta.Targets = [
      ...new Set([
        ...(meta.Targets ?? []),
        ...(schemaRoot()?.targets?.['annotation/objectid'] ?? []),
        ...created.map(([logical]) => logical),
      ]),
    ].sort((a, b) => Number(a > b) - Number(a < b));
  }

  function attributeOf(src, name, def) {
    const id = name === src.idColumn;
    // ownerid is the owner lookup whatever type the export or mapping gives it.
    let type;
    if (id) type = 'primarykey';
    else if (name === 'ownerid') type = 'owner';
    else type = String(def.columnMetadata?.type ?? def.dataverseType ?? 'nvarchar').toLowerCase();
    const [attrType, stem, typeName] = TYPES[type] ?? TYPES.nvarchar;
    const facts = def.columnMetadata ?? {};
    const compact = COMPACT_TYPES.has(type);
    const exported =
      def.columnMetadata && !compact
        ? attributeMetadata(src.logical, name, def, { primaryName: src.primaryName, lcid })
        : null;
    const meta =
      exported ??
      synthesize(
        src,
        name,
        compact
          ? {
              ...def,
              labels: def.labels ?? facts.labels,
              descriptionLabels: def.descriptionLabels ?? facts.descriptionLabels,
              requiredLevel: def.requiredLevel ?? facts.requiredLevel,
              // A file or image column keeps its SchemaName as sent (live cov10-operations 1797693612364
              // r10-column-put-full-retrieved-definition.doc.typed.read: pqwp_doc).
              schemaName: def.schemaName ?? facts.schemaName,
            }
          : def,
        { attrType, typeName, type, id },
      );
    // attribute-metadata.mjs reports RequiredLevel as its number; the Web API names it (synthesize and the docs use the name).
    if (typeof meta.RequiredLevel?.Value === 'number')
      meta.RequiredLevel = { ...meta.RequiredLevel, Value: REQUIRED_NAMES[meta.RequiredLevel.Value] };
    const custom = PREFIX.test(name);
    const dm = def.dataverseMetadata ?? {};
    // A managed layer holds the column (projectManagedFlags), or the column is a system column of a table a managed layer
    // holds; a column the metadata API created on top (the origin pair, no layer of its own) stays unmanaged.
    if (
      def.managedLayer === true ||
      (src.managedLayer && !(facts.isManaged === false && facts.isCustomizable === true))
    )
      meta.IsManaged = true;
    // The file default size and mapping keys (maxSizeInKB, canStoreFullImage, isPrimaryImage, globalOptionSet) are guesses.
    if (type === 'file') meta.MaxSizeInKB = facts.maxSizeInKB ?? null;
    if (type === 'image')
      Object.assign(meta, {
        MaxSizeInKB: facts.maxSizeInKB ?? 10240,
        CanStoreFullImage: facts.canStoreFullImage ?? def.canStoreFullImage ?? false,
        IsPrimaryImage: facts.isPrimaryImage ?? null,
      });
    meta.IsSecured = boolOf(dm.IsSecured ?? facts.isSecured ?? meta.IsSecured ?? false);
    if (isSecurableLookup(src.logical, name, type, facts.isCustomField ?? custom))
      Object.assign(meta, { CanBeSecuredForRead: true, CanBeSecuredForCreate: true, CanBeSecuredForUpdate: true });
    // Solution exports may omit system columns. Their generated definitions lack mapping flags.
    const mappedAudit = src.fields[name]
      ? undefined
      : (src.m?.fields?.[name]?.dataverseMetadata?.IsAuditEnabled ??
        src.m?.fieldMetadata?.[name]?.dataverseMetadata?.IsAuditEnabled);
    meta.IsAuditEnabled = {
      CanBeChanged: custom,
      ManagedPropertyLogicalName: 'canmodifyauditsettings',
      ...meta.IsAuditEnabled,
      Value: boolOf(mappedAudit ?? dm.IsAuditEnabled ?? meta.IsAuditEnabled?.Value ?? false),
    };
    addNoteTables(src, name, meta);
    applyAttributeVisibility(src, name, facts, meta);
    bindOptionSet(meta, src, name, type, def);
    const shaped = Object.assign(withOverrides(meta, dm), {
      '@odata.type': `#Microsoft.Dynamics.CRM.${stem}AttributeMetadata`,
      MetadataId: importedIdOf(src.m, 'attribute', name) ?? metadataIdOf('attribute', src.logical, name),
      AttributeType: attrType,
    });
    return enumMembers(managedMembers(shaped, ['AttributeMetadata', `${stem}AttributeMetadata`]), [
      'AttributeMetadata',
      `${stem}AttributeMetadata`,
    ]);
  }

  // Lookup companion inference needs presence of two target names, not the
  // bodies of every column on every target. Retain source/standard/custom
  // precedence from source(), without normalizing unrelated target columns.
  function targetHasPhonetic(name) {
    const logical = String(name ?? '').toLowerCase();
    const phonetic = ['yominame', 'yomifullname'];
    const standard = standardFields(logical);
    if (phonetic.some((column) => Object.hasOwn(standard, column))) return true;
    const s = own(schemaRoot()?.tables, logical);
    const m = mappingOf(logical) ?? own(virtualRoot().tables, logical)?.mapping;
    if (s && Object.values(s.attributes ?? {}).some((attribute) => phonetic.includes(attribute.name))) return true;
    const declaresColumns = s?.schemaComplete || s?.completeFile || Object.keys(s?.attributes ?? {}).length > 0;
    return phonetic.some((column) => {
      const fields = m?.fields ?? {},
        metadata = m?.fieldMetadata ?? {};
      const fieldPresent = Object.prototype.propertyIsEnumerable.call(fields, column);
      const metadataPresent = Object.prototype.propertyIsEnumerable.call(metadata, column);
      if (!fieldPresent && !metadataPresent) return false;
      if (!s || !declaresColumns) return true;
      let field = metadataPresent ? metadata[column] : fields[column];
      if (metadataPresent && fields[column] && typeof fields[column] === 'object')
        field = { ...metadata[column], ...fields[column] };
      return field?.columnMetadata?.isManaged === false && field?.columnMetadata?.isCustomizable === true;
    });
  }

  function recordFieldsOf(src) {
    // A table whose mapping lists every column the platform reports (mapping.metadataAttributes "declared": the captured
    // sharepointdocument definition, sharepoint-document-table.mjs) gets no system or generated companion columns.
    if (src.m?.metadataAttributes === 'declared')
      return { [src.idColumn]: { dataverseType: 'primarykey' }, ...src.fields };
    const system = src.isVirtual ? {} : { ...SYSTEM_COLUMNS, ...(src.ownership === 'user' ? OWNER_COLUMNS : {}) };
    if (implicitOrganizationLookup(src)) system.organizationid = ORGANIZATION_LOOKUP;
    // The standard file lists every column of its tables: backgroundoperation, for one, has no statecode and no owner.
    const defaults = src.def
      ? Object.fromEntries(Object.entries(system).filter(([name]) => Object.hasOwn(src.def.attributes, name)))
      : system;
    const targets = new Map();
    return implicitAttributes(
      src,
      // A rollup column brings its platform companions (<column>_date and <column>_state, dataverse-rollup.mjs).
      withRollupCompanions({ [src.idColumn]: { dataverseType: 'primarykey' }, ...defaults, ...src.fields }),
      {
        targetHasPhonetic: (logical) => {
          if (!targets.has(logical)) targets.set(logical, targetHasPhonetic(logical));
          return targets.get(logical);
        },
      },
    );
  }

  function attributesOf(src) {
    const all = recordFieldsOf(src);
    const list = Object.entries(all).map(([name, def]) => attributeOf(src, name, def));
    // Without an explicit value, the only image column of a table is its primary image.
    const images = list.filter((a) => a['@odata.type'] === '#Microsoft.Dynamics.CRM.ImageAttributeMetadata');
    for (const image of images) image.IsPrimaryImage ??= images.length === 1;
    return list;
  }

  // An unmanaged custom table of a Solution export or mapping: the Web API answers every property of its definitions,
  // with the platform's provisioning defaults (dataverse-metadata-defaults.mjs) where the source says nothing.
  const customTable = (src) => PREFIX.test(src.logical) && !src.def && !src.isVirtual && !src.managedLayer;
  const tableFacts = (src) => src.m?.dataverseMetadata ?? {};

  // Labels of custom components carry generated ids: one per owner (the nearest item with a MetadataId), property path
  // and language, so a LocalizedLabels entry and the UserLocalizedLabel of the same language share it.
  function withLabelIds(value, scope, { global = false } = {}) {
    if (Array.isArray(value)) {
      value.forEach((item, index) =>
        withLabelIds(item, `${scope}/${item?.Value ?? item?.LogicalName ?? item?.SchemaName ?? index}`),
      );
      return value;
    }
    // A global choice keeps the label ids its definition has (globalSets).
    if (value === null || typeof value !== 'object' || (value.IsGlobal === true && !global)) return value;
    const owner = typeof value.MetadataId === 'string' && GUID.test(value.MetadataId) ? value.MetadataId : scope;
    for (const [key, child] of Object.entries(value)) {
      if (child && typeof child === 'object' && Array.isArray(child.LocalizedLabels))
        withLabelBlockIds(child, owner, key);
      else withLabelIds(child, `${owner}/${key}`);
    }
    return value;
  }
  // The labels of one label block without an id get the id of their owner, property and language.
  function withLabelBlockIds(block, owner, key) {
    for (const label of [...block.LocalizedLabels, block.UserLocalizedLabel])
      if (label && label.MetadataId == null)
        label.MetadataId = metadataIdOf('label', owner, `${key}:${label.LanguageCode}`);
  }

  // Column-level org facts of a mapping (dataverseMetadata.attributes.<column>): column number, created and modified
  // dates, and any other property the platform assigned.
  const columnFacts = (src, name) => own(tableFacts(src).attributes, name) ?? {};

  /** The Web API definition of a custom table: its source facts over the platform's defaults for a custom table. */
  function httpEntity(src, entity) {
    if (!customTable(src)) return entity;
    const dm = tableFacts(src);
    const image = attributesOf(src).find((a) => a.IsPrimaryImage === true);
    const out = {
      ...CUSTOM_TABLE_DEFAULTS,
      ...entity,
      CollectionSchemaName: collectionSchemaName(entity.SchemaName, src.logical, entity.LogicalCollectionName),
      ReportViewName: `Filtered${entity.SchemaName}`,
      PrimaryImageAttribute: image?.LogicalName ?? null,
      HasNotes: src.s?.relatedNotes ?? CUSTOM_TABLE_DEFAULTS.HasNotes,
    };
    completeMetadata(out, 'EntityMetadata');
    return withLabelIds(withOverrides(managedMembers(out, ['EntityMetadata']), dm), '');
  }

  // The source of a lookup's target table: the table itself for a self-reference, none without a target.
  function lookupTargetSource(src, target) {
    if (!target) return null;
    return target === src.logical ? src : source(target);
  }

  // A column of a standard table has its own number, dates, version and form and grid flags too (recorded: the column
  // metadata of contact in a hosted list answer, for platform columns and for one that a solution added).
  function withCreationFacts(src, attribute) {
    const name = attribute.LogicalName;
    const recorded = src.def ? recordedColumn(src.logical, name) : null;
    const facts = { ...attribute, ...recorded };
    // An export states the flags of its columns.
    if (src.fields[name]?.columnMetadata?.displayMask != null)
      for (const flag of ['IsValidForForm', 'IsValidForGrid']) facts[flag] = attribute[flag];
    const added = columnFacts(src, name);
    Object.assign(facts, added);
    // A column added to the table (recorded 2026-12-24 on account): its labels have ids, and Settings is an empty list.
    return added.ColumnNumber ? withLabelIds({ ...facts, Settings: facts.Settings ?? [] }, '') : facts;
  }

  // The columns as the SDK messages answer them: with the facts of the Web API's definitions.
  function sdkAttributesOf(src) {
    if (!customTable(src)) return httpAttributesOf(src);
    const facts = creationFactsOf(src);
    return attributesOf(src).map((attribute) => ({ ...attribute, ...facts[attribute.LogicalName] }));
  }

  // What the Web API's definitions say about the creation of each column, where they say something.
  const creationFactsOf = (src) =>
    Object.fromEntries(
      httpAttributesOf(src).map((attribute) => [
        attribute.LogicalName,
        Object.fromEntries(CREATION_FACTS.filter((key) => attribute[key] != null).map((key) => [key, attribute[key]])),
      ]),
    );

  /** The Web API definitions of a table's columns: a custom table's platform columns take their platform definitions. */
  function httpAttributesOf(src) {
    const list = attributesOf(src);
    if (!customTable(src)) return list.map((attribute) => withCreationFacts(src, attribute));
    const entity = httpEntity(src, entityOf(src));
    const byName = new Map(list.map((a) => [a.LogicalName, a]));
    const table = {
      idColumn: src.idColumn,
      schemaName: entity.SchemaName,
      // The texts of the platform's columns name the table as its Solution does. Assumed: a later translation leaves them.
      label: pickLabel(src.s?.labels, lcid) ?? entity.DisplayName?.UserLocalizedLabel?.Label ?? null,
      ownership: src.ownership,
    };
    // A lookup's name column is as long as its target's primary name column.
    const targetNameLength = (lookup) => {
      const [target] = lookup.Targets ?? [];
      const targetSrc = lookupTargetSource(src, target);
      if (!targetSrc?.primaryName || !customTable(targetSrc)) return null;
      const def = targetSrc.fields[targetSrc.primaryName];
      return def?.columnMetadata?.maxLength ?? def?.maxLength ?? null;
    };
    return list.map((attribute) => {
      const name = attribute.LogicalName;
      const exported = Boolean(src.fields[name]?.columnMetadata);
      const platform = exported
        ? null
        : (systemColumn(name, table) ?? companionColumn(name, (column) => byName.get(column), { targetNameLength }));
      const out = platform
        ? platformColumnAttribute(attribute, platform, entity)
        : exportedColumnAttribute(src, attribute, byName);
      if (out.OptionSet) {
        out.OptionSet = httpOptionSet(out.OptionSet, out, entity, list);
        // A local choice is its own GlobalOptionSet navigation target.
        out.GlobalOptionSet ??= out.OptionSet;
      }
      const type = castName(out['@odata.type'] ?? '#Microsoft.Dynamics.CRM.AttributeMetadata');
      completeMetadata(out, type, CUSTOM_COLUMN_DEFAULTS);
      Object.assign(out, columnFacts(src, name));
      return withLabelIds(out, '');
    });
  }

  // A platform column of a custom table: its platform facts and labels, versioned and dated like its table.
  function platformColumnAttribute(attribute, platform, entity) {
    const out = { ...attribute, ...platform.facts };
    for (const property of ['DisplayName', 'Description'])
      out[property] = labelBlock(platform.labels[property] ? { [lcid]: platform.labels[property] } : null, null, lcid);
    out.ColumnNumber = platform.columnNumber ?? null;
    out.IntroducedVersion = entity.IntroducedVersion;
    out.CreatedOn = entity.CreatedOn;
    out.ModifiedOn = entity.CreatedOn;
    return out;
  }

  // A custom table's local choice as the Web API writes it: the OptionSetType by member name, a state or status choice
  // labelled and versioned like its column and table, and typed options (a custom table's states are Active (0) and
  // Inactive (1), each defaulting to the first status of that state).
  function httpOptionSet(set, column, entity, columns) {
    const out = { ...set, OptionSetType: OPTION_SET_TYPES[set.OptionSetType] ?? set.OptionSetType };
    if (set.IsGlobal) return out;
    const kind = out.OptionSetType;
    if (kind === 'State' || kind === 'Status') {
      const unlabelled = (block) => structuredClone(block ?? labelBlock(null, null, lcid));
      Object.assign(out, {
        IsCustomOptionSet: true,
        ExternalTypeName: null,
        IntroducedVersion: entity.IntroducedVersion,
        ParentOptionSetName: null,
        DisplayName: unlabelled(column.DisplayName),
        Description: unlabelled(column.Description),
        IsCustomizable: managed('iscustomizable', true),
      });
      for (const block of [out.DisplayName, out.Description])
        for (const label of [...block.LocalizedLabels, block.UserLocalizedLabel]) if (label) label.MetadataId = null;
      const statuses = columns.find((a) => a.AttributeType === 'Status')?.OptionSet?.Options ?? [];
      out.Options = (out.Options ?? []).map((option) => {
        const typed = { ...option, '@odata.type': `#Microsoft.Dynamics.CRM.${kind}OptionMetadata` };
        if (kind === 'State') {
          typed.DefaultStatus ??= statuses.find((status) => status.State === option.Value)?.Value ?? null;
          typed.InvariantName ??= ['Active', 'Inactive'][option.Value] ?? null;
        } else typed.TransitionData ??= null;
        return completeMetadata(typed, `${kind}OptionMetadata`);
      });
    }
    for (const property of ['TrueOption', 'FalseOption'])
      if (out[property])
        out[property] = completeMetadata({ ...out[property], ParentValues: [], IsHidden: false }, 'OptionMetadata');
    return completeMetadata(out, kind === 'Boolean' ? 'BooleanOptionSetMetadata' : 'OptionSetMetadata');
  }

  // A custom table's keys: synchronous, export and secondary key flags off, as a key the Web API creates has them;
  // export facts (dataverseMetadata.keys.<key>) win.
  function httpKeysOf(src) {
    const list = keysOf(src);
    if (!customTable(src)) return list;
    return list.map((key) => {
      const out = completeMetadata(
        { ...key, IsSynchronous: false, IsExportKey: false, IsSecondaryKey: false },
        'EntityKeyMetadata',
      );
      return withLabelIds(withOverrides(out, own(tableFacts(src).keys, key.LogicalName)), '');
    });
  }

  // One column by logical name or MetadataId text; null when the table has none.
  const attributeIn = (src, key) => attributeAmong(attributesOf(src), key);
  const httpAttributeIn = (src, key) => attributeAmong(httpAttributesOf(src), key);

  function keysOf(src) {
    // The Solution schema keeps a table's keys keyed by name (solution-schema.mjs); mapping alternateKeys are an array.
    // Schema definitions supply exported labels. Index activation and job IDs belong to the live mapping.
    const mapped = src.m?.alternateKeys ?? [];
    const list = src.s ? Object.values(src.s.keys ?? {}) : mapped;
    return list.map((k) => {
      const current = src.s ? mapped.find((entry) => entry.name === k.name) : k;
      return {
        '@odata.type': '#Microsoft.Dynamics.CRM.EntityKeyMetadata',
        MetadataId: metadataIdOf('key', src.logical, k.name),
        LogicalName: k.name,
        SchemaName: k.schemaName ?? k.name,
        EntityLogicalName: src.logical,
        KeyAttributes: [...k.attributes],
        // indexStatus and asyncJob are written by DeactivateEntityKey and ReactivateEntityKey (dataverse-metadata-messages.mjs).
        EntityKeyIndexStatus: current?.indexStatus ?? k.indexStatus ?? 'Active',
        AsyncJob: current?.asyncJob ?? k.asyncJob ?? '00000000-0000-0000-0000-000000000000',
        IsCustomizable: { Value: true, CanBeChanged: true, ManagedPropertyLogicalName: 'iscustomizable' },
        IsManaged: k.managedLayer === true,
        DisplayName: labelBlock(k.labels, k.name, lcid),
        HasChanged: null,
      };
    });
  }

  // Relationship records are normalized once: 1:N (referenced side owns the collection nav) and N:N.
  // Schema relationships come first; mapping relationships fill the same SchemaName.
  function relationshipRecords() {
    const records = new Map();
    const add = (rel) => {
      const key = rel.schemaName.toLowerCase();
      const prev = records.get(key);
      if (!prev) records.set(key, rel);
      else for (const [k, v] of Object.entries(rel)) prev[k] ??= v;
    };
    for (const rel of Object.values(schemaRoot()?.relationships ?? {})) {
      if (rel.type === 'one-to-many') {
        add({
          ...rel,
          type: '1:N',
          schemaName: rel.schemaName,
          referencedEntity: rel.referencedEntity,
          referencedAttribute: rel.referencedAttribute,
          referencingEntity: rel.referencingEntity,
          referencingAttribute: rel.referencingAttribute,
          referencedNav: rel.referencedNavigation,
          referencingNav: rel.referencingNavigation,
          relationshipBehavior: rel.relationshipBehavior,
          ...(rel.isHierarchical ? { hierarchical: true } : {}),
        });
      } else if (rel.type === 'many-to-many') {
        add({
          ...rel,
          type: 'N:N',
          schemaName: rel.schemaName,
          intersectEntity: rel.intersectEntity,
          entity1: rel.entity1,
          attribute1: rel.attribute1,
          nav1: rel.navigation1,
          entity2: rel.entity2,
          attribute2: rel.attribute2,
          nav2: rel.navigation2,
        });
      }
    }
    const mappingStore = storeOf();
    const names = logicalNames();
    const site = virtualRoot().relationships;
    const declared = (logical) => ({ ...own(site, logical), ...source(logical).m?.relationships });
    for (const logical of names)
      for (const [nav, rel] of Object.entries(relationshipsOf(mappingStore, logical, declared(logical))))
        mappedRecords(logical, nav, rel).forEach(add);
    for (const logical of names) addImplicitRelationships(records, source(logical));
    return [...records.values()];
  }

  // HTTP relationship collections put platform reference templates before source relationships and the file/duplicate
  // templates after them (live open27 table.115, open28 *.045). SDK registration order remains unchanged; every rank
  // comes from the source-derived catalogue.
  function httpRelationshipRank(records) {
    const generated = logicalNames().flatMap((logical) => implicitRelationships(source(logical)));
    const generatedNames = new Set(generated.map((rel) => rel.schemaName.toLowerCase()));
    const terminal = (rel) => ['fileattachment', 'duplicaterecord'].includes(rel.referencingEntity);
    const order = [
      ...generated.filter((rel) => !terminal(rel)),
      ...records.filter((rel) => rel.relatedNotes === true),
      ...records.filter((rel) => rel.relatedNotes !== true && !generatedNames.has(rel.schemaName.toLowerCase())),
      ...generated.filter(terminal),
    ];
    const rank = new Map(order.map((rel, index) => [rel.schemaName.toLowerCase(), index]));
    return (schema) => rank.get(String(schema).toLowerCase()) ?? Infinity;
  }

  function relationshipsByTable(records) {
    const tables = new Map();
    const add = (name, record) => {
      if (!tables.has(name)) tables.set(name, []);
      tables.get(name).push(record);
    };
    for (const record of records) {
      const left = record.type === '1:N' ? record.referencedEntity : record.entity1;
      const right = record.type === '1:N' ? record.referencingEntity : record.entity2;
      add(left, record);
      if (left !== right) add(right, record);
    }
    return tables;
  }

  // Keep a single-table read cheap. Once a second table needs relationships, group both ends in registration order.
  function relationshipReader() {
    let records, first, tables, rank;
    const all = () => (records ??= relationshipRecords());
    return {
      getRelationships(logical) {
        first ??= logical;
        if (logical === first) return all();
        tables ??= relationshipsByTable(all());
        return tables.get(logical) ?? [];
      },
      rank(schema) {
        rank ??= httpRelationshipRank(all());
        return rank(schema);
      },
    };
  }

  // The platform lookups of every custom table (lk_<table>_createdby and the others), which only its many-to-one list
  // writes: RelationshipDefinitions names them too, by SchemaName and by id (live cov11b-operations 1797708784469
  // r11-key-value-case-global-choice-and-relationship.probe-owner.definitions.native and
  // r11-key-name-case-and-foreign-key-names.probe-owner.definitions.id: 200).
  function platformLookupRelationships(all, { byId, wanted }) {
    const known = new Set(all.map((r) => r.schemaName));
    const tables = relationshipsByTable(all);
    return (
      logicalNames()
        // Every implicitLookupRelationships template includes the table's logical name. IDs give no such hint.
        .filter((logical) => (byId || wanted.includes(logical)) && customTable(source(logical)))
        .flatMap((logical) => httpManyToOneRecords(logical, tables.get(logical) ?? []))
        .filter((r) => !known.has(r.schemaName))
    );
  }

  // A table's many-to-one relationships over HTTP: the platform lookups of a custom table first, then the others by the

  // column number of their lookup column (unknown numbers last, in registration order).
  // all: the relationship records of the request, when it has read them already.
  function httpManyToOneRecords(logical, all = relationshipRecords(), columns) {
    const src = source(logical);
    const records = all.filter((r) => r.type === '1:N' && r.referencingEntity === logical);
    if (!src || !customTable(src)) return records;
    const attributes = columns ?? httpAttributesOf(src);
    const typed = (stem) =>
      attributes
        .filter((a) => a['@odata.type'] === `#Microsoft.Dynamics.CRM.${stem}AttributeMetadata`)
        .map((a) => a.LogicalName);
    const platform = implicitLookupRelationships(src, {
      columns: attributes.map((a) => a.LogicalName),
      files: typed('File'),
      images: typed('Image'),
      existing: records.map((r) => r.schemaName),
    });
    const fixed = platform.filter(
      (r) => !/^(?:FileAttachment|ImageDescriptor|TransactionCurrency)_/.test(r.schemaName),
    );
    const number = new Map(attributes.map((a) => [a.LogicalName, a.ColumnNumber ?? Infinity]));
    const rest = [...records, ...platform.filter((r) => !fixed.includes(r))];
    const ranked = rest.map((r, index) => ({ r, index, column: number.get(r.referencingAttribute) ?? Infinity }));
    ranked.sort((a, b) => a.column - b.column || a.index - b.index);
    return [...fixed, ...ranked.map(({ r }) => r)];
  }

  // Relationship labels are not documented RelationshipMetadataBase properties; they are carried as DisplayName/Description
  // when the relationship writer stored them, and the uncast base projection leaves them out.
  const relationshipLabels = (r) =>
    r.displayLabels || r.descriptionLabels
      ? {
          DisplayName: labelBlock(r.displayLabels, null, lcid),
          Description: labelBlock(r.descriptionLabels, null, lcid),
        }
      : {};

  // RelationshipMetadataBase members, as native returns them. Native IsCustomizable is { Value: true, CanBeChanged: true }
  // on system and custom relationships alike.
  function relationshipBaseOf(r, { custom, type, security }) {
    return {
      MetadataId: metadataIdOf('relationship', r.schemaName),
      HasChanged: null,
      IntroducedVersion: r.introducedVersion ?? '1.0.0.0', // NOSONAR: version string, not a network target; guessed fallback for definitions without an exported version
      IsCustomizable: {
        Value: r.isCustomizable ?? true,
        CanBeChanged: true,
        ManagedPropertyLogicalName: 'iscustomizable',
      },
      IsCustomRelationship: r.isCustomRelationship ?? custom,
      IsManaged: r.managedLayer === true || (r.isManaged ?? false),
      IsValidForAdvancedFind: r.isValidForAdvancedFind ?? true,
      RelationshipType: type,
      SchemaName: r.schemaName,
      SecurityTypes:
        r.securityTypes == null
          ? security
          : ({ 0: 'None', 1: 'Append', 2: 'ParentChild', 4: 'Pointer', 8: 'Inheritance' }[r.securityTypes] ??
            r.securityTypes),
    };
  }

  function menuShape(menu, metadataLabel) {
    const shape = associatedMenu();
    if (!menu) return shape;
    for (const [source, property] of Object.entries({
      behavior: 'Behavior',
      group: 'Group',
      order: 'Order',
      isCustomizable: 'IsCustomizable',
      availableOffline: 'AvailableOffline',
      icon: 'Icon',
      menuId: 'MenuId',
      queryApi: 'QueryApi',
      viewId: 'ViewId',
    }))
      if (menu[source] !== undefined) shape[property] = menu[source];
    if (menu.labels !== undefined) shape.Label = labelBlock(menu.labels, null, lcid);
    if (metadataLabel) {
      const localized = Array.isArray(metadataLabel.LocalizedLabels) ? metadataLabel.LocalizedLabels : [];
      const identities = new Map(
        localized
          .filter(
            (label) =>
              label &&
              Number.isInteger(label.LanguageCode) &&
              typeof label.MetadataId === 'string' &&
              GUID.test(label.MetadataId),
          )
          .map((label) => [label.LanguageCode, label.MetadataId]),
      );
      for (const label of [...shape.Label.LocalizedLabels, shape.Label.UserLocalizedLabel].filter(Boolean))
        if (identities.has(label.LanguageCode)) label.MetadataId = identities.get(label.LanguageCode);
    }
    return shape;
  }

  function oneToManyShape(r) {
    const cascade = r.cascade;
    const behavior = Number.isInteger(r.relationshipBehavior) ? r.relationshipBehavior : 0;
    const shape = {
      '@odata.type': '#Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
      ...relationshipBaseOf(r, {
        custom: PREFIX.test(r.referencingAttribute ?? ''),
        type: 'OneToManyRelationship',
        security: RELATIONSHIP_SECURITY[behavior] ?? 'None',
      }),
      ReferencedEntity: r.referencedEntity,
      ReferencedAttribute: r.referencedAttribute,
      ReferencingEntity: r.referencingEntity,
      ReferencingAttribute: r.referencingAttribute,
      ReferencedEntityNavigationPropertyName: r.referencedNav ?? null,
      ReferencingEntityNavigationPropertyName: r.referencingNav ?? null,
      IsHierarchical: r.hierarchical === true,
      AssociatedMenuConfiguration: menuShape(r.associatedMenu, r.dataverseMetadata?.AssociatedMenuConfiguration?.Label),
      CascadeConfiguration: {
        Assign: cascadeAction(cascade, 'assign') ?? 'NoCascade',
        Delete: cascadeAction(cascade, 'delete') ?? 'RemoveLink',
        Archive: cascadeAction(cascade, 'archive') ?? 'NoCascade',
        Merge: cascadeAction(cascade, 'merge') ?? 'NoCascade',
        Reparent: cascadeAction(cascade, 'reparent') ?? 'NoCascade',
        Share: cascadeAction(cascade, 'share') ?? 'NoCascade',
        Unshare: cascadeAction(cascade, 'unshare') ?? 'NoCascade',
        RollupView: cascadeAction(cascade, 'rollupView') ?? 'NoCascade',
      },
      DenormalizedAttributeName: null, // assumed always null natively
      EntityKey: null,
      IsDenormalizedLookup: null,
      IsRelationshipAttributeDenormalized: false,
      RelationshipAttributes: [],
      RelationshipBehavior: behavior,
      ...relationshipLabels(r),
    };
    // The menu labels of a custom one-to-many relationship have their own ids too (live cov9-operations 1797672111399
    // r9-relationship-create-learn-menu-and-navigation-names.read).
    return shape.IsCustomRelationship ? withLabelIds(shape, '') : shape;
  }

  function manyToManyShape(r) {
    const shape = {
      '@odata.type': '#Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
      ...relationshipBaseOf(r, {
        custom: PREFIX.test(r.intersectEntity ?? ''),
        type: 'ManyToManyRelationship',
        security: 'None',
      }),
      IntersectEntityName: r.intersectEntity,
      Entity1LogicalName: r.entity1,
      Entity1IntersectAttribute: r.attribute1,
      Entity1NavigationPropertyName: r.nav1 ?? null,
      Entity1AssociatedMenuConfiguration: menuShape(r.menu1),
      Entity2LogicalName: r.entity2,
      Entity2IntersectAttribute: r.attribute2,
      Entity2NavigationPropertyName: r.nav2 ?? null,
      Entity2AssociatedMenuConfiguration: menuShape(r.menu2),
      ...relationshipLabels(r),
    };
    // The menu labels of a custom many-to-many relationship have their own ids.
    return shape.IsCustomRelationship ? withLabelIds(shape, '') : shape;
  }

  const relationshipShape = (r) => (r.type === 'N:N' ? manyToManyShape(r) : oneToManyShape(r));
  const oneToManyOf = (logical, records = relationshipRecords(), rank) => {
    const rows = records.filter((r) => r.type === '1:N' && r.referencedEntity === logical).map(oneToManyShape);
    return rank ? rows.sort((a, b) => rank(a.SchemaName) - rank(b.SchemaName)) : rows;
  };
  const manyToOneOf = (logical, records = relationshipRecords()) =>
    records.filter((r) => r.type === '1:N' && r.referencingEntity === logical).map(oneToManyShape);
  const manyToManyOf = (logical, records = relationshipRecords()) =>
    records.filter((r) => r.type === 'N:N' && (r.entity1 === logical || r.entity2 === logical)).map(manyToManyShape);

  // Share one catalogue across a request's tables and expansions. Only the HTTP one-to-many list uses HTTP order.
  function entityReader(http, expand, { optionSets = false, privileges = true } = {}) {
    const { getRelationships, rank } = relationshipReader();
    const expansions = {
      Attributes: http ? (src, columns) => expandedHttpAttributes(src, columns, optionSets) : attributesOf,
      Keys: http ? httpKeysOf : keysOf,
      OneToManyRelationships: ({ logical }) => oneToManyOf(logical, getRelationships(logical), http ? rank : undefined),
      ManyToOneRelationships: ({ logical }, columns) => {
        const records = getRelationships(logical);
        return manyToOneOf(logical, http ? httpManyToOneRecords(logical, records, columns) : records);
      },
      ManyToManyRelationships: ({ logical }) => manyToManyOf(logical, getRelationships(logical)),
    };
    const navs = listOf(expand).filter((nav) => Object.hasOwn(expansions, nav));
    const needsColumns = http && navs.includes('Attributes');
    return (src) => {
      const out = http ? httpEntity(src, entityOf(src)) : entityOf(src);
      if (http) out.Privileges = privileges ? httpPrivilegesOf(src) : [];
      const columns = needsColumns ? httpAttributesOf(src) : undefined;
      for (const nav of navs) {
        const values = expansions[nav](src, columns);
        // The relationship collections declare their exact metadata type, so omit the redundant discriminator.
        out[nav] = nav.endsWith('Relationships') ? values.map(({ '@odata.type': _type, ...value }) => value) : values;
      }
      return out;
    };
  }

  // RetrieveEntity and RetrieveAllEntities use the same filters, but their HTTP and SDK shapes differ.
  function httpMessageReader(bits) {
    const expand = [
      ...(bits & 2 ? ['Attributes', 'Keys'] : []),
      ...(bits & 8 ? ['OneToManyRelationships', 'ManyToOneRelationships', 'ManyToManyRelationships'] : []),
    ];
    const readEntity = entityReader(true, expand, { optionSets: true, privileges: Boolean(bits & 4) });
    return (src) => completeEntityAnswer(readEntity(src));
  }

  function sdkMessageReader(bits) {
    const { getRelationships } = relationshipReader();
    return (src) => {
      const out = { '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata', ...entityOf(src) };
      if (bits & 2) Object.assign(out, { Attributes: sdkAttributesOf(src), Keys: keysOf(src) });
      if (bits & 4) out.Privileges = privilegesOf(src);
      if (bits & 8) {
        const records = getRelationships(src.logical);
        out.OneToManyRelationships = oneToManyOf(src.logical, records);
        out.ManyToOneRelationships = manyToOneOf(src.logical, records);
        out.ManyToManyRelationships = manyToManyOf(src.logical, records);
      }
      return out;
    };
  }

  const globalOptionSetOf = (set) => ({
    '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
    MetadataId: metadataIdOf('optionset', set.name),
    Name: set.name,
    DisplayName: labelBlock(set.displayLabels, set.name, lcid),
    Description: labelBlock(set.descriptionLabels, null, lcid),
    OptionSetType:
      { picklist: 'Picklist', boolean: 'Boolean', state: 'State', status: 'Status' }[set.type] ?? 'Picklist',
    IsGlobal: true,
    IsCustomOptionSet: true,
    IsManaged: set.managed === true,
    IntroducedVersion: set.introducedVersion ?? null,
    IsCustomizable: {
      Value: set.isCustomizable ?? true,
      CanBeChanged: true,
      ManagedPropertyLogicalName: 'iscustomizable',
    },
    ExternalTypeName: set.externalTypeName ?? null,
    ParentOptionSetName: set.parentOptionSetName ?? null,
    Options: (set.options ?? set.statuses ?? set.states ?? []).map((o) => optionOf(o, lcid)),
    HasChanged: null,
  });

  // Solution global sets first, then the sets created through the Web API (state.dataverse.globalOptionSets) that the schema does not name.
  // A Solution's set the option actions changed is served as they left it.
  // Two stored shapes are read: the Web API one (Name, DisplayName, OptionSetType, Options [{ Value, Label }]) and the relationship/option-set
  // writer's (name, displayLabels, descriptionLabels, type 'picklist', options [{ value, label, labels }]).
  // A platform set supplied with its definition answers it as it stands, with its own ids, labels and versions.
  const storedSetOf = (set) => {
    if (set.definition) return set.definition;
    const name = set.Name ?? set.name;
    const block = (value, fallback) =>
      value && typeof value === 'object' ? value : labelBlock(null, value ?? fallback, lcid);
    const option = (o) =>
      o.Label && typeof o.Label === 'object'
        ? o
        : optionOf(
            {
              ...o,
              value: o.Value ?? o.value,
              label: o.Label ?? o.label ?? String(o.Value ?? o.value),
              labels: o.labels,
            },
            lcid,
          );
    return {
      '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
      MetadataId: metadataIdOf('optionset', name),
      Name: name,
      DisplayName:
        set.DisplayName !== undefined ? block(set.DisplayName, name) : labelBlock(set.displayLabels, name, lcid),
      Description:
        set.Description !== undefined ? block(set.Description, null) : labelBlock(set.descriptionLabels, null, lcid),
      OptionSetType:
        set.OptionSetType ??
        { picklist: 'Picklist', boolean: 'Boolean', state: 'State', status: 'Status' }[set.type] ??
        'Picklist',
      IsGlobal: true,
      // The standard file's sets (standardGlobalOptionSets) are platform sets, not created ones.
      IsCustomOptionSet: !standardGlobalOptionSets()[name],
      // true while a managed layer holds the set (dataverse-metadata-relationships.mjs projectManagedFlags), or a managed source.
      IsManaged: set.managedLayer === true || set.managed === true,
      IntroducedVersion: set.IntroducedVersion ?? set.introducedVersion ?? null,
      IsCustomizable: set.IsCustomizable ?? {
        Value: set.isCustomizable ?? true,
        CanBeChanged: true,
        ManagedPropertyLogicalName: 'iscustomizable',
      },
      ExternalTypeName: set.ExternalTypeName ?? set.externalTypeName ?? null,
      ParentOptionSetName: set.ParentOptionSetName ?? set.parentOptionSetName ?? null,
      Options: (set.Options ?? set.options ?? []).map(option),
      HasChanged: null,
    };
  };
  // A Yes/No set is a BooleanOptionSetMetadata: two options and no list, as GlobalOptionSetDefinitions returns it (live read, 2026-12-04).
  const typedSet = (set) => {
    if (set.OptionSetType !== 'Boolean') return set;
    const { Options, ...base } = set;
    delete base.ParentOptionSetName;
    if (!Options) return set;
    const of = (value) => Options.find((item) => item.Value === value) ?? null;
    return {
      ...base,
      '@odata.type': '#Microsoft.Dynamics.CRM.BooleanOptionSetMetadata',
      TrueOption: of(1),
      FalseOption: of(0),
    };
  };
  const globalSets = () => {
    const written = Object.values(read(globalOptionSets) ?? {});
    const changed = new Set(written.filter((set) => set?.edited).map((set) => set.name.toLowerCase()));
    for (const name of read(deletedChoices) ?? []) changed.add(name);
    const schemaSets = Object.values(schemaRoot()?.optionSets ?? {})
      .filter((set) => !changed.has(set.name.toLowerCase()))
      .map(globalOptionSetOf);
    const names = new Set(schemaSets.map((set) => set.Name.toLowerCase()));
    const stored = written
      .filter((set) => (set?.Name ?? set?.name) && !names.has(String(set.Name ?? set.name).toLowerCase()))
      .map(storedSetOf);
    // A Solution's set that the supplied list names too keeps its place in it.
    const places = new Map(written.map((set, index) => [String(set?.Name ?? set?.name).toLowerCase(), index]));
    const place = (set) => places.get(set.Name.toLowerCase()) ?? -1;
    // A created set's labels have their own ids, as every label of custom metadata does.
    return [...schemaSets, ...stored]
      .sort((a, b) => place(a) - place(b))
      .map(typedSet)
      .map((set) => (set.IsCustomOptionSet ? withLabelIds(set, '', { global: true }) : set));
  };
  const globalNamed = (name) =>
    globalSets().find((set) => set.Name.toLowerCase() === String(name).toLowerCase()) ?? null;
  function buildCsdlNavigationMap({ names, known, tables, oneToMany, manyToMany, lookupOf, singleNav }) {
    const navs = new Map(names.map((logical) => [logical, []]));
    addCsdlLookupNavigations(navs, tables, known, oneToMany, singleNav);
    addCsdlRelationshipNavigations(navs, oneToMany, manyToMany, lookupOf, singleNav, tables);
    deduplicateCsdlNavigations(navs);
    return navs;
  }
  /* NOSONAR */ function addCsdlLookupNavigations(navs, tables, known, oneToMany, singleNav) {
    for (const [logical, { lookups }] of tables)
      for (const lookup of lookups) {
        if (lookup.AttributeType === 'Owner') {
          addOwnerNavigation(navs, logical, lookup);
          continue;
        }
        addLookupTargetNavigations(navs, logical, lookup, known, oneToMany, singleNav);
      }
  }
  function buildCsdlTypeLine(
    logical,
    { tables, activityColumns, navs, edm, byName, annotations, partnerOf, alternateKeys, webApi },
  ) {
    const { src, attributes: all } = tables.get(logical);
    const entity = entityOf(src);
    const derived = Boolean(activityColumns) && entity.IsActivity && logical !== 'activitypointer';
    const attributes = derived ? all.filter((attribute) => !activityColumns.has(attribute.LogicalName)) : all;
    const properties = buildCsdlProperties(attributes, src, edm, annotations, webApi);
    const navigation = buildCsdlNavigation(logical, derived, navs, byName, partnerOf, tables, { webApi, attributes });
    const label = labelText(entity.DisplayName);
    // Native $metadata: a principal (systemuser, team) derives from the abstract mscrm.principal and declares the ownerid key
    // again, as activity tables declare their activityid key; its own id column stays an ordinary property.
    const principal = PRINCIPAL_TABLES.has(logical);
    const base = derived ? 'mscrm.activitypointer' : 'mscrm.crmbaseentity';
    return xmlElement(
      'EntityType',
      {
        Name: logical,
        BaseType: principal ? 'mscrm.principal' : base,
        Abstract: logical === 'activitypointer' ? 'true' : null,
      },
      xmlElement('Key', {}, xmlElement('PropertyRef', { Name: principal ? 'ownerid' : src.idColumn })),
      annotations && label ? xmlElement('Annotation', { Term: DESCRIPTION, String: label }) : [],
      alternateKeys(src),
      properties,
      navigation,
    );
  }

  const matchKey = (item, key) => {
    const named = keyName(key);
    if (named) return item.LogicalName === named;
    return GUID.test(String(key)) && String(item.MetadataId).toLowerCase() === String(key).toLowerCase();
  };

  let csdlCache = null;

  // HTTP metadata includes alternate keys even when descriptive annotations are off.
  function csdlDocument(annotations, webApi) {
    const names = logicalNames();
    const known = new Set(names);
    const tables = new Map(
      names.map((logical) => {
        const src = source(logical);
        const attributes = attributesOf(src);
        return [logical, { src, attributes, lookups: attributes.filter((a) => stemOf(a) === 'Lookup') }];
      }),
    );
    const lookupOf = (logical, name) => tables.get(logical)?.lookups.find((a) => a.LogicalName === name);
    // Single-valued navigation is named after its lookup; a polymorphic lookup adds the target table.
    const singleNav = (lookup, target) =>
      (lookup.Targets ?? []).length > 1 ? `${lookup.LogicalName}_${target}` : lookup.LogicalName;
    const relationships = relationshipRecords();
    const oneToMany = relationships.filter(
      (r) => r.type === '1:N' && known.has(r.referencingEntity) && known.has(r.referencedEntity),
    );
    const manyToMany = relationships.filter((r) => r.type === 'N:N' && known.has(r.entity1) && known.has(r.entity2));
    addOrganizationPartners(tables, oneToMany);
    const navs = buildCsdlNavigationMap({ names, known, tables, oneToMany, manyToMany, lookupOf, singleNav });
    const edm = (attribute, field) => {
      const stem = stemOf(attribute);
      if (stem === 'DateTime') {
        // Synthesized metadata defaults to UserLocal even for legacy format-only mappings.
        const dateTimeBehavior =
          field?.dataverseMetadata?.DateTimeBehavior ?? field?.dateTimeBehavior ?? field?.behavior;
        if (isDateOnlyField({ dateTimeBehavior, format: attribute.Format })) return 'Edm.Date';
      }
      return EDM[stem] ?? 'Edm.String';
    };
    const alternateKeys = (src) =>
      annotations || webApi ? keyAnnotations(keysOf(src), tables.get(src.logical).lookups, webApi) : [];
    // Native $metadata: activitypointer is abstract, and each activity table derives from it and declares only its own columns.
    const activityColumns = known.has('activitypointer')
      ? new Set(tables.get('activitypointer').attributes.map((a) => a.LogicalName))
      : null;
    const effectiveNavs = new Map(
      names.map((logical) => {
        const inherited =
          activityColumns && entityOf(tables.get(logical).src).IsActivity && logical !== 'activitypointer'
            ? navs.get('activitypointer')
            : [];
        const entries = new Map(inherited.map((n) => [n.name, n]));
        for (const n of navs.get(logical)) {
          const base = entries.get(n.name);
          if (!base || base.type !== n.type || base.lookup !== n.lookup || base.target !== n.target)
            entries.set(n.name, n);
        }
        return [logical, entries];
      }),
    );
    const partnerOf = (logical, n) => {
      if (!n.partner || !n.target) return null;
      const reciprocal = effectiveNavs.get(n.target)?.get(n.partner);
      return reciprocal && reciprocal.partner === n.name && !(logical === n.target && n.partner === n.name)
        ? n.partner
        : null;
    };
    const typeLines = names.map((logical) =>
      buildCsdlTypeLine(logical, {
        tables,
        activityColumns,
        navs,
        edm,
        byName,
        annotations,
        partnerOf,
        alternateKeys,
        webApi,
      }),
    );
    // Polymorphic owner navigation has no entity set; only concrete targets are bound.
    // Change-tracked tables (EntityMetadata.ChangeTrackingEnabled) mark their entity set when annotations are on.
    const sets = names.map((logical) =>
      xmlElement(
        'EntitySet',
        { Name: tables.get(logical).src.entitySet, EntityType: `mscrm.${logical}` },
        annotations && entityOf(tables.get(logical).src).ChangeTrackingEnabled === true
          ? xmlElement(
              'Annotation',
              { Term: CHANGE_TRACKING },
              xmlElement('Record', {}, xmlElement('PropertyValue', { Property: 'Supported', Bool: 'true' })),
            )
          : [],
        navs
          .get(logical)
          .filter((n) => n.target)
          .map((n) =>
            xmlElement('NavigationPropertyBinding', { Path: n.name, Target: tables.get(n.target).src.entitySet }),
          ),
      ),
    );
    // Registry fragments (operation CSDL of extension and built-in operations) join the schema after the built-in operations.
    // A fragment may carry its own container imports (custom APIs do): they go to the container, not the schema.
    const fragments = String(read(extraCsdl) ?? '');
    const ownImports = [...fragments.matchAll(OWN_IMPORT)].map(([text]) => text);
    const imported = new Set(ownImports.map((text) => /\bName="([^"]+)"/.exec(text)[1]));
    const extraText = fragments.replace(OWN_IMPORT, '');
    // Each other unbound extension function or action (its declaration has no IsBound) gets an import in the container, where
    // the service lists it: FunctionImport for a Function, ActionImport for an Action.
    const extraImports = [
      ...[...extraText.matchAll(/<(Function|Action) Name="(\w+)"(?![^>]*IsBound)/g)]
        .filter(([, , name]) => !imported.has(name))
        .map(([, tag, name]) =>
          tag === 'Action'
            ? `<ActionImport Name="${name}" Action="mscrm.${name}" />`
            : `<FunctionImport Name="${name}" Function="mscrm.${name}" IncludeInServiceDocument="false" />`,
        ),
      ...ownImports,
    ];
    const platformFragments = platformCsdl(
      [
        CSDL_TYPES,
        metadataEntityTypeCsdl(webApi),
        known.has('systemuser') ? CSDL_USER_FUNCTIONS : '',
        known.has('role') ? CSDL_ROLE_ACTIONS : '',
        CSDL_OPERATIONS,
        extraText,
      ].join('\n'),
      { queryFunctions: true },
    );
    const schemaLines = xmlElement(
      'Schema',
      { Namespace: 'Microsoft.Dynamics.CRM', Alias: 'mscrm', xmlns: 'http://docs.oasis-open.org/odata/ns/edm' },
      xmlFixed(webApi ? httpPropertyFacets(platformFragments) : platformFragments),
      typeLines,
      xmlElement(
        'EntityContainer',
        { Name: 'System' },
        sets,
        xmlFixed(METADATA_ENTITY_SET_CSDL),
        xmlFixed(CSDL_IMPORTS),
        xmlFixed(extraImports.join('\n')),
      ),
    );
    return (
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        ...xmlElement(
          'edmx:Edmx',
          { Version: '4.0', 'xmlns:edmx': 'http://docs.oasis-open.org/odata/ns/edmx' },
          webApi ? [KEYS, 'OData.Community.Display.V1'].map(vocabularyReference) : [],
          xmlElement('edmx:DataServices', {}, schemaLines),
        ),
      ].join('\n') + '\n'
    );
  }

  // Use the HTTP definitions directly. A custom table also needs its lookup column numbers for relationship order.
  const changeEntity = (src, entity, { getRelationships, requested }) => {
    const attributes = requested('Attributes') ? httpAttributesOf(src) : undefined;
    return {
      ...entity,
      Attributes: attributes ?? [],
      Keys: requested('Keys') ? httpKeysOf(src) : [],
      OneToManyRelationships: requested('OneToManyRelationships')
        ? oneToManyOf(src.logical, getRelationships(src.logical))
        : [],
      ManyToOneRelationships: requested('ManyToOneRelationships')
        ? manyToOneOf(src.logical, httpManyToOneRecords(src.logical, getRelationships(src.logical), attributes))
        : [],
      ManyToManyRelationships: requested('ManyToManyRelationships')
        ? manyToManyOf(src.logical, getRelationships(src.logical))
        : [],
      Privileges: requested('Privileges') ? httpPrivilegesOf(src) : [],
    };
  };

  // Privileges (EntityFilters bit 4, or named in a RetrieveMetadataChanges query): the table's rights as dataverse-security seeds them,
  // with its ids and names. User-owned tables get all four depths; organization-owned tables get global only.
  function privilegesOf(src) {
    if (!hasTablePrivileges(src.logical, src.m)) return [];
    const user = src.ownership === 'user';
    return (user ? Object.keys(ACCESS_RIGHTS) : ORGANIZATION_RIGHTS).map((right) => {
      const name = organizationPrivilegeName(privilegeName(right, privilegeNounOf(src.logical, src.s, src.m)));
      return {
        CanBeBasic: user,
        CanBeDeep: user,
        CanBeGlobal: true,
        CanBeLocal: user,
        CanBeEntityReference: false,
        CanBeParentEntityReference: false,
        Name: name,
        PrivilegeId: privilegeId(organizationId, name),
        PrivilegeType: PRIVILEGE_TYPE[right],
      };
    });
  }

  // The Web API writes the PrivilegeType enum by member name, as it writes OwnershipType, in the enum's order; the SDK
  // shapes keep the number. Every privilege the live recordings show writes CanBeRecordFilter false (live cov-operations
  // retrieve-entity-privileges-filter, a Solution table's).
  const httpPrivilegesOf = (src) =>
    privilegesOf(src)
      .sort((a, b) => a.PrivilegeType - b.PrivilegeType)
      .map((privilege) => {
        const { Name, PrivilegeId, PrivilegeType, ...flags } = privilege;
        const out = {
          ...flags,
          CanBeRecordFilter: privilege.CanBeRecordFilter ?? false,
          Name,
          PrivilegeId,
          PrivilegeType: Object.keys(PRIVILEGE_TYPE).find((right) => PRIVILEGE_TYPE[right] === PrivilegeType),
        };
        return completeMetadata(out, 'SecurityPrivilegeMetadata', PRIVILEGE_DEFAULTS);
      });

  // Change log -> RetrieveMetadataChanges. The server stamp is the last seq with the UTC time of its entry (seq 0 = the seeded state, dated at creation).
  const logOf = () => read(changeLog) ?? [];
  const latestOf = () => logOf().reduce((top, e) => (e.seq > top.seq ? e : top), { seq: 0, at: baseAt });
  const stampTime = (at) => {
    const d = new Date(at);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  };
  // The stamp counts on from the organization's observed metadata version, so a seeded state carries the native number.
  const stampBase = () => {
    const observed = read(observedMetadataVersion);
    return /^\d+$/.test(String(observed ?? '')) ? Number(observed) : 0;
  };
  const stampOf = () => {
    const top = latestOf();
    return `${stampBase() + top.seq}!${stampTime(top.at)}`;
  };
  // ClientVersionStamp -> the sequence it names. Expired (0x80044352): before the log start, after the server's sequence, or older than EXPIRE_DAYS.
  function sinceOf(text) {
    const m = STAMP.exec(String(text ?? '').trim());
    if (!m) throw new DataError('Invalid version stamp', 400, 'InvalidRequest', { innerCode: '0x80044183' });
    const [, seqText, mo, d, y, h, mi, s] = m;
    const at = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    const seqs = logOf().map((e) => e.seq);
    const logStart = seqs.length ? Math.min(...seqs) - 1 : 0;
    const seq = Number(seqText) - stampBase();
    if (seq < logStart || seq > latestOf().seq || clock() - at > EXPIRE_DAYS * DAY_MS) throw expiredVersionStamp();
    return seq;
  }
  // The entries after `since` (null: a full read), indexed for the item builder. Deletes are kept apart: they are reported only with a stamp.
  function changeIndex(since) {
    const index = {
      full: since === null,
      entities: new Set(),
      attributes: new Set(),
      relationships: new Set(),
      optionSets: new Set(),
      deleted: [],
    };
    for (const e of logOf()) {
      if (since !== null && e.seq <= since) continue;
      if (e.op === 'delete') index.deleted.push(e);
      else if (e.kind === 'entity') index.entities.add(e.logical);
      else if (e.kind === 'attribute') index.attributes.add(`${e.logical}.${String(e.name).toLowerCase()}`);
      else if (e.kind === 'relationship') index.relationships.add(String(e.name).toLowerCase());
      else if (e.kind === 'optionset') index.optionSets.add(String(e.name).toLowerCase());
    }
    return index;
  }
  // One table's item. A changed table returns its own properties with HasChanged true, and all children with their own flag.
  // An unchanged table whose children changed returns those children with HasChanged true and HasChanged false on itself.
  // Null when nothing changed, unless its Privileges were named in the query (they are returned regardless of the stamp).
  function changeOf(logical, query, index, wantsPrivileges, projection) {
    const full = index.full;
    const own = full || index.entities.has(logical);
    const src = source(logical);
    // The item is the Web API's definition of the table (live cov2-operations metadata-changes-all-properties): its facts,
    // the platform's relationships and the named privileges.
    const entity = {
      '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
      ...httpEntity(src, entityOf(src)),
      HasChanged: own,
    };
    if (!projection.needsChildren && !matchesAll(entity, query?.Criteria)) return null;
    // Columns are the Web API's definitions of them (live cov2-operations metadata-changes-not-equals-and-greater-than:
    // a custom table's column numbers are tested and written as the definitions read them).
    const item = changeEntity(src, entity, projection);
    const attrChanged = (a) =>
      full ||
      index.attributes.has(`${logical}.${a.LogicalName}`) ||
      (a.GlobalOptionSet != null && index.optionSets.has(String(a.GlobalOptionSet.Name).toLowerCase()));
    const relChanged = (r) => full || index.relationships.has(String(r.SchemaName).toLowerCase());
    const out = {
      ...item,
      HasChanged: own,
      Attributes: item.Attributes.filter((a) => own || attrChanged(a)).map((a) => ({
        ...a,
        HasChanged: attrChanged(a),
      })),
      Keys: own ? item.Keys.map((k) => ({ ...k, HasChanged: full })) : [],
    };
    for (const key of ['OneToManyRelationships', 'ManyToOneRelationships', 'ManyToManyRelationships']) {
      out[key] = item[key].filter((r) => own || relChanged(r)).map((r) => ({ ...r, HasChanged: relChanged(r) }));
    }
    const childChanged = [
      ...out.Attributes,
      ...out.OneToManyRelationships,
      ...out.ManyToOneRelationships,
      ...out.ManyToManyRelationships,
    ].some((c) => c.HasChanged);
    if (!own && !childChanged && !wantsPrivileges) return null;
    const shaped = projectChange(out, query, projection.needsChildren);
    if (!shaped) return null;
    for (const [key, section] of Object.entries(NESTED)) {
      if (Array.isArray(shaped[key]))
        shaped[key] = shaped[key].map((child) => projectChange(child, query?.[section])).filter(Boolean);
    }
    if (query?.Properties == null) return shaped;
    const complete = completeChange(shaped, query, full, out, projection.rank);
    // A custom table's labels carry their ids, as the Web API writes them (live cov-operations
    // metadata-changes-attribute-and-label-query).
    return customTable(src) ? withLabelIds(complete, metadataIdOf('entity', logical)) : complete;
  }
  // The stored entries of the requested kinds as GUIDs, keyed like DeletedMetadataCollection (the docs give Guid values per filter key).
  const idOfChange = (e) => {
    if (e.kind === 'entity') return importedIdOf(mappingOf(e.logical), 'entity') ?? metadataIdOf('entity', e.logical);
    if (e.kind === 'attribute')
      return importedIdOf(mappingOf(e.logical), 'attribute', e.name) ?? metadataIdOf('attribute', e.logical, e.name);
    if (e.kind === 'relationship') return metadataIdOf('relationship', e.name);
    return metadataIdOf('optionset', e.name);
  };
  function deletedOf(index, bits) {
    const keys = [];
    const values = [];
    for (const [name, bit, kind] of DELETED_KINDS) {
      if (!(bits & bit)) continue;
      const ids = [...new Set(index.deleted.filter((e) => e.kind === kind).map(idOfChange))];
      if (ids.length) {
        keys.push(name);
        values.push(ids);
      }
    }
    return { Count: keys.length, IsReadOnly: false, Keys: keys, Values: values };
  }

  function metadataDigest() {
    const root = schemaRoot();
    return createHash('sha256')
      .update(
        JSON.stringify({
          organizationId,
          tables: root?.tables,
          relationships: root?.relationships,
          optionSets: root?.optionSets,
          mappings: mappingRoot(),
          virtual: Object.fromEntries(
            Object.entries(virtualRoot().tables ?? {}).map(([name, table]) => [name, table.mapping]),
          ),
          globalOptionSets: read(globalOptionSets),
          extraCsdl: read(extraCsdl),
          seq: latestOf().seq,
        }),
      )
      .digest('hex');
  }
  let witnessedVersion,
    witnessedDigest,
    witnessArmed = false;
  function captureObservedVersion() {
    witnessArmed = true;
    witnessedVersion = read(observedMetadataVersion);
    witnessedDigest =
      typeof witnessedVersion === 'string' && /^\d+$/.test(witnessedVersion) ? metadataDigest() : undefined;
  }

  function selfLookupAttribute(src, column, many) {
    const field = own(src.fields, column);
    if (!field || field.validForRead === false || (field.target != null && field.target !== src.logical)) return null;
    const attribute = attributeOf(src, column, field);
    if (
      attribute.AttributeType !== 'Lookup' ||
      attribute.IsValidODataAttribute === false ||
      attribute.IsValidForRead === false
    )
      return null;
    const targets = attribute.Targets ?? [];
    if (targets.length === 1 && targets[0] === src.logical) return attribute;
    // Only the mapped role supplies an inverse for the legacy singular target.
    return many && !targets.length && !field.targets && !field.lookupTargets && field.target === src.logical
      ? attribute
      : null;
  }

  const organizationOwned = (src) => ownershipOf(src.logical, src.s, src.m) === 'org';
  // The navigations only the platform declares, read by a direct request alone.
  function httpPlatformNavigations(logical) {
    const src = source(logical);
    if (!src?.s && !(src && createdThroughWebApi(src))) return {};
    const images = Object.entries(src.fields).filter(
      ([, field]) => String(field?.columnMetadata?.type ?? field?.dataverseType ?? '').toLowerCase() === 'image',
    );
    return platformNavigations(
      src,
      images.map(([name]) => name),
    );
  }
  /** Every navigation a direct read can expand, with those the platform alone declares. */
  function httpNavigationNames(logical) {
    const src = source(logical);
    if (!src) return [];
    const lookups = PLATFORM_LOOKUPS.filter((name) => httpSelfLookup(logical, name));
    return [...lookups, ...Object.keys(httpPlatformNavigations(logical))];
  }

  // Only partial, mapping-only self lookups need this read fallback. Declared relationships
  // and source-backed tables have their own routing.
  function httpSelfLookup(logical, name) {
    if (!/^[A-Za-z_]\w*$/.test(name) || Object.hasOwn(Object.prototype, name) || name === 'prototype') return null;
    const src = source(logical);
    const platform = src?.m && !src.m.intersect && !own(src.m.relationships ?? {}, name) ? platformLookup(name) : null;
    if (platform && attributesOf(src).some((attribute) => attribute.LogicalName === name)) return platform;
    if (platform && name === 'organizationid' && organizationOwned(src)) return { ...platform, organization: true };
    const generated = own(httpPlatformNavigations(logical), name);
    if (generated) return generated;
    if (!src?.m || src.def || src.s || src.isVirtual || src.m.intersect) return null;
    if ((src.m.tableType ?? src.m.dataverseMetadata?.TableType) === 'Elastic') return null;
    const roles = Object.entries(src.m.relationships ?? {});
    const role = missingSelfRole(src, roles, name);
    if (!role) return null;
    const { column, many, inverse } = role;
    const attribute = selfLookupAttribute(src, column, many);
    if (!attribute) return null;
    const secured = attribute.IsSecured === true;
    if (many) return { entity: logical, from: src.idColumn, to: column, many: true, secured };
    if (
      roles.some(([, rel]) => rel !== inverse && (rel.from === column || (rel.entity === logical && rel.to === column)))
    )
      return null;
    return { entity: logical, from: column, to: src.idColumn, many: false, secured };
  }

  return {
    metadataId: metadataIdOf,
    /** The SchemaName stated for a table, or undefined when no source, catalogue entry or create body states one. */
    schemaName(logical) {
      const src = source(logical);
      return src ? statedSchemaName(src) : undefined;
    },
    captureObservedVersion,
    httpSelfLookup,
    httpNavigationNames,
    httpPropertyOrder(logical) {
      return derived(`order|${logical}`, () => {
        const src = source(logical);
        if (!src) return undefined;
        const properties = attributesOf(src)
          .filter((attribute) => attribute.IsValidODataAttribute !== false)
          .map((attribute) => ({
            name: stemOf(attribute) === 'Lookup' ? `_${attribute.LogicalName}_value` : attribute.LogicalName,
          }))
          .sort(sourcePropertyComparator(src))
          .map((property) => property.name);
        // A projected platform lookup can be present without an attribute declaration. Use the full
        // captured order for ranking only. Field admission still comes from recordFields.
        const declared = mappedODataPropertyOrder(src.m) ?? mappedODataPropertyOrder(src.s);
        return declared ? [...new Set([...declared, ...properties])] : properties;
      });
    },

    // Read admission and JSON projection consume the same derived definitions as $metadata. Write handlers
    // keep their source declarations; recognizing a platform read companion does not make it writable.
    recordFields(logical, { includeNonOData = false } = {}) {
      return derived(`${includeNonOData ? 'all' : 'odata'}|${logical}`, () => {
        const src = source(logical);
        if (!src) return null;
        const all = recordFieldsOf(src);
        return includeNonOData
          ? all
          : Object.fromEntries(
              Object.entries(all).filter(
                ([, field]) =>
                  (field.dataverseMetadata?.IsValidODataAttribute ?? field.columnMetadata?.isValidODataAttribute) !==
                  false,
              ),
            );
      });
    },

    objectTypeCode: (logical) => objectTypeCode(logical),
    /** By column: the number, dates, version and form and grid flags that the column's definition states. */
    columnCreationFacts(logical) {
      const src = source(logical);
      return src ? creationFactsOf(src) : {};
    },
    displayName: (logical) => {
      const src = source(logical);
      return src ? entityOf(src).DisplayName?.UserLocalizedLabel?.Label : undefined;
    },

    versionStamp: () => stampOf(),
    // Local global-metadata version: stable across row edits and restarts, and
    // shared by the service document and CSDL. No native version is invented.
    etag: () => {
      const observed = read(observedMetadataVersion);
      if (witnessArmed && observed !== witnessedVersion) captureObservedVersion();
      const digest = metadataDigest();
      if (witnessArmed && typeof observed === 'string' && /^\d+$/.test(observed) && digest === witnessedDigest)
        return `"${observed}"`;
      return `"${BigInt('0x' + digest.slice(0, 13)).toString()}"`;
    },

    // http: the Web API's EntityDefinitions shape, which carries the structural Privileges collection; the SDK shapes
    // (RetrieveEntity, RetrieveAllEntities) add Privileges only when their EntityFilters ask for it.
    entities({ http = false, expand } = {}) {
      const readEntity = entityReader(http, expand);
      return logicalNames().map((name) => readEntity(source(name)));
    },

    // The EntityDefinitions(key)/Privileges property path.
    privileges(key) {
      const src = sourceFor(key);
      return src ? httpPrivilegesOf(src) : null;
    },

    entity(key, { expand, labelLanguages, http = false } = {}) {
      const src = sourceFor(key);
      if (!src) return null;
      return limitLabels(entityReader(http, expand)(src), labelLanguages);
    },

    attributes(name, { cast, key, select, expand, labelLanguages, http = false } = {}) {
      // An unknown cast is a query syntax error (400 0x80060888), checked before the table is looked up.
      // route: native answers this with one REQ_ID header (dataverseError), not the engine's two.
      if (cast && !ATTRIBUTE_CASTS.has(castName(cast)))
        throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
          innerCode: '0x80060888',
          route: true,
        });
      const src = sourceFor(name);
      if (!src) return null;
      let list = http ? httpAttributesOf(src) : attributesOf(src);
      // HTTP writes an attribute's OptionSet and GlobalOptionSet navigations only when $expand names them.
      if (http) {
        list.sort(compareLogicalNames);
        list = list.map((attribute) => withoutNavigations(attribute, ['OptionSet', 'GlobalOptionSet'], expand));
      }
      if (cast) list = list.filter((a) => castMatches(castName(cast), a));
      if (key) list = list.filter((a) => matchKey(a, key));
      const keep = listOf(select).length ? [...listOf(select), ...listOf(expand)] : null;
      const shaped = keep ? list.map((a) => selectMetadata(a, keep)) : list;
      // Once the URL casts to the exact metadata type it supplies the expected OData type. Keep the discriminator
      // for polymorphic base casts (EnumAttributeMetadata / AttributeMetadata), where it still carries information.
      const expectedType = cast ? `#Microsoft.Dynamics.CRM.${castName(cast)}` : null;
      const baseContext = !cast || castName(cast) === 'AttributeMetadata';
      return limitLabels(
        shaped.map((attribute, index) => {
          // Keep SDK/internal types and unrelated custom GUID metadata intact.
          const generic = genericAttribute(src, list[index]);
          if (!(baseContext && generic) && (!expectedType || attribute['@odata.type'] !== expectedType))
            return attribute;
          const { '@odata.type': _type, ...rest } = attribute; // NOSONAR: binding is excluded from the rest object or is a placeholder
          return rest;
        }),
        labelLanguages,
      );
    },

    // Attributes(...)/Microsoft.Dynamics.CRM.<Type>AttributeMetadata/OptionSet (or /GlobalOptionSet) → OptionSetMetadata; null when absent.
    attributeOptionSet(entityKey, attributeKey, { global = false, select, labelLanguages, http = false } = {}) {
      const src = sourceFor(entityKey);
      const attribute = src && (http ? httpAttributeIn(src, attributeKey) : attributeIn(src, attributeKey));
      let set = null;
      if (attribute) set = global ? attribute.GlobalOptionSet : attribute.OptionSet;
      return set ? limitLabels(selectMetadata(set, select), labelLanguages) : null;
    },

    // RetrieveEntity(EntityFilters=@f,LogicalName=@n,MetadataId=@m,RetrieveAsIfPublished=@r) → { EntityMetadata }; key is a name, Name= text or MetadataId.
    // The filter bits pick the collections: Attributes (+ Keys), Relationships, Privileges (4). Keys under the Attributes bit is a guess.
    retrieveEntityResponse(key, entityFilters, { labelLanguages } = {}) {
      const src = sourceFor(key);
      if (!src) return null;
      const readEntity = sdkMessageReader(entityFilterBits(entityFilters));
      return { EntityMetadata: limitLabels(readEntity(src), labelLanguages) };
    },

    /** The same as the web API writes it. */
    httpEntityResponse(key, entityFilters) {
      const readEntity = httpMessageReader(entityFilterBits(entityFilters));
      const src = sourceFor(key);
      return src ? { EntityMetadata: readEntity(src) } : null;
    },

    retrieveAllEntities(entityFilters, { http = false, entityDefinitions } = {}) {
      const names = logicalNames();
      if (!names.length) return [];
      const bits = entityFilterBits(entityFilters);
      const readEntity = http ? httpMessageReader(bits) : sdkMessageReader(bits);
      // Registered definitions answer scalar reads in the message's member order (live operations-functions
      // RetrieveAllEntities.success). An empty collection on the first table says nothing about later tables.
      if (http && entityDefinitions && !(bits & ENTITY_COLLECTION_FILTERS)) {
        const template = Object.entries(readEntity(source(names[0])));
        if (!template.some(([, value]) => Array.isArray(value) && value.length))
          return entityDefinitions.map((definition) =>
            Object.fromEntries(
              template.map(([name, value]) => [name, Array.isArray(value) ? [] : (definition[name] ?? null)]),
            ),
          );
      }
      return names.map((name) => readEntity(source(name)));
    },

    // RetrieveAttribute(EntityLogicalName=@e,LogicalName=@n,MetadataId=@m,...) → { AttributeMetadata }; without an entity only a MetadataId can resolve.
    retrieveAttributeResponse(entityKey, attributeKey, { labelLanguages } = {}) {
      let sources = [];
      if (entityKey != null) sources = [sourceFor(entityKey)];
      else if (GUID.test(String(attributeKey ?? ''))) sources = logicalNames().map((n) => source(n));
      for (const src of sources) {
        const hit = src && attributeAmong(sdkAttributesOf(src), attributeKey);
        if (hit) return { AttributeMetadata: limitLabels(hit, labelLanguages) };
      }
      return null;
    },

    // Under $select a key carries only the selected properties and MetadataId, without @odata.type (native omits it).
    keys(name, { select, http = false } = {}) {
      const src = sourceFor(name);
      if (!src) return null;
      const list = http ? httpKeysOf(src) : keysOf(src);
      return listOf(select).length
        ? list.map((k) => {
            const { '@odata.type': _type, ...rest } = selectMetadata(k, select); // NOSONAR: binding is excluded from the rest object or is a placeholder
            return rest;
          })
        : list;
    },

    manyToOne: (name, { http = false } = {}) => {
      const logical = String(name).toLowerCase();
      return manyToOneOf(logical, http ? httpManyToOneRecords(logical) : undefined);
    },
    oneToMany(name, { http = false } = {}) {
      const logical = String(name).toLowerCase();
      const { getRelationships, rank } = relationshipReader();
      return oneToManyOf(logical, getRelationships(logical), http ? rank : undefined);
    },
    manyToMany: (name) => manyToManyOf(String(name).toLowerCase()),

    // RelationshipDefinitions(<MetadataId>) or (SchemaName=...): the derived shape with its @odata.type, as the uncast list
    // writes each item; a cast that names another type finds nothing.
    relationship(key, { cast } = {}) {
      const text = String(key ?? '').trim();
      const named = keyName(text);
      const byId = !named && GUID.test(text);
      const wanted = (named ?? text).toLowerCase();
      // A relationship is named by its SchemaName as the service spells it (live cov11-operations 1797705449828
      // r11-key-value-case-global-choice-and-relationship.contact-annotation.definitions.lower: 'contact_annotation' 404).
      const lookup = { byId, named, wanted, idOf: (schemaName) => metadataIdOf('relationship', schemaName) };
      const matches = (r) => relationshipKeyMatches(r, lookup);
      const records = relationshipRecords();
      const hit = records.find(matches) ?? platformLookupRelationships(records, lookup).find(matches);

      if (!hit) return null;
      const shape = relationshipShape(hit);
      if (cast) return shape['@odata.type'] === `#Microsoft.Dynamics.CRM.${castName(cast)}` ? shape : null;
      return shape;
    },

    relationships({ cast } = {}) {
      const all = relationshipRecords().map(relationshipShape);
      if (cast) return all.filter((r) => r['@odata.type'] === `#Microsoft.Dynamics.CRM.${castName(cast)}`);
      return all;
    },

    globalOptionSets: ({ labelLanguages } = {}) => limitLabels(globalSets(), labelLanguages),

    // ManagedPropertyDefinitions: the organization's list, else the platform's (dataverse-managed-properties.mjs).
    managedProperties: () => managedPropertyDefinitions(read(managedProperties)),

    // A global choice is named exactly, its id in any case (live cov11-operations 1797705449828
    // r11-key-value-case-global-choice-and-relationship.componentstate .upper/.mixed/.pascal: 404 0x80040217).
    globalOptionSet(nameOrId, { labelLanguages } = {}) {
      const text = String(nameOrId);
      const hit =
        globalSets().find((set) => set.Name === text || set.MetadataId.toLowerCase() === text.toLowerCase()) ?? null;

      return limitLabels(hit, labelLanguages);
    },

    serviceDocument(origin, version) {
      // Keep the EntityContainer declaration order used by csdlDocument: source
      // entity sets first, then the platform metadata collections.
      const value = [
        ...new Set([...logicalNames().map((name) => source(name).entitySet), ...METADATA_ENTITY_SETS]),
      ].map((name) => ({ name, kind: 'EntitySet', url: name }));
      return { '@odata.context': `${origin}/api/data/${version}/$metadata`, value };
    },

    filterMetadata(items, filterText) {
      const text = String(filterText ?? '');
      if (!/[^\s+]/.test(text)) return items;
      // Functions (startswith, contains, ...) are not simulated over metadata; Dataverse answers 501 0x8006088a.
      const call = /(?<![\w/.])(?!(?:and|or|not)\b)([a-z_]\w*)\s*\(/i.exec(text.replace(/'(?:[^']|'')*'/g, "''"));
      if (call)
        throw new DataError(
          `The "${call[1]}" function isn't supported for Metadata Entities.`,
          501,
          'UnsupportedQueryFunction',
        );
      const ast = parseFilter(withMembershipCalls(text));
      assertNoLabelCondition(ast, items);
      return items.filter((item) => evaluate(ast, item));
    },

    selectMetadata,

    csdl(_origin, { annotations = false, webApi = false } = {}) {
      if (!revision) return csdlDocument(annotations, webApi);
      const key = `${revision()}|${annotations}|${webApi}|${read(extraCsdl) ?? ''}`;
      if (csdlCache?.key !== key) csdlCache = { key, document: csdlDocument(annotations, webApi) };
      return csdlCache.document;
    },

    // RetrieveMetadataChanges(Query=@q,ClientVersionStamp=@s,DeletedMetadataFilters=@d). No stamp: every table, all children (a full read).
    // With a stamp: the items changed after it; DeletedMetadata only when the filters are also given.
    retrieveMetadataChanges(
      query = null,
      { clientVersionStamp = null, labelLanguages = null, deletedMetadataFilters = null } = {},
    ) {
      assertEntityQuery(query);
      const serverVersionStamp = stampOf();
      const since =
        clientVersionStamp == null || String(clientVersionStamp) === '' ? null : sinceOf(clientVersionStamp);
      const index = changeIndex(since);
      // Privileges come back whenever they are named, even for an unchanged table.
      const names = new Set(listOf(query?.Properties?.PropertyNames));
      const wantsPrivileges = names.has('Privileges');
      // Deltas and collection criteria can depend on children even when the response omits them.
      const needsChildren = criteriaNeedsChildren(query?.Criteria);
      const expandAll = !index.full || !query?.Properties || query.Properties.AllProperties || needsChildren;
      // Mutable metadata is normalized once per request, never cached across schema updates.
      const projection = {
        ...relationshipReader(),
        needsChildren,
        requested: (name) => expandAll || names.has(name),
      };
      const EntityMetadata = logicalNames()
        .map((name) => changeOf(name, query, index, wantsPrivileges, projection))
        .filter(Boolean);
      // LabelQuery.FilterLanguages limits the labels of every returned item (the argument wins when a caller passes one).
      const languages = labelLanguages ?? query?.LabelQuery?.FilterLanguages ?? null;
      let deletedMetadata = null;
      if (since === null) deletedMetadata = { Count: 0, IsReadOnly: false, Keys: [], Values: [] };
      else if (deletedMetadataFilters != null) {
        // Nothing deleted since the stamp is no collection (live cov-operations metadata-changes-deleted-filters).
        const deleted = deletedOf(index, deletedBits(deletedMetadataFilters));
        deletedMetadata = deleted.Count ? deleted : null;
      }
      return {
        ServerVersionStamp: serverVersionStamp,
        DeletedMetadata: deletedMetadata,
        EntityMetadata: limitLabels(EntityMetadata, languages),
      };
    },
  };
}

// A relationship's SchemaName when the mapping gives none: N:N takes its intersect table, 1:N is "<table>_<nav>". Writers share this default.
// A relationship record a key names: by id in any case, a named SchemaName exactly, a bare name in any case.
function relationshipKeyMatches(record, { byId, named, wanted, idOf }) {
  if (byId) return idOf(record.schemaName).toLowerCase() === wanted;

  return named ? record.schemaName === named : record.schemaName.toLowerCase() === wanted;
}

export function relationshipSchemaName(logical, nav, rel) {
  return rel.schemaName ?? (rel.intersect ? rel.intersect.entity : `${logical}_${nav}`);
}

// Standard codes are fixed; a custom table gets a stable code in 10000-59999 from its logical name.
export function objectTypeCode(logical) {
  const name = String(logical).toLowerCase();
  if (Object.hasOwn(OBJECT_TYPE_CODES, name)) return OBJECT_TYPE_CODES[name];
  // Compatibility identifier only: changing the digest would renumber existing table object types.
  return 10000 + (createHash('sha1').update(name).digest().readUInt32BE(0) % 50000); // NOSONAR: non-security hash used for identity or checksums
}
