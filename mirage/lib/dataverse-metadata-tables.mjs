// Dataverse metadata writes over the Web API: tables (EntityDefinitions POST, PUT, DELETE), columns
// (Attributes POST, PUT, DELETE), alternate keys (Keys POST, DELETE) and the PublishXml/PublishAllXml actions.
// Each write needs its metadata privilege (prv*Entity / prv*Attribute, held by System Administrator and System Customizer).
// Created tables are userConfigured, dataverseOnly store mappings flagged createdByMetadataApi; seeded and Solution tables
// keep their table-level writes read-only. Columns created here (isManaged: false, isCustomizable: true) may be added to any
// table; they are kept in state.dataverse.customColumns and reapplied onto the mapping (reapplyCustomColumns) so a Solution
// refresh keeps them. Choice storage follows the canonical shape in dataverse-metadata-relationships.mjs.
import { DataError } from './data-error.mjs';
import { payloadFault } from './dataverse-payload-reader.mjs';
import { METADATA_ENTITY_TYPE_CSDL } from './dataverse-metadata-contracts.mjs';
import { ATTRIBUTE_TYPE_NAMES } from './attribute-metadata.mjs';
import { randomUUID } from 'node:crypto';
import { calculatedDefinitionError, calculatedNowUse, isCalculatedXaml } from './calculated-xaml.mjs';
import { dateTimeBehavior } from './dataverse-values.mjs';
import {
  applyCustomColumns,
  columnNumberAfter,
  isApiTable,
  keepColumnFacts,
  keepKeyFacts,
  numberAddedColumn,
  replaceTableLabels,
  syncBooleanDefault,
} from './dataverse-custom-columns.mjs';
import { addStateColumns } from './column-options.mjs';
import { isSecuredField } from './dataverse-fls.mjs';
import { createMetadataService } from './dataverse-metadata.mjs';
import {
  addActivityRelationships,
  deleteRelationship,
  removeRelationshipsOf,
  optionFrom,
  optionsFrom,
  requireMetadataPrivilege,
  logMetadataChange,
  leaveSolutions,
  withSolutionMembership,
  solutionHeadersOf,
  solutionVersionOf,
  echoedDefinition,
  assertNotManaged,
  managedLayerOf,
  layerStack,
  projectManagedFlags,
} from './dataverse-metadata-relationships.mjs';
import { metadataIdAsName, missingDefinition } from './dataverse-metadata-paths.mjs';
import { grantTablePrivileges, revokeTablePrivileges } from './dataverse-security.mjs';
import { mergedGlobalOptionSets } from './dataverse-standard.mjs';
import { assertRollupDefinition } from './dataverse-rollup.mjs';
import { resyncMessageFilters } from './dataverse-plugin-registration.mjs';
import { pluralizeEntitySetName } from './solution-standard.mjs';
import { descendants, parseSolutionXml } from './solution-xml.mjs';
import { publishChanges } from './dataverse-unpublished.mjs';
import { lastSystemColumnNumber } from './dataverse-metadata-defaults.mjs';
import { alternateKeyOf, alternateKeyValues, alternateKeyKinds } from './alternate-key-values.mjs';
import {
  assertElasticColumn,
  assertElasticKey,
  assertElasticTable,
  builtInKey,
  isElastic,
  SYSTEM_ATTRIBUTES,
  tableTypeOf,
} from './dataverse-elastic.mjs';

// Assumed: a customization prefix of 2 to 8 letters, then an underscore and a name (the quote and space forms are refused).
export const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9]{1,7}_\w+$/;
const GUID = /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i;
const LOGICAL_KEY = /^LogicalName='([^']+)'$/i;
// GlobalOptionSetDefinitions(Name='x') or GlobalOptionSetDefinitions(<MetadataId>), the two forms the bind documents.
const GLOBAL_BIND =
  /GlobalOptionSetDefinitions\((?:Name=['"]([^'"]+)['"]|\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?)\)/i; // NOSONAR: regex kept: a rewrite would change matches or captures
// PublishXml and PublishAllXml are operations (dataverse-metadata-messages.mjs), so their registered Publish and PublishAll
// steps run around them as for every other Web API action.
const WRITE_PATH = /^\/api\/data\/v[\d.]+\/EntityDefinitions(?:[(/]|$)/;
const PUBLISH = new Set(['PublishXml', 'PublishAllXml']);
const OWNERSHIP_TYPES = new Set(['UserOwned', 'OrganizationOwned']);
const DEFAULT_LCID = 1033;
// The properties of AttributeMetadata and MetadataBase, the types a column body without @odata.type is read as.
const typeProperties = (name) =>
  [
    ...(
      new RegExp(String.raw`<EntityType Name="${name}"[^>]*>([\s\S]*?)</EntityType>`).exec(
        METADATA_ENTITY_TYPE_CSDL,
      )?.[1] ?? ''
    ).matchAll(/<(?:Navigation)?Property Name="(\w+)"/g),
  ].map((match) => match[1]);
const BASE_COLUMN_PROPERTIES = new Set([...typeProperties('AttributeMetadata'), ...typeProperties('MetadataBase')]);
// The properties a typed column body may name: its type's own and those of every base type (null for a type the CSDL lacks).
const typedProperties = new Map();
function propertiesOfType(name) {
  if (!typedProperties.has(name)) {
    const names = [];
    for (let type = name; type;) {
      const block = new RegExp(String.raw`<EntityType Name="${type}"(?: BaseType="mscrm\.(\w+)")?`).exec(
        METADATA_ENTITY_TYPE_CSDL,
      );
      if (!block) break;
      names.push(...typeProperties(type));
      type = block[1];
    }
    typedProperties.set(name, names.length ? new Set(names) : null);
  }
  return typedProperties.get(name);
}
const MAX_KEYS = 10;
const MAX_KEY_COLUMNS = 16;
const MAX_KEY_BYTES = 1700; // the index size limit the service names (live cov4-operations r4-key-size-and-unknown-column)
// Column types an alternate key may use: whole number, decimal, single line of text, date time, lookup, option set.
const KEY_TYPES = new Set(['nvarchar', 'int', 'decimal', 'datetime', 'lookup', 'picklist']);
// Bytes a key column takes toward the index size limit, which is inclusive: text takes two bytes per character and a whole
// number four (live cov5-operations 1797647698206 r5-key-size-boundary: 850 characters fit, 851 and 849 plus a whole number
// do not). Assumed: the decimal, date time, lookup and option set widths.
const KEY_BYTES = {
  nvarchar: (f) => 2 * (f.columnMetadata?.maxLength ?? 100),
  int: () => 4,
  decimal: () => 17,
  datetime: () => 8,
  lookup: () => 16,
  picklist: () => 4,
};
// @odata.type -> dataverseType. Double, File and Image column facts are guesses.
const COLUMN_TYPES = {
  StringAttributeMetadata: 'nvarchar',
  MemoAttributeMetadata: 'memo',
  IntegerAttributeMetadata: 'int',
  BigIntAttributeMetadata: 'bigint',
  DecimalAttributeMetadata: 'decimal',
  DoubleAttributeMetadata: 'float',
  MoneyAttributeMetadata: 'money',
  BooleanAttributeMetadata: 'bit',
  DateTimeAttributeMetadata: 'datetime',
  PicklistAttributeMetadata: 'picklist',
  MultiSelectPicklistAttributeMetadata: 'multiselectpicklist',
  FileAttributeMetadata: 'file',
  ImageAttributeMetadata: 'image',
};
// Columns whose writable numeric and text properties PUT may change (which properties Dataverse accepts per type is a guess).
const NUMERIC = new Set(['int', 'bigint', 'decimal', 'float', 'money']);
const TEXT = new Set(['nvarchar', 'memo']);
// Owner columns of a user-owned table, stored like the seeded security tables.
const OWNER_FIELDS = {
  ownerid: { dataverseType: 'owner', targets: ['systemuser', 'team'] },
  owninguser: { dataverseType: 'lookup', targets: ['systemuser'] },
  owningteam: { dataverseType: 'lookup', targets: ['team'] },
  owningbusinessunit: { dataverseType: 'lookup', targets: ['businessunit'] },
};
const VERB = { POST: 'Create', PUT: 'Write', DELETE: 'Delete' };

// The inner codes are native; refusal messages and statuses are guesses.
// A member named by an alternate key that is not there (0x80060888, still 404).
const keyNotFound = (message) => new DataError(message, 404, 'NotFound', { innerCode: '0x80060888', httpStatus: 404 });
const unparsedGuid = () =>
  new DataError(
    'Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    500,
    'InvalidRequest',
    {
      innerCode: '0x0',
      httpStatus: 500,
    },
  );
const fail = (message, status = 400, code = 'InvalidRequest', innerCode) =>
  new DataError(message, status, code, innerCode ? { innerCode } : undefined);
export const schemaNameError = (name, type) =>
  fail(
    `The schema name ${name} for type ${type} is invalid or missing.Custom attribute, entity, entitykey, option set and relationship names must start with a valid customization prefix.The prefix for a solution component should match the prefix that is specified for the publisher of the solution.`,
    400,
    'InvalidRequest',
    '0x80044366',
  );
// Live cov-operations-defs def-post-column-duplicate.
export const attributeExists = (name, table) =>
  fail(
    `An attribute with the specified name ${name} already exists for entity ${table}.`,
    400,
    'InvalidRequest',
    '0x80047013',
  );

const requireText = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw fail(`${name} is required.`);
  return value.trim();
};
const lower = (value) => String(value ?? '').toLowerCase();
const guidOf = (text) => GUID.exec(String(text ?? '').trim())?.[1].toLowerCase() ?? null;
const typeOf = (attr) => String(attr?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
const ids = (api) =>
  createMetadataService({
    organizationId: api.settings.organizationId,
    schema: api.schema ?? null,
    mappings: () => api.store.state.mappings,
    globalOptionSets: () => mergedGlobalOptionSets(api.store.state),
  });
const urlOf = (c, path) => `${c.origin}/api/data/${c.version}/${path}`;
// MSCRM.MergeLabels is case-insensitive in the name and the value, as the relationships module reads it.
const mergeHeader = (headers = {}) =>
  Object.entries(headers).some(([name, value]) => lower(name) === 'mscrm.mergelabels' && lower(value) === 'true');
const mergeLabels = (existing = {}, incoming, merge) => {
  // A label sent without any language keeps the one there is (live cov-writes-defs writes.mergelabels-temp-column.after-false).
  if (incoming === undefined || !Object.keys(incoming).length) return existing;
  if (merge) return { ...existing, ...incoming };
  return incoming;
};
const requiredLevelOf = (value) => String((typeof value === 'string' ? value : value?.Value) ?? 'None').toLowerCase();

// Label complex type -> { languageCode: text }. Only LocalizedLabels is read. Undefined when the property is absent.
function labelMap(label) {
  if (label === undefined || label === null) return undefined;
  if (!Array.isArray(label.LocalizedLabels)) throw fail('A label needs a LocalizedLabels array.');
  return Object.fromEntries(
    label.LocalizedLabels.map((item) => [String(item.LanguageCode ?? DEFAULT_LCID), String(item.Label ?? '')]),
  );
}

function requireLabel(label, name) {
  const map = labelMap(label);
  if (!map || !Object.keys(map).length) throw fail(`${name} is required.`);
  return map;
}

function nextObjectTypeCode(mappings) {
  const codes = Object.values(mappings)
    .map((m) => m.dataverseMetadata?.ObjectTypeCode)
    .filter(Number.isInteger);
  return Math.max(9999, ...codes) + 1;
}

function importedSetName(api, name) {
  const choice = (api.metadata ?? ids(api)).globalOptionSet(name);
  if (!choice) throw fail(`Global option set ${name} does not exist.`, 404, 'NotFound');
  return choice.Name;
}

// The global set a bind names by MetadataId. The set must exist in the store or the schema.
function globalNameOf(api, bind) {
  const m = GLOBAL_BIND.exec(String(bind));
  if (!m) throw fail('GlobalOptionSet@odata.bind must name a global option set by Name or MetadataId.');
  // The service reads the bind's key as a MetadataId, so a Name key fails to parse, for a set that exists or not
  // (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice and its .missing step).
  if (m[1] != null) throw unparsedGuid();
  const reference = guidOf(m[2]);
  const choice = (api.metadata ?? ids(api)).globalOptionSet(reference);
  // A MetadataId that names no choice leaves the column without one (live cov6-operations 1797653526063
  // r6-global-choice-bind-unknown-id).
  if (!choice)
    throw fail(
      'IsGlobal is not specified. When IsGlobal is true the picklist will use the global option set that matches the specified option set name.',
      400,
      'InvalidRequest',
      '0x80048403',
    );
  if (choice.OptionSetType !== 'Picklist') throw fail(`Global option set ${choice.Name} is not a picklist.`);
  return choice.Name;
}

/** The global set a Solution import names for a column by its name (a stored body keeps it, so it is a string key). */
export const IMPORTED_GLOBAL_SET = '@paqvilo.importedGlobalOptionSet';

// Picklist facts: a global bind, or local options. Option values use the shared rule (null takes the next free value).
function optionSetOf(api, attr) {
  if (attr[IMPORTED_GLOBAL_SET]) return { isGlobal: true, name: importedSetName(api, attr[IMPORTED_GLOBAL_SET]) };
  const bind = attr['GlobalOptionSet@odata.bind'];
  if (bind) return { isGlobal: true, name: globalNameOf(api, bind) };
  const options = attr.OptionSet?.Options;
  if (!Array.isArray(options)) throw fail('A picklist column needs OptionSet.Options or GlobalOptionSet@odata.bind.');
  return { options: optionsFrom(options) };
}

const MAX_LENGTH_LIMITS = { nvarchar: 4000, memo: 1048576 };
// A given MaxLength is a whole number from 1 to the type's maximum (Learn: MaxSupportedLength).
function checkMaxLength(name, dataverseType, value) {
  if (value == null) return null;
  const limit = MAX_LENGTH_LIMITS[dataverseType];
  // A whole number past the text limit (live cov2-operations-defs def-create-column-max-length-over-limit).
  if (Number.isInteger(value) && value > limit && dataverseType === 'nvarchar')
    throw fail(
      `The provided maximum length ${value} of column ${name} is out of range. Custom maximum length values must be between 1 and ${limit}.`,
      400,
      'InvalidRequest',
      '0x80090479',
    );
  if (!Number.isInteger(value) || value < 1 || value > limit)
    throw fail(`MaxLength for ${name} must be a whole number from 1 to ${limit}.`);
  return value;
}

// The one-to-many relationship whose lookup column this is, or null: a lookup column is owned by its relationship.
function lookupOwnersOf(mapping, name) {
  return Object.values(mapping.relationships ?? {})
    .filter((rel) => !rel.many && rel.from === name && rel.schemaName)
    .map((rel) => rel.schemaName);
}

// IsSecured (a bool, or { Value } as the Web API serializes it): column security, enforced by dataverse-fls.mjs.
function securedOf(value) {
  const flag = value !== null && typeof value === 'object' ? value.Value : value;
  if (typeof flag !== 'boolean') throw fail('IsSecured must be true or false.');
  return flag;
}

// CanStoreFullImage (Edm.Boolean); absent is false.
function fullImageOf(value = false) {
  if (typeof value !== 'boolean') throw fail('CanStoreFullImage must be true or false.');
  return value;
}

// Column definition as the read side expects it: dataverseType plus columnMetadata facts (attribute-metadata.mjs).
// The default publisher's customization prefix; a column created without a solution header gets its local choice named with
// it (live cov2-operations-defs 1797636574826 def-create-local-picklist-column.read: new_<table>_<column>).
const DEFAULT_PUBLISHER_PREFIX = 'new';

// What the service sets on a column the Web API creates (live cov2-operations-defs 1797636574826, the def-create-*.read
// steps): a Double column has ImeMode Disabled, a Money column keeps the PrecisionSource sent, and a local choice is
// named <prefix>_<table>_<column>, introduced in 1.0, labelled like the column, its options with no parents and not hidden.
function applyCreatedDefaults(facts, attr, table) {
  if (facts.type === 'float') facts.imeMode ??= 'disabled';
  // A created column is valid for Advanced Find unless the definition says otherwise (live cov8-operations 1797663719365
  // r8-column-put-managed-flags-and-default.create.read).
  facts.isValidForAdvancedFind ??= true;
  // A created column is audited, and a text column's DatabaseLength is twice its MaxLength (live cov10-operations
  // 1797693612364 r10-column-put-full-retrieved-definition.*.typed.read: IsAuditEnabled true on every type, pqwp_text 200).
  facts.isAuditEnabled ??= true;
  if (facts.type === 'nvarchar' && Number.isInteger(facts.maxLength)) facts.databaseLength ??= 2 * facts.maxLength;

  if (facts.type === 'money' && Number.isInteger(attr.PrecisionSource)) facts.precisionSource = attr.PrecisionSource;
  const set = facts.optionSet;
  if (!set || set.isGlobal) return;
  set.name = `${DEFAULT_PUBLISHER_PREFIX}_${table}_${facts.schemaName.toLowerCase()}`;
  set.introducedVersion = '1.0';
  set.displayLabels = { ...facts.labels };
  if (facts.type === 'bit') return;
  for (const option of set.options ?? []) Object.assign(option, { parentValues: [], isHidden: false });
}

// The managed flags a column definition may set (live cov8-operations 1797663719365
// r8-column-put-managed-flags-and-default.after reads each one back as the PUT sent it).
const MANAGED_COLUMN_FLAGS = [
  ['IsValidForAdvancedFind', 'isValidForAdvancedFind'],
  ['IsSortableEnabled', 'isSortableEnabled'],
  ['IsGlobalFilterEnabled', 'isGlobalFilterEnabled'],
];
function applyManagedColumnFlags(attr, facts) {
  for (const [property, fact] of MANAGED_COLUMN_FLAGS) {
    const value = attr[property]?.Value ?? attr[property];
    if (typeof value === 'boolean') facts[fact] = value;
  }
}

// AutoNumberFormat on a text column: the read reports the text as sent, an empty one included, and only a non-empty format
// generates values (live cov8-operations 1797663719365 r8-autonumber-column .read, .put.plain.add, .put.plain.remove: the
// removed format reads "" and the next row gets no value). The service does not check the placeholders when it stores it
// (.invalid: X-{RANDSTRING:7} is kept).
function setAutoNumberFormat(field, facts, format) {
  if (typeof format !== 'string') return;
  facts.autoNumberFormat = format;
  if (format) field.autoNumberFormat = format;
  else delete field.autoNumberFormat;
}

// The formula of a calculated or rollup column.
function applyFormulaDefinition(attr, facts) {
  if (typeof attr.FormulaDefinition === 'string' && attr.FormulaDefinition) {
    // A rollup (SourceType 2) definition is checked as the platform checks it at definition time.
    if (facts.sourceType === 2) assertRollupDefinition(attr.FormulaDefinition);
    facts.formulaDefinition = attr.FormulaDefinition;
  }
}
// The default a choice column is created with; a multiselect column has none.
const defaultChoiceOf = (attr, dataverseType) =>
  dataverseType === 'picklist' && Number.isInteger(attr.DefaultFormValue)
    ? { defaultFormValue: attr.DefaultFormValue }
    : {};
function columnField(api, attr, dataverseType, schemaName, primary) {
  const facts = {
    type: dataverseType,
    schemaName,
    labels: labelMap(attr.DisplayName) ?? {},
    descriptionLabels: labelMap(attr.Description) ?? {},
    requiredLevel: requiredLevelOf(attr.RequiredLevel),
    isCustomField: true,
    isManaged: false,
    isCustomizable: true, // origin: created through the metadata API (as relationships are)
    ...(primary ? { isPrimaryName: true } : {}),
    ...(attr.IsSecured === undefined ? {} : { isSecured: securedOf(attr.IsSecured) }),
    ...(auditEnabledOf(attr.IsAuditEnabled) === undefined
      ? {}
      : { isAuditEnabled: auditEnabledOf(attr.IsAuditEnabled) }),
  };
  applyManagedColumnFlags(attr, facts);
  const field = { dataverseType };
  const range = { minValue: attr.MinValue ?? null, maxValue: attr.MaxValue ?? null };
  if (attr.SourceType != null) facts.sourceType = Number(attr.SourceType?.Value ?? attr.SourceType);
  applyFormulaDefinition(attr, facts);
  switch (dataverseType) {
    case 'nvarchar':
      Object.assign(facts, {
        maxLength: checkMaxLength(schemaName, dataverseType, attr.MaxLength),
        format: String(attr.FormatName?.Value ?? attr.FormatName ?? 'Text').toLowerCase(),
      });
      setAutoNumberFormat(field, facts, attr.AutoNumberFormat);
      break;
    case 'memo':
      facts.maxLength = checkMaxLength(schemaName, dataverseType, attr.MaxLength);
      // A memo column keeps the Format it is created with (live cov8-operations 1797663719365
      // r8-column-put-datetime-behavior-and-format.memo.read: Format Text).
      if (typeof attr.Format === 'string') facts.format = attr.Format.toLowerCase();
      break;
    case 'int':
    case 'bigint':
      Object.assign(facts, range);
      if (dataverseType === 'int') facts.format = String(attr.Format?.Value ?? attr.Format ?? 'None').toLowerCase();
      break;
    case 'decimal':
    case 'float':
    case 'money':
      Object.assign(facts, range, { precision: attr.Precision ?? null });
      break;
    case 'datetime':
      facts.format = String(attr.Format ?? 'DateAndTime').toLowerCase();
      field.dateTimeBehavior = attr.DateTimeBehavior?.Value ?? 'UserLocal';
      break;
    case 'bit':
      facts.optionSet = {
        options: [optionFrom(attr.OptionSet?.TrueOption ?? {}, 1), optionFrom(attr.OptionSet?.FalseOption ?? {}, 0)],
      };
      facts.appDefaultValue = attr.DefaultValue === true ? '1' : '0';
      break;
    case 'picklist':
    case 'multiselectpicklist':
      facts.optionSet = optionSetOf(api, attr);
      if (facts.optionSet.isGlobal) field.globalOptionSet = facts.optionSet.name;
      Object.assign(facts, defaultChoiceOf(attr, dataverseType));
      break;
    case 'file':
      facts.maxSizeInKB = attr.MaxSizeInKB ?? null;
      break;
    case 'image':
      facts.maxSizeInKB = attr.MaxSizeInKB ?? null;
      // CanStoreFullImage (default false): the metadata reads the fact, the file seam reads the field.
      field.canStoreFullImage = facts.canStoreFullImage = fullImageOf(attr.CanStoreFullImage);
      // The sent IsPrimaryImage makes the column the table's primary image (live cov2-writes-defs setup.images.read).
      if (typeof attr.IsPrimaryImage === 'boolean') facts.isPrimaryImage = attr.IsPrimaryImage;
      break;
  }
  return { ...field, columnMetadata: facts };
}

// API-created columns: state.dataverse.customColumns[table][column] is the source of truth, mapping.fields is its copy.
const customBucket = (state, logical) => (((state.dataverse ??= {}).customColumns ??= {})[logical] ??= {}); // NOSONAR: preserve proxy access and assignment order
function remember(state, logical, mapping, name, field) {
  mapping.fields[name] = field;
  customBucket(state, logical)[name] = structuredClone(field);
}

// Origin guard: only a column this API created (isManaged: false, isCustomizable: true) may be changed or deleted.
// Solution and seeded columns carry no such pair. Returns the stored source definition.
function customColumnOf(api, logical, mapping, name) {
  const facts = mapping.fields?.[name]?.columnMetadata;
  if (facts?.isManaged !== false || facts?.isCustomizable !== true) {
    throw fail(`${name} is a managed Solution or system column and cannot be changed or deleted.`);
  }
  const bucket = customBucket(api.store.state, logical);
  bucket[name] ??= structuredClone(mapping.fields[name]);
  return bucket[name];
}

// The definition of a lookup that a created relationship made: it lives with the relationship, not among the custom columns.
// Its facts stay on the field itself until a first PUT writes them as column facts. An imported one is a custom column too.
function createdLookupOf(api, logical, mapping, name) {
  if (Object.hasOwn(api.store.state.dataverse?.customColumns?.[logical] ?? {}, name)) return null;
  const field = mapping.fields?.[name];
  const created = Object.values(mapping.relationships ?? {}).some(
    (rel) => !rel.many && rel.from === name && rel.isManaged === false && rel.isCustomizable === true,
  );
  if (!created || !field) return null;
  if (field.columnMetadata) return structuredClone(field);
  const { label, labels, descriptionLabels, requiredLevel, schemaName } = field;
  return {
    ...structuredClone(field),
    columnMetadata: {
      name,
      type: field.dataverseType,
      isCustomField: true,
      isManaged: false,
      isCustomizable: true,
      schemaName: schemaName ?? name,
      labels: labels ?? (label ? { [DEFAULT_LCID]: label } : {}),
      ...(descriptionLabels ? { descriptionLabels } : {}),
      requiredLevel: requiredLevel ?? 'none',
      displayMask: 'ValidForAdvancedFind|ValidForForm|ValidForGrid',
    },
  };
}

// Re-applies every stored custom column onto its table's mapping fields. Call after a Solution reload, inside a store
// transaction: a reloaded mapping has its Solution fields only, and the custom columns come back from customColumns.
export function reapplyCustomColumns(store) {
  applyCustomColumns(store.state);
}

// A body without a type is read as AttributeMetadata, a typed one as its type: its first property that type lacks is refused
// (live cov4-operations 1797644103755 r4-lookup-column-through-attributes.no-type; cov10-operations 1797693612364
// r10-column-put-full-retrieved-definition.*.echo, a PUT of the read it echoes, and r10-column-put-foreign-type-properties).
function assertTypedColumnProperties(attr, type) {
  const known = type ? propertiesOfType(type) : BASE_COLUMN_PROPERTIES;
  const foreign = known && Object.keys(attr ?? {}).find((name) => !name.includes('@') && !known.has(name));
  if (foreign)
    throw unknownColumnProperty(attr, foreign, type ? undefined : 'Microsoft.Dynamics.CRM.AttributeMetadata');
}
// A calculated column whose designer XAML the platform refuses (native, hosted creates 2026-11-26: 400 0x80060424).
// A definition that is no workflow XAML is refused by the workflow runtime (live cov2-operations-defs
// def-create-calculated-invalid-formula); the correlation id is the service's own.
function assertCalculatedFormula(attr, name) {
  const calculated = Number(attr.SourceType?.Value ?? attr.SourceType) === 1;
  if (calculated && String(attr.FormulaDefinition ?? '').trim() && !isCalculatedXaml(attr.FormulaDefinition))
    throw fail(
      `The workflow definition is not supported by the Workflow Runtime Engine. Correlation id: ${randomUUID()}.`,
      400,
      'InvalidRequest',
      '0x80045020',
    );
  if (calculated && calculatedDefinitionError(attr.FormulaDefinition))
    throw fail(`The ${name} field has an invalid XAML formula definition.`, 400, 'InvalidRequest', '0x80060424');
}
// Now goes into a column of the behavior UserLocal only, and is not counted against a time-zone-independent one (recorded
// 2026-12-24, each creation refused twice).
const NOW_REFUSED = {
  timezoneindependent: ['You can only use a Time-Zone Independent Date Time type of field.', '0x8006043b'],
  dateonly: ['You can only use a Date Only type of field.', '0x8006043a'],
};
function assertCalculatedNow(api, table, attr) {
  if (Number(attr.SourceType?.Value ?? attr.SourceType) !== 1) return;
  const use = calculatedNowUse(attr.FormulaDefinition, (column) => {
    const definition = api.store.fieldDefinition(table, column, api.metadataFields);
    return definition != null && dateTimeBehavior(definition) === 'timezoneindependent';
  });
  if (!use) return;
  if (use.column)
    throw fail(
      `You can't use ${use.column}, which is of type DateTime, with the current function.`,
      500,
      'InvalidRequest',
      '0x8006042c',
    );
  const [message, code] = NOW_REFUSED[dateTimeBehavior({ dateTimeBehavior: attr.DateTimeBehavior?.Value })] ?? [];
  if (message) throw fail(message, 400, 'InvalidRequest', code);
}
// Whether a name belongs to a column of the table. An import or a layer restore writes over the one a Solution defines
// (`over`); any other create finds that name taken.
function nameTaken(api, table, mapping, over) {
  const present = new Set(over ? Object.keys(mapping.fields) : columnNames(ids(api), table, mapping));
  return (name) => present.has(name) || name === mapping.idColumn;
}

// The default of a new column's rows and the stamps of a created one. An imported Yes/No column has the default its
// solution states; without one, a new row keeps it empty.
function finishColumn(api, table, mapping, name, field, { attr, imported, version }) {
  if (!imported || attr.DefaultValue !== undefined) syncBooleanDefault(mapping, name, field);
  if (!imported) stampCreatedColumn(api, mapping, name, { dataverseType: field.dataverseType, version });
  numberAddedColumn(api.store.state, table, name, field.dataverseType);
  keepColumnFacts(api.store.state, table);
}

// Adds one column to a mapping and returns its logical name. A File column also gets <col>_name.
// system: an elastic table's own column (partitionid, ttlinseconds): managed, not customizable, and no SchemaName prefix.
function addColumn(
  api,
  mapping,
  table,
  attr,
  { primary = false, system = false, imported = false, over = false, version } = {},
) {
  const type = typeOf(attr);
  // A lookup is a relationship: its column comes from RelationshipDefinitions, not from an Attributes write.
  // Live cov4-operations 1797644103755 r4-lookup-column-through-attributes.
  if (type.endsWith('LookupAttributeMetadata')) {
    throw fail(
      'Attribute of type LookupAttributeMetadata cannot be created through the SDK',
      400,
      'InvalidRequest',
      '0x80040203',
    );
  }
  assertTypedColumnProperties(attr, type);
  const dataverseType = COLUMN_TYPES[type];
  if (!dataverseType)
    throw fail(`${type || 'A column without a type'} is not supported by the simulator.`, 501, 'NotImplemented');
  const schemaName = requireText(attr.SchemaName, 'SchemaName');
  // The primary image column of an exported table has no customization prefix.
  const exported = imported && dataverseType === 'image' && schemaName.toLowerCase() === 'entityimage';
  if (!system && !exported && !SCHEMA_NAME.test(schemaName)) throw schemaNameError(schemaName, 'Attribute');
  const name = schemaName.toLowerCase();
  const taken = nameTaken(api, table, mapping, system || imported || over);
  // The refusal repeats the name as it was sent (recorded 2026-12-22, two runs).
  if (taken(name) || (dataverseType === 'file' && taken(`${name}_name`))) throw attributeExists(schemaName, table);
  assertCalculatedFormula(attr, name);
  assertCalculatedNow(api, table, attr);
  const field = columnField(api, attr, dataverseType, schemaName, primary);
  if (!system && !imported) {
    applyCreatedDefaults(field.columnMetadata, attr, table);
    createdMediaColumn(mapping, name, field);
  }
  if (system)
    field.columnMetadata = { ...field.columnMetadata, isCustomField: false, isManaged: true, isCustomizable: false };
  // A column made again starts from its new definition, not from the options changed on the one before.
  delete api.store.state.dataverse?.editedOptions?.[table]?.[name];
  if (mapping.editedOptions?.[name]) mapping.editedOptions = { ...mapping.editedOptions, [name]: undefined };
  remember(api.store.state, table, mapping, name, field);
  if (!system) finishColumn(api, table, mapping, name, field, { attr, imported, version });
  if (field.columnMetadata?.isPrimaryImage === true) claimPrimaryImage(api.store.state, table, mapping, name);
  if (dataverseType === 'file') {
    remember(api.store.state, table, mapping, `${name}_name`, {
      dataverseType: 'nvarchar',
      columnMetadata: {
        type: 'nvarchar',
        schemaName: `${schemaName}_Name`,
        labels: {},
        descriptionLabels: {},
        requiredLevel: 'none',
        isCustomField: true,
        isManaged: false,
        isCustomizable: true,
        maxLength: 300,
      }, // name column size is a guess
    });
  }
  logMetadataChange(api, 'add', 'attribute', table, name);
  return name;
}

// Table key or LogicalName='x' -> logical name. Null when no mapping has that name or GUID.
function tableNameOf(api, key) {
  const text = String(key ?? '').trim();
  const named = LOGICAL_KEY.exec(text);
  if (named) return named[1].toLowerCase();
  const guid = guidOf(text);
  if (!guid) return null;
  const service = ids(api);
  return (
    Object.keys(api.store.state.mappings).find((name) => service.metadataId('entity', name).toLowerCase() === guid) ??
    null
  );
}

function anyTable(api, key) {
  const logical = tableNameOf(api, key);
  const mapping = logical ? api.store.state.mappings[logical] : undefined;
  // Live cov12-operations 1797711799942 r12-delete-definitions-by-absent-metadataid.table.bare.
  if (!mapping && guidOf(key)) throw missingDefinition('EntityMetadata', key);
  if (!mapping) throw fail(`${key} does not exist.`, 404, 'NotFound');
  return { logical, mapping };
}

// Table-level writes (PUT, DELETE, keys) go to tables this API created: userConfigured, dataverseOnly, createdByMetadataApi.
function userTable(api, key) {
  const found = anyTable(api, key);
  const { mapping, logical } = found;
  if (mapping.dataverseOnly !== true || mapping.dataverseMetadata?.createdByMetadataApi !== true) {
    throw fail(`${logical} is a system or solution table and cannot be changed through the Web API.`);
  }
  return found;
}

// Every column a table's metadata shows. mapping.fields alone lacks the ones a Solution or the platform defines.
const columnNames = (service, logical, mapping) =>
  Object.keys({ ...service.recordFields(logical, { includeNonOData: true }), ...mapping.fields });

// A column by MetadataId or LogicalName='x' (MetadataId=x names x: metadataIdAsName).
function columnNamed(api, logical, mapping, attributeId) {
  const service = ids(api);
  const key = metadataIdAsName(attributeId, 'LogicalName');
  const named = LOGICAL_KEY.exec(key)?.[1].toLowerCase();
  const name = columnNames(service, logical, mapping).find((n) =>
    named ? n === named : service.metadataId('attribute', logical, n).toLowerCase() === guidOf(key),
  );
  // A column that is not there, by name or by id (live cov2-operations-defs cleanup.column.*, cov12-operations
  // 1797711799942 r12-delete-definitions-by-absent-metadataid.column.bare and .named).
  if (!name) throw keyNotFound(`Attribute with key '${key}' could not be found.`);
  return name;
}

// A managed component accepts an update only while its top managed layer is customizable; the update is an unmanaged layer on
// top of it (the metadata log entry makes activeOnTop true; RemoveActiveCustomization restores the managed definition).
function assertCustomizable(api, kind, logical, name, label) {
  const top = layerStack(managedLayerOf(api, kind, logical, name)).at(-1);
  if (top?.customizable !== false) return;
  // EntityIsNotCustomizable; the code for a column and the HTTP status are guesses.
  throw fail(
    `The specified ${kind === 'entity' ? 'entity' : 'attribute'} ${label} is not customizable`,
    400,
    'ManagedComponentModification',
    '0x80047008',
  );
}

// A created definition is named in both headers (live open52, open54). Its table stays as the caller wrote it, by id or name.
const createdDefinition = (c, path) => {
  const url = urlOf(c, path);
  return { status: 204, headers: { 'OData-EntityId': url, Location: url } };
};
const writtenTable = (c, logical) =>
  /\/(EntityDefinitions\([^/]+\))\/\w+$/.exec(decodeURIComponent(c.url?.pathname ?? ''))?.[1] ??
  `EntityDefinitions(${ids(c.api).metadataId('entity', logical)})`;

function tableAttributes(body) {
  const attributes = body.Attributes;
  const primaries = Array.isArray(attributes) ? attributes.filter((a) => a?.IsPrimaryName === true) : [];
  // Live cov4-operations 1797644103755 r4-table-create-refusals .no-attributes and .no-primary-name.
  if (!primaries.length) throw requiredCreateEntityField('PrimaryAttribute');
  if (primaries.length !== 1 || typeOf(primaries[0]) !== 'StringAttributeMetadata') {
    throw fail('Attributes must contain exactly one StringAttributeMetadata with IsPrimaryName true.');
  }
  return { attributes, primary: primaries[0] };
}

const requiredCreateEntityField = (name) =>
  fail(`Required field '${name}' is missing for RequestName='CreateEntity'`, 400, 'InvalidRequest', '0x80040203');

function validateTableFlags(body) {
  // Live cov4-operations 1797644103755 r4-table-create-refusals.no-hasnotes.
  if (body.HasNotes === undefined) throw requiredCreateEntityField('HasNotes');
  for (const flag of ['IsActivity', 'HasActivities', 'HasNotes']) {
    if (typeof body[flag] !== 'boolean') throw fail(`${flag} is required.`);
  }
  validateChangeTracking(body);
}

// IsAuditEnabled is a BooleanManagedProperty ({ Value }); a plain boolean is taken too. undefined when the body omits it.
function auditEnabledOf(value) {
  if (value === undefined || value === null) return undefined;
  const flag = typeof value === 'object' ? value.Value : value;
  if (typeof flag !== 'boolean')
    throw fail('IsAuditEnabled must be a BooleanManagedProperty with a true or false Value.');
  return flag;
}

// ChangeTrackingEnabled is optional on create (off when omitted) and on update; the Web API reads and enforces it.
function validateChangeTracking(body) {
  if (body.ChangeTrackingEnabled !== undefined && typeof body.ChangeTrackingEnabled !== 'boolean')
    throw fail('ChangeTrackingEnabled must be true or false.');
}

// The entity service wraps the name check (live cov4-operations 1797644103755 r4-table-create-refusals; the server's stack
// trace that follows is not reproduced).
function tableSchemaNameError(schemaName) {
  const logical = schemaName.toLowerCase();
  return tablePropertyError(logical, 'name', logical, schemaNameError(schemaName, 'Entity').message);
}

function tablePropertyError(logical, property, value, reason) {
  return fail(
    `Failed to create entity with logical name ${logical} and object type code -1. Exception: Microsoft.Crm.CrmException: Validation of value '{0}' of property '{1}' of {'2'} component with name '{3}' failed with exception {4}.\r\nData[0] = "${value}"\r\nData[1] = "${property}"\r\nData[2] = "Entity"\r\nData[3] = "${logical}"\r\nData[4] = "${reason}"`,
    400,
    'InvalidRequest',
    '0x80044371',
  );
}

// The EntitySetName a table definition names, or undefined when it names none (absent or empty: live cov7-operations
// 1797658618437 r7-table-entity-set-name.empty keeps the default plural). The service lower-cases it (.upper) and refuses
// any character but letters, digits and underscores (.invalid, 0x80044371 on property entitysetname). Whether it checks the
// publisher prefix is not recorded.
function entitySetNameOf(body, logical) {
  const value = body.EntitySetName;
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\w+$/.test(value))
    throw tablePropertyError(
      logical,
      'entitysetname',
      value,
      `Identifier ${value} for type Entity can only consist of alpha-numeric and underscore characters.`,
    );
  return value.toLowerCase();
}

// The optional table settings a create may name, read back as sent (live cov8-operations 1797663719365
// r8-table-create-optional-flags.read). IsQuickCreateEnabled is a plain boolean, the others managed properties.
const TABLE_FLAGS = [
  ['IsDuplicateDetectionEnabled', 'canmodifyduplicatedetectionsettings'],
  ['IsConnectionsEnabled', 'canmodifyconnectionsettings'],
  ['IsValidForQueue', 'canmodifyqueuesettings'],
  ['IsMailMergeEnabled', 'canmodifymailmergesettings'],
];
function optionalTableFlags(body) {
  const flags = {};
  for (const [property, logicalName] of TABLE_FLAGS) {
    const value = body[property]?.Value ?? body[property];
    if (typeof value === 'boolean')
      flags[property] = { Value: value, CanBeChanged: true, ManagedPropertyLogicalName: logicalName };
  }
  if (typeof body.IsQuickCreateEnabled === 'boolean') flags.IsQuickCreateEnabled = body.IsQuickCreateEnabled;
  return flags;
}

export function createTable(c, body) {
  const { api } = c;
  const schemaName = requireText(body.SchemaName, 'SchemaName');
  if (!SCHEMA_NAME.test(schemaName)) throw tableSchemaNameError(schemaName);
  const logical = schemaName.toLowerCase();
  const labels = {
    DisplayName: requireLabel(body.DisplayName, 'DisplayName'),
    DisplayCollectionName: requireLabel(body.DisplayCollectionName, 'DisplayCollectionName'),
    Description: labelMap(body.Description) ?? {},
  };
  if (!OWNERSHIP_TYPES.has(body.OwnershipType)) throw fail('OwnershipType must be UserOwned or OrganizationOwned.');
  validateTableFlags(body);
  const { attributes, primary } = tableAttributes(body);
  const tableType = tableTypeOf(body.TableType);
  if (tableType === 'Elastic') assertElasticTable(body);
  const { mappings } = api.store.state;
  // The entity service's uniqueness check (live cov2-operations-defs 1797636574826 def-create-table-existing-name; the stack
  // trace that follows is not reproduced).
  if (Object.hasOwn(mappings, logical))
    throw fail(
      `Failed to create entity with logical name ${logical} and object type code -1. Exception: Microsoft.Crm.CrmException: The schema name ${logical} for type Entity is not unique. An ${logical} with same name already exists.`,
      400,
      'InvalidRequest',
      '0x80044363',
    );
  // A set name another table has is accepted: the new table takes it (live cov7-operations 1797658618437
  // r7-table-entity-set-name.b and .reuse answer 204; dataverse-values.mjs entitySetOwner). The logical collection name
  // stays the default plural, which no longer routes (.a.read, .a.default.list 404).
  const logicalCollectionName = pluralizeEntitySetName(logical);
  const entitySet = entitySetNameOf(body, logical) ?? logicalCollectionName;
  const version = solutionVersionOf(api, c.headers);

  const mapping = {
    logicalName: logical,
    entitySet,
    logicalCollectionName,
    idColumn: `${logical}id`,
    nameColumn: null,
    ownership: body.OwnershipType,
    tableType,
    fields: body.OwnershipType === 'UserOwned' ? { ...OWNER_FIELDS } : {},
    relationships: {},
    userConfigured: true,
    dataverseOnly: true,
    dataverseMetadata: {
      schemaName,
      labels,
      IsAuditEnabled: auditEnabledOf(body.IsAuditEnabled) ?? false,
      ObjectTypeCode: nextObjectTypeCode(mappings),
      IsActivity: body.IsActivity,
      HasActivities: body.HasActivities,
      HasNotes: body.HasNotes,
      ChangeTrackingEnabled: body.ChangeTrackingEnabled === true,
      ...optionalTableFlags(body),
      // Created and modified at the second, version 1.0 (live cov10-operations 1797693612364
      // r10-column-put-full-retrieved-definition.table.typed.read; neither a column create nor a table PUT moves it).
      ...createdStamps(api, version),
      createdByMetadataApi: true,
    },
  };
  logMetadataChange(api, 'add', 'entity', logical);
  mapping.nameColumn = addColumn(api, mapping, logical, primary, { primary: true, version });
  for (const attr of attributes)
    if (attr !== primary) addColumn(api, mapping, logical, attr, { imported: c.imported === true, version });
  if (isElastic(mapping)) {
    for (const attr of SYSTEM_ATTRIBUTES) addColumn(api, mapping, logical, attr, { system: true });
    mapping.alternateKeys = [builtInKey(mapping.idColumn)];
  } else addStateColumns(mapping); // an elastic table has no status or status reason
  mappings[logical] = mapping;
  if (body.HasActivities) addActivityRelationships(api, logical); // its regarding relationships come with it
  api.store.state.tables ??= {};
  api.store.state.tables[logical] ??= [];
  grantTablePrivileges(api.store, api.settings.organizationId, logical); // Dataverse creates the table's privileges with it
  resyncMessageFilters(api); // and its sdkmessagefilter rows (native: a custom table's filters come with it)
  return createdDefinition(c, `EntityDefinitions(${ids(api).metadataId('entity', logical)})`);
}

export function updateTable(c, key, body) {
  const { logical, mapping } = anyTable(c.api, key);
  if (!isApiTable(mapping)) return updateSourceTable(c, logical, body);
  // Another schema name or ownership in the definition is accepted and left as it is (live cov2-operations-defs
  // def-put-table-ownership-change and its schema-name step answer 204; the table keeps its name).
  const merge = mergeHeader(c.headers);
  const dm = mapping.dataverseMetadata ?? {};
  const labels = { ...dm.labels };
  for (const name of ['DisplayName', 'DisplayCollectionName', 'Description']) {
    if (body[name] !== undefined) labels[name] = mergeLabels(labels[name], labelMap(body[name]), merge);
  }
  validateChangeTracking(body);
  // A PUT may rename the set (live cov7-operations 1797658618437 r7-table-entity-set-name.put: the new name addresses the
  // table's rows, the old one no longer does).
  const entitySet = entitySetNameOf(body, logical);
  if (entitySet) mapping.entitySet = entitySet;
  const flags = Object.fromEntries(
    ['IsActivity', 'HasActivities', 'HasNotes', 'ChangeTrackingEnabled']
      .filter((f) => typeof body[f] === 'boolean')
      .map((f) => [f, body[f]]),
  );
  const audit = auditEnabledOf(body.IsAuditEnabled);
  if (audit !== undefined) flags.IsAuditEnabled = audit;
  mapping.dataverseMetadata = { ...dm, labels, ...flags };
  logMetadataChange(c.api, 'change', 'entity', logical);
  return { status: 204 };
}

const plainValue = (value) => (value !== null && typeof value === 'object' ? value.Value : value);
const TABLE_LABELS = ['DisplayName', 'DisplayCollectionName', 'Description'];
const TABLE_SETTINGS = [
  'EntitySetName',
  'IsActivity',
  'HasActivities',
  'HasNotes',
  'ChangeTrackingEnabled',
  'IsAuditEnabled',
];

// A PUT of a table that the platform or a Solution defines changes its labels and nothing else: ModifiedOn and IsManaged
// stay (recorded 2026-12-24 on fax, two runs, 61 equal answers). Another change is refused here.
function updateSourceTable(c, logical, body) {
  const { api } = c;
  const current = ids(api).entity(`LogicalName='${logical}'`, { http: true });
  const changed = TABLE_SETTINGS.find(
    (name) => body[name] !== undefined && plainValue(body[name]) !== plainValue(current[name]),
  );
  if (changed)
    throw fail(`${changed} of ${logical}, a system or solution table, cannot be changed through the Web API.`);
  const base = String(api.settings?.localeId ?? DEFAULT_LCID);
  const provisioned = new Set([
    base,
    ...(api.store.state.dataverse?.languages?.provisioned ?? []).map(String),
    ...TABLE_LABELS.flatMap((name) => current[name].LocalizedLabels.map((label) => String(label.LanguageCode))),
  ]);
  for (const name of TABLE_LABELS) {
    const sent = labelMap(body[name]) ?? {};
    if (!Object.keys(sent).length) continue;
    const own = api.store.state.dataverse?.tableFacts?.[logical]?.labels?.[name] ?? {};
    const options = { base, provisioned, merge: mergeHeader(c.headers), description: name === 'Description' };
    replaceTableLabels(api.store.state, logical, name, sourceTableLabels(own, sent, options));
  }
  logMetadataChange(api, 'change', 'entity', logical);
  return { status: 204 };
}

// The own labels of such a table after a PUT (same recording). A language that is not provisioned is dropped. Without
// MSCRM.MergeLabels a language that is left out shows its original label again. Without a label in the base language a name
// takes the sent one for it (assumed: the first of several, and the plural name like the name); a description keeps the
// one it has.
function sourceTableLabels(own, sent, { base, provisioned, merge, description }) {
  const labels = merge ? { ...own } : {};
  for (const [language, text] of Object.entries(sent)) if (provisioned.has(language)) labels[language] = text;
  if (Object.hasOwn(sent, base)) return labels;
  if (!description) labels[base] = Object.values(sent)[0];
  else if (Object.hasOwn(own, base)) labels[base] = own[base];
  return labels;
}

function deleteTable(c, key) {
  // A table delete takes no MetadataId= key (live cov12-operations 1797711799942 r12-delete-definitions-by-metadataid
  // .table.metadataid-key and r12-delete-definitions-by-absent-metadataid.table.named).
  if (
    String(key ?? '')
      .trim()
      .startsWith('MetadataId=')
  )
    throw new DataError('Unrecognized request parameter: MetadataId', 405, 'MethodNotAllowed', {
      innerCode: '0x80040315',
      httpStatus: 405,
    });

  // A table named by LogicalName that is not there (live cov4-operations 1797644103755 cleanup.attempt.table.no-prefix).
  const named = LOGICAL_KEY.exec(String(key ?? '').trim())?.[1];
  if (named && !c.api.store.state.mappings[tableNameOf(c.api, key) ?? ''])
    throw fail(`Could not find an entity with specified entity logicalname: ${named}`, 404, 'NotFound', '0x80040217');
  assertNotManaged(c.api, 'entity', tableNameOf(c.api, key), null, tableNameOf(c.api, key));
  const { logical } = userTable(c.api, key);
  dropTable(c.api, logical);
  return { status: 204 };
}

// Removes a table and its rows, relationships and privileges, with no guard: the caller has checked it may go (the DELETE
// route, or a solution uninstall or upgrade inside its store transaction).
export function dropTable(api, logical) {
  removeRelationshipsOf(api, logical); // relationships on either side go with the table
  revokeTablePrivileges(api.store, api.settings.organizationId, logical); // before the mapping goes: its names come from it
  const { fields = {}, alternateKeys } = api.store.state.mappings[logical];
  leaveSolutions(api, [
    ...Object.keys(fields).map((name) => ({ kind: 'attribute', logical, name })),
    ...(alternateKeys ?? []).map(({ name }) => ({ kind: 'key', logical, name })),
  ]);
  delete api.store.state.mappings[logical];
  delete api.store.state.tables?.[logical];
  delete api.store.state.dataverse?.customColumns?.[logical];
  delete api.store.state.dataverse?.tableFacts?.[logical];
  delete api.store.state.dataverse?.editedOptions?.[logical];
  logMetadataChange(api, 'delete', 'entity', logical);
  resyncMessageFilters(api); // the table's sdkmessagefilter rows go with it
}

// Columns may be added to any table, Solution and seeded tables included (Dataverse allows custom columns there).
// options.primary: the column replaces the table's primary name column (an import or layer restore of it). options.over: it
// is written over the one of its name (replaceColumn).
function createColumn(c, key, body, options = {}) {
  const { logical, mapping } = anyTable(c.api, key);
  mapping.fields ??= {};
  if (isElastic(mapping)) assertElasticColumn(body);
  const name = addColumn(c.api, mapping, logical, body, {
    primary: options.primary === true,
    imported: c.imported === true,
    over: options.over === true,
    version: solutionVersionOf(c.api, c.headers),
  });
  return createdDefinition(
    c,
    `${writtenTable(c, logical)}/Attributes(${ids(c.api).metadataId('attribute', logical, name)})`,
  );
}

/** Writes a column over the one of its name, if there is one; the stored values stay. */
export function replaceColumn(c, key, name, body) {
  const { mapping } = anyTable(c.api, key);
  const field = mapping.fields?.[name];
  delete mapping.fields?.[name];
  if (field?.dataverseType === 'file') delete mapping.fields[`${name}_name`]; // created with the file column
  // A definition that does not state IsSecured never opens a secured column.
  if (body.IsSecured === undefined && isSecuredField(field)) body = { ...body, IsSecured: true };
  return createColumn(c, key, body, { primary: field?.columnMetadata?.isPrimaryName === true, over: true });
}

// PUT replaces the writable properties; the ones the body omits keep their stored value.
function updateColumn(c, key, attributeId, body) {
  const { logical, mapping } = anyTable(c.api, key);
  const name = columnNamed(c.api, logical, mapping, attributeId);
  assertCustomizable(c.api, 'attribute', logical, name, `${logical}.${name}`);
  assertTypedColumnProperties(body, typeOf(body));
  // A PUT of a created lookup's whole definition is taken and can secure it (Dataverse Web API, recorded 2026-12-24, once).
  const field = createdLookupOf(c.api, logical, mapping, name) ?? customColumnOf(c.api, logical, mapping, name);
  const facts = field.columnMetadata;
  // Live cov3-operations-defs 1797639826792 r3-def-put-numeric-column-limits.schema-name.

  if (body.SchemaName !== undefined && String(body.SchemaName).toLowerCase() !== name)
    throw fail(
      `AttributeInfo.Name(${body.SchemaName}) != AttributeMetadata.PhysicalName(${facts.schemaName ?? name})`,
      400,
      'InvalidRequest',
      '0x80041a06',
    );
  assertSameColumnType(body, name, field);
  updateColumnSize(c.api, logical, body, field);
  updateImagePrimary(c.api, { logical, mapping, name }, body, field);
  const merge = mergeHeader(c.headers);
  updateColumnFacts(body, name, field, facts, merge);
  mapping.fields[name] = structuredClone(field);
  touchColumn(c.api, mapping, name);
  keepColumnFacts(c.api.store.state, logical);
  syncBooleanDefault(mapping, name, field);
  logMetadataChange(c.api, 'change', 'attribute', logical, name);
  return { status: 204 };
}

// The MaxSizeInKB range of a file and an image column and the refusal of a size outside it (live cov9-operations
// 1797672111399 r9-file-column-put-max-size: 0 and 10485760 are kept, 10485761 and -1 refused;
// r9-image-column-put-primary-full-and-size: 30720 is kept, 30721 refused, the stored size unchanged).
const COLUMN_SIZE_RANGES = {
  file: {
    min: 0,
    max: 10485760,
    refusal: () =>
      fail(
        'Invalid size for file type attribute. Valid size should be between [0-10485760] KB',
        400,
        'InvalidArgument',
        '0x80090009',
      ),
  },
  image: {
    min: 1,
    max: 30720,
    // The service leaves the column name out of the text and names the table by its MetadataId.
    refusal: (tableId) =>
      fail(
        `Invalid MaxSizeInKB for image attribute  of entity ${tableId}. Valid size should be between [1 - 30720] KB`,
        400,
        'InvalidArgument',
        '0x8009000e',
      ),
  },
};

// MaxSizeInKB of a PUT. A column of another type does not define it (live cov9-operations 1797672111399
// r9-file-column-put-max-size.text-column: the reader's invalid-property fault).
function updateColumnSize(api, logical, body, field) {
  if (body.MaxSizeInKB === undefined) return;
  const range = COLUMN_SIZE_RANGES[field.dataverseType];
  if (!range) throw unknownColumnProperty(body, 'MaxSizeInKB');
  const size = body.MaxSizeInKB;
  if (!Number.isInteger(size) || size < range.min || size > range.max)
    throw range.refusal(ids(api).metadataId('entity', logical));
  field.columnMetadata.maxSizeInKB = size;
}

// The table's primary image: the column marked so, or its only image column.
const isPrimaryImageColumn = (mapping, name, facts) =>
  facts.isPrimaryImage === true ||
  (facts.isPrimaryImage == null &&
    Object.values(mapping.fields ?? {}).filter((def) => def?.dataverseType === 'image').length === 1);

// A column made the primary image takes the mark from the table's other image columns (live cov9-operations 1797672111399
// r9-image-column-put-primary-full-and-size.create.read.*: pqwp_img2 created with IsPrimaryImage true over pqwp_img1).
function claimPrimaryImage(state, logical, mapping, name) {
  const bucket = customBucket(state, logical);
  for (const [other, def] of Object.entries(mapping.fields ?? {})) {
    if (other === name || def?.dataverseType !== 'image') continue;
    for (const copy of [def, bucket[other]].filter((item) => item?.columnMetadata))
      copy.columnMetadata = { ...copy.columnMetadata, isPrimaryImage: false };
  }
}

// IsPrimaryImage of a PUT: true takes the mark, false on the primary image is refused until another column takes it (live
// cov9-operations 1797672111399 r9-image-column-put-primary-full-and-size and .primary-false).
function updateImagePrimary(api, { logical, mapping, name }, body, field) {
  if (typeof body.IsPrimaryImage !== 'boolean' || field.dataverseType !== 'image') return;
  const facts = field.columnMetadata;
  if (body.IsPrimaryImage) {
    facts.isPrimaryImage = true;
    claimPrimaryImage(api.store.state, logical, mapping, name);
    return;
  }
  if (isPrimaryImageColumn(mapping, name, facts))
    throw fail(
      `Cannot set IsPrimaryImage to false for Primary Image attribute '${name}' of entity '${logical}'. Please first select another Primary Image`,
      400,
      'InvalidRequest',
      '0x80040216',
    );
  facts.isPrimaryImage = false;
}

// A created file or image column: its size is held to the create range, a file column made with 0 KB gets the default
// 32768, and the table's first image column is its primary image whatever IsPrimaryImage says (live cov10-operations
// 1797693612364 r10-file-image-column-create-size-range: 32768 and 0 refused for an image, 10485761 and -1 for a file,
// file.zero.read 32768; r10-column-put-full-retrieved-definition.pic.typed.read: pqwp_pic, created false, is primary).
const MEDIA_TYPES = new Set(['file', 'image']);
function createdMediaColumn(mapping, name, field) {
  const facts = field.columnMetadata;
  const size = facts.maxSizeInKB;
  // Their search and requirement settings are locked, a file column's sort setting too (live cov10-operations
  // 1797693612364 r10-column-put-full-retrieved-definition.doc.typed.read and .pic.typed.read: CanBeChanged false).
  if (MEDIA_TYPES.has(field.dataverseType))
    Object.assign(facts, { canModifySearchSettings: false, canModifyRequirementLevelSettings: false });
  if (field.dataverseType === 'file') {
    facts.canModifyIsSortableSettings = false;
    const { min, max, refusal } = COLUMN_SIZE_RANGES.file;
    if (typeof size === 'number' && (size < min || size > max)) throw refusal();
    if (size === 0) facts.maxSizeInKB = 32768;
  }
  if (field.dataverseType !== 'image') return;
  const { min, max } = COLUMN_SIZE_RANGES.image;
  if (typeof size === 'number' && (size < min || size > max))
    throw fail(
      `MaxValue(MaxSizeInKB) for image attribute ${name} must be between ${min} and ${max}. input value: ${size}`,
      400,
      'InvalidArgument',
      '0x80040216',
    );
  const others = Object.entries(mapping.fields ?? {}).filter(
    ([other, def]) => other !== name && def?.dataverseType === 'image',
  );
  const primary =
    others.some(([, def]) => def.columnMetadata?.isPrimaryImage === true) ||
    (others.length === 1 && others[0][1].columnMetadata?.isPrimaryImage == null);
  if (!primary) facts.isPrimaryImage = true;
}

// What the service stamps on a column it creates (live cov10-operations 1797693612364
// r10-column-put-full-retrieved-definition.*.typed.read): created and modified at the second, version 1.0, valid for forms
// and grids, and on a table the Web API created the next column number (35, 36, 37, then 39 for a file and 44 for an image
// column after the primary name's 34). numberAddedColumn numbers a column of a standard table.
const stampOf = (api) => new Date(api.clock?.() ?? Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
// The version is that of the solution the request names, else of the Default solution, 1.0 (recorded 2026-12-24 for columns
// of account, two runs; assumed for a table).
const createdStamps = (api, version = '1.0') => {
  const at = stampOf(api);
  return { CreatedOn: at, ModifiedOn: at, IntroducedVersion: version };
};
function stampCreatedColumn(api, mapping, name, { dataverseType, version }) {
  const dm = (mapping.dataverseMetadata ??= {});

  const facts = { ...createdStamps(api, version), IsValidForForm: true, IsValidForGrid: true };
  if (dm.createdByMetadataApi === true) {
    facts.ColumnNumber = columnNumberAfter(
      dm.lastColumnNumber ?? lastSystemColumnNumber(mapping.ownership),
      dataverseType,
    );
    dm.lastColumnNumber = facts.ColumnNumber;
  }
  dm.attributes = { ...dm.attributes, [name]: facts };
}
// A PUT the service takes moves the column's ModifiedOn (live cov10-operations 1797693612364
// r10-column-put-full-retrieved-definition.*.echo.read after the typed PUT).
function touchColumn(api, mapping, name) {
  const stamped = mapping.dataverseMetadata?.attributes?.[name];
  if (stamped?.CreatedOn) stamped.ModifiedOn = stampOf(api);
}

// A PUT names the column's own type: another one is refused with both (live cov-operations-defs def-put-column-type-change).

function assertSameColumnType(body, name, field) {
  const given = typeOf(body);
  const existing = ATTRIBUTE_TYPE_NAMES[field.dataverseType]?.[0];
  const asked = ATTRIBUTE_TYPE_NAMES[COLUMN_TYPES[given]]?.[0];
  if (!existing || !asked || asked === existing) return;
  throw fail(
    `Attribute ${name} is a ${existing}, but a ${given.replace(/AttributeMetadata$/, '')} type was specified.`,
    400,
    'InvalidRequest',
    '0x80041a06',
  );
}

function updateColumnFacts(body, name, field, facts, merge) {
  updateColumnLabels(body, facts, merge);
  updateColumnLimits(body, name, field, facts);
  updateColumnFormat(body, name, field, facts);
  applyManagedColumnFlags(body, facts);
  // A choice PUT keeps the DefaultFormValue it sends, null as -1 (live cov10-operations 1797693612364
  // r10-column-put-full-retrieved-definition.choice.echo.read after the typed PUT that echoed null).
  if (field.dataverseType === 'picklist' && Object.hasOwn(body, 'DefaultFormValue'))
    facts.defaultFormValue = body.DefaultFormValue ?? -1;
  if (field.dataverseType === 'bit' && typeof body.DefaultValue === 'boolean')
    facts.appDefaultValue = body.DefaultValue ? '1' : '0';
  if (field.dataverseType === 'nvarchar') setAutoNumberFormat(field, facts, body.AutoNumberFormat);
  if (body.IsSecured !== undefined) facts.isSecured = securedOf(body.IsSecured);
  const audit = auditEnabledOf(body.IsAuditEnabled);
  if (audit !== undefined) facts.isAuditEnabled = audit;
  if (body.CanStoreFullImage !== undefined) {
    if (field.dataverseType !== 'image') throw fail(`CanStoreFullImage applies to image columns, not ${name}.`);
    field.canStoreFullImage = facts.canStoreFullImage = fullImageOf(body.CanStoreFullImage);
  }
}

function updateColumnLabels(body, facts, merge) {
  if (body.DisplayName !== undefined) facts.labels = mergeLabels(facts.labels, labelMap(body.DisplayName), merge);
  if (body.Description !== undefined)
    facts.descriptionLabels = mergeLabels(facts.descriptionLabels, labelMap(body.Description), merge);
}

const PRECISE = new Set(['decimal', 'float', 'money']);
// The reader refuses a property the column's type does not define (live cov3-operations-defs 1797639826792
// r3-def-put-numeric-column-limits.maxlength-on-integer: MaxLength on an integer column).
function unknownColumnProperty(body, property, type = String(body['@odata.type'] ?? '').replace(/^#/, '')) {
  return payloadFault(
    `Microsoft.Crm.CrmException: Invalid property '${property}' was found in entity '${type}'. ---> Microsoft.OData.ODataException: The property '${property}' does not exist on type '${type}'. Make sure to only use property names that are defined by the type.`,
    { position: 'definition', reason: 'unknown-property' },
  );
}

// The DatabaseLength of a changed text column, whatever the PUT says of it (recorded 2026-12-24 on account, three runs).
function followMaxLength(facts) {
  if (facts.type === 'nvarchar' && facts.databaseLength != null) facts.databaseLength = 2 * facts.maxLength;
}

function updateColumnLimits(body, name, field, facts) {
  if (body.RequiredLevel !== undefined) facts.requiredLevel = requiredLevelOf(body.RequiredLevel);
  if (body.MaxLength !== undefined) {
    if (!TEXT.has(field.dataverseType)) throw unknownColumnProperty(body, 'MaxLength');
    facts.maxLength = checkMaxLength(name, field.dataverseType, body.MaxLength);
    followMaxLength(facts);
  }
  if (body.MinValue !== undefined || body.MaxValue !== undefined) {
    if (!NUMERIC.has(field.dataverseType)) throw fail(`MinValue and MaxValue apply to numeric columns, not ${name}.`);
    if (body.MinValue !== undefined) facts.minValue = body.MinValue;
    if (body.MaxValue !== undefined) facts.maxValue = body.MaxValue;
  }
  // A PUT sets the Precision it names (live cov3-operations-defs 1797639826792 r3-def-put-numeric-column-limits.decimal.read).
  if (body.Precision !== undefined && PRECISE.has(field.dataverseType)) facts.precision = body.Precision;
}

// A PUT changes the Format of a date and an integer column and a date column's behaviour, in either direction (live
// cov8-operations 1797663719365 r8-column-put-datetime-behavior-and-format: DateOnly, back to UserLocal, TimeZoneIndependent,
// integer Duration); a memo column keeps its Format (.memo.after).
function updateColumnFormat(body, name, field, facts) {
  if (body.FormatName !== undefined) {
    if (field.dataverseType !== 'nvarchar') throw fail(`FormatName applies to text columns, not ${name}.`);
    facts.format = String(body.FormatName?.Value ?? body.FormatName).toLowerCase();
  }
  if (['datetime', 'int'].includes(field.dataverseType) && typeof body.Format === 'string')
    facts.format = body.Format.toLowerCase();
  const behavior = body.DateTimeBehavior?.Value ?? body.DateTimeBehavior;
  if (field.dataverseType === 'datetime' && typeof behavior === 'string') field.dateTimeBehavior = behavior;
}

function deleteColumn(c, key, attributeId) {
  const { logical, mapping } = anyTable(c.api, key);
  const name = columnNamed(c.api, logical, mapping, attributeId);
  assertNotManaged(c.api, 'attribute', logical, name, `${logical}.${name}`);
  // A lookup goes with its relationship (live cov2-operations-defs 1797636574826 def-delete-column-refusals.lookup: 204,
  // and the relationship is gone for cleanup.relationship.ac), a customer column with both (recorded 2026-12-23, once).
  // Assumed: a lookup to other tables goes with all of them too.
  const owners = lookupOwnersOf(mapping, name);
  for (const owner of owners) deleteRelationship(c.api, `SchemaName='${owner}'`);
  if (owners.length) return { status: 204 };
  const facts = customColumnOf(c.api, logical, mapping, name).columnMetadata;
  if (facts.isPrimaryName) throw fail('The primary name column cannot be deleted.');
  // The keys that use the column depend on it (live cov2-operations-defs def-delete-column-refusals.key-column).
  const keys = (mapping.alternateKeys ?? []).filter((k) => k.attributes.includes(name));
  if (keys.length)
    throw fail(
      `The Attribute(${ids(c.api).metadataId('attribute', logical, name)}) component cannot be deleted because it is referenced by ${keys.length} other components. For a list of referenced components, use the RetrieveDependenciesForDeleteRequest.`,
      400,
      'InvalidRequest',
      '0x8004f01f',
    );
  dropColumn(c.api, logical, name);
  return { status: 204 };
}

// Removes a column (and a file column's _name companion), its bucket entries and row values, with no guard. An alternate key
// that names the column goes with it. The caller has checked the column may go.
export function dropColumn(api, logical, name) {
  const mapping = api.store.state.mappings[logical];
  const facts = mapping.fields?.[name]?.columnMetadata ?? {};
  const bucket = customBucket(api.store.state, logical);
  const removed = [name, ...(facts.type === 'file' ? [`${name}_name`] : [])];
  if (mapping.alternateKeys) mapping.alternateKeys = mapping.alternateKeys.filter((k) => !k.attributes.includes(name));
  if (mapping.recordDefaults && Object.hasOwn(mapping.recordDefaults, name)) {
    mapping.recordDefaults = { ...mapping.recordDefaults };
    delete mapping.recordDefaults[name];
  }
  for (const column of removed) {
    delete mapping.fields[column];
    delete bucket[column];
    for (const row of api.store.state.tables?.[logical] ?? []) delete row[column];
  }
  delete mapping.dataverseMetadata?.attributes?.[name];
  delete api.store.state.dataverse?.tableFacts?.[logical]?.columnNumbers?.[name];
  keepColumnFacts(api.store.state, logical);
  logMetadataChange(api, 'delete', 'attribute', logical, name);
}

export function createKey(c, key, body) {
  const { api } = c;
  const { logical, mapping } = userTable(api, key);
  if (isElastic(mapping)) assertElasticKey();
  const schemaName = requireText(body.SchemaName, 'SchemaName');
  if (!SCHEMA_NAME.test(schemaName)) throw schemaNameError(schemaName, 'EntityKey');
  const name = schemaName.toLowerCase();
  const keys = mapping.alternateKeys ?? [];
  if (keys.length >= MAX_KEYS) throw fail(`A table can have at most ${MAX_KEYS} alternate keys.`);
  // Live cov2-operations-defs def-create-key-on-unsupported-column.duplicate-name.
  if (keys.some((k) => k.name === name))
    throw fail(
      `An entity key with the name ${name} already exists on entity ${logical}.`,
      400,
      'InvalidRequest',
      '0x80060893',
    );
  const attributes = Array.isArray(body.KeyAttributes) ? body.KeyAttributes.map((a) => String(a).toLowerCase()) : [];
  // Live cov4-operations 1797644103755 r4-key-size-and-unknown-column .no-columns and .unknown-column.
  if (!attributes.length)
    throw fail('The attributes must be defined for creating an EntityKey', 400, 'InvalidRequest', '0x80040203');
  if (attributes.length > MAX_KEY_COLUMNS) throw fail(`A key needs 1 to ${MAX_KEY_COLUMNS} columns.`);
  const unknown = attributes.filter((attribute) => !mapping.fields[attribute]);
  if (unknown.length)
    throw fail(`Attribute(s) ${unknown.join(',')} not found for the Entity`, 400, 'InvalidRequest', '0x80040203');
  for (const attribute of attributes) {
    const field = mapping.fields[attribute];
    // Live cov2-operations-defs 1797636574826 def-create-key-on-unsupported-column (a memo column).
    if (!KEY_TYPES.has(field.dataverseType))
      throw fail(
        `Attribute - Name : ${attribute}, Id : ${ids(api).metadataId('attribute', logical, attribute)} is invalid. Attributes defined for EntityKey must be of type Decimal, Integer, String, Lookup, DateTime, Picklist, or UniqueIdentifier.`,
        400,
        'InvalidRequest',
        '0x80040203',
      );
  }
  const bytes = attributes.reduce(
    (sum, attribute) => sum + KEY_BYTES[mapping.fields[attribute].dataverseType](mapping.fields[attribute]),
    0,
  );
  if (bytes > MAX_KEY_BYTES)
    throw fail(
      `Index size exceeded the size limit of ${MAX_KEY_BYTES} bytes. The key is too large. Try removing some columns or making the strings in string columns shorter.`,
      400,
      'InvalidRequest',
      '0x80060895',
    );
  // A new key is Pending until its index job (activateKey) has validated the data. The newest key is listed first (live
  // cov5-operations 1797647698206 r5-key-size-boundary.status and cov6-operations 1797653526063 r6-key-index-job-read.status1).
  mapping.alternateKeys = [
    { name, schemaName, attributes, labels: labelMap(body.DisplayName) ?? {}, indexStatus: 'Pending' },
    ...keys,
  ];
  logMetadataChange(api, 'change', 'entity', logical);
  const keyId = ids(api).metadataId('key', logical, name);
  return createdDefinition(c, `${writtenTable(c, logical)}/Keys(${keyId})`);
}

function deleteKey(c, key, keyId) {
  const { api } = c;
  // A key below a table named by LogicalName that is not there fails in the service (live cov12-operations 1797711799942
  // cleanup.key and cleanup.key.retry, after the table was deleted: 500 0x0 twice).
  if (LOGICAL_KEY.test(String(key ?? '').trim()) && !api.store.state.mappings[tableNameOf(api, key)])
    throw new DataError('Object reference not set to an instance of an object.', 500, 'InternalError', {
      innerCode: '0x0',
      httpStatus: 500,
    });
  const { logical, mapping } = userTable(api, key);
  const keys = mapping.alternateKeys ?? [];
  // By MetadataId or LogicalName='x' (MetadataId=x names x: metadataIdAsName).
  const keyText = metadataIdAsName(keyId, 'LogicalName');
  const named = LOGICAL_KEY.exec(keyText)?.[1].toLowerCase();
  const found = keys.find((k) =>
    named ? k.name.toLowerCase() === named : guidOf(ids(api).metadataId('key', logical, k.name)) === guidOf(keyText),
  );
  // A key that is not there, by name or by id (live cov2-operations-defs cleanup.key.pqwp_memokey, cov12-operations
  // 1797711799942 r12-delete-definitions-by-absent-metadataid.key.bare and .named).
  if (!found) throw keyNotFound(`EntityKey with key '${keyText}' could not be found.`);
  assertNotManaged(api, 'key', logical, found.name, `${logical}.${found.name}`);
  if (found.builtIn) throw fail(`${found.name} is the built-in key of an elastic table and cannot be deleted.`);
  mapping.alternateKeys = keys.filter((k) => k !== found);
  leaveSolutions(api, [{ kind: 'key', logical, name: found.name }]);
  logMetadataChange(api, 'change', 'entity', logical);
  return { status: 204 };
}

// The duplicate non-empty value tuples of a key's columns, compared with the collation equality of the record pipeline.
function keyDuplicates(api, logical, key) {
  const seen = new Map();
  const duplicates = [];
  const keyOf = alternateKeyOf(
    key.attributes,
    api.store.state.settings?.collation,
    alternateKeyKinds(api.store.state.mappings[logical], key.attributes),
  );
  for (const row of api.store.state.tables?.[logical] ?? []) {
    const values = alternateKeyValues(row, key.attributes);
    const tuple = keyOf(row);
    if (tuple === null) continue;
    // The first row's values name the duplicate tuple.
    if (!seen.has(tuple)) seen.set(tuple, values);
    else if (seen.get(tuple) !== true) {
      duplicates.push(seen.get(tuple));
      seen.set(tuple, true);
    }
  }
  return duplicates;
}

// A failed index job's texts and code (live cov6-operations 1797653526063 r6-key-index-job-read.failed: errorcode
// -2147204784, the SQL fault as message and this friendly message). Assumed: several columns are listed comma-separated.
function indexFailure(logical, key) {
  const columns = key.attributes.map((attribute) => `'${attribute}'`).join(', ');
  const error = fail(
    `Index creation failed for Entity Key '${key.schemaName ?? key.name}' on Entity '${logical}' due to duplicate key records found in the database for the selected columns: ${columns}.`,
    400,
    'InvalidRequest',
    '0x80044150',
  );
  error.jobMessage =
    'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]:  Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 1505';
  return error;
}
// The index job is named after the key and the table's display name (live cov6-operations 1797653526063
// r6-key-index-job-read.failed and .active).
const tableDisplayName = (api, logical) =>
  api.store.state.mappings[logical]?.dataverseMetadata?.labels?.DisplayName?.[DEFAULT_LCID] ?? logical;

/**
 * The index job of an alternate key: the key is
 * Pending, then a system job named "Create index for {key} for entity {table display name}" checks the rows. Unique values make the key Active;
 * duplicate values make it Failed and fail the job with the duplicate tuples, and ReactivateEntityKey runs the job again once
 * the data is fixed. A key that is not Active neither resolves a key segment nor enforces uniqueness. Returns the job id.
 */
export async function activateKey(api, logical, keyName, callerId = null) {
  const keyOf = () => (api.store.state.mappings[logical]?.alternateKeys ?? []).find((k) => k.name === keyName);
  const write = (fn) => api.change(() => api.store.transact(fn));
  const key = keyOf();
  if (!key) return null;
  await write(() => {
    const k = keyOf();
    if (k) k.indexStatus = 'Pending';
  });
  const evaluate = async () => {
    let duplicates = [];
    await write(() => {
      const k = keyOf();
      if (!k) return;
      duplicates = keyDuplicates(api, logical, k);
      k.indexStatus = duplicates.length ? 'Failed' : 'Active';
      if (!duplicates.length && k.deactivated) k.deactivated = false;
      keepKeyFacts(api.store.state, logical, k);
    });
    if (duplicates.length) throw indexFailure(logical, key);
    return null;
  };
  if (typeof api.systemJob !== 'function') {
    await evaluate().catch(() => {}); // no job host: the status alone records the outcome
    return null;
  }
  // operationtype 63 (live cov6-operations 1797653526063 r6-key-index-job-read).
  const jobId = await api.systemJob(
    {
      name: `Create index for ${key.schemaName ?? key.name} for entity ${tableDisplayName(api, logical)}`,
      operationtype: 63,
      callerId,
    },
    evaluate,
  );
  await write(() => {
    const k = keyOf();
    if (!k) return;
    k.asyncJob = jobId;
    keepKeyFacts(api.store.state, logical, k);
  });
  return jobId;
}

// An app that a request created is hidden from plain reads and in no export before it is published
// (solution-record-export.mjs isPublishedApp).
function publishApps(api, xml) {
  const named =
    xml === null ? null : new Set(descendants(parseSolutionXml(xml), 'appmodule').map((node) => idText(node.text)));
  const apps = (api.store.state.tables.appmodule ?? []).filter((row) =>
    named ? named.has(idText(row.appmoduleid)) : !row.publishedon || row.componentstate === 1,
  );
  if (!apps.length) return;
  if (named) apps.forEach((app) => assertPublishable(api.store.state.tables, app));
  const at = new Date(api.clock?.() ?? Date.now()).toISOString();
  for (const row of apps) Object.assign(row, { publishedon: at, componentstate: 0 });
}
const idText = (value) => lower(value).replace(/[{}\s]/g, '');
// PublishXml of a new app that has no site map among its components (type 62) is refused (recorded 2026-12-24, two runs).
function assertPublishable({ appmodulecomponent = [] }, app) {
  const unique = idText(app.appmoduleidunique ?? app.appmoduleid);
  const isSiteMap = (row) => Number(row.componenttype) === 62 && idText(row.appmoduleidunique) === unique;
  if (app.componentstate === 1 && !appmodulecomponent.some(isSiteMap))
    throw fail('We can’t publish the app because it has validation errors.', 400, 'InvalidRequest', '0x80050114');
}
function publish(c) {
  if (c.method !== 'POST') throw fail(`${c.method} is not supported for ${c.route.name}.`, 405, 'MethodNotAllowed');
  if (c.route.name === 'PublishXml' && typeof c.body?.ParameterXml !== 'string')
    throw fail('ParameterXml is required.');
  const xml = c.route.name === 'PublishXml' ? c.body.ParameterXml : null;
  publishApps(c.api, xml);
  publishChanges(c.api.store, xml);
  return { status: 204 };
}

// Privilege for a write: table writes need prv*Entity, column and key writes prv*Attribute (a guess for keys).
const privilegeFor = (method, segment) => {
  if (!VERB[method]) return null;
  const target = segment ? 'Attribute' : 'Entity';
  return `prv${VERB[method]}${target}`;
};

/**
 * Seeded alternate keys (Solution sources, state, presets and packs: a key without indexStatus) over rows that already hold
 * duplicate values never become Active: the key is Failed, as its index job would end, and ALTERNATE_KEY_DUPLICATES names the
 * duplicate values. Unique seeded keys stay as they are (Active). Runs inside a store transaction at install and reseed.
 */
export function failDuplicateSeededKeys(api, diagnostic = () => {}, include = () => true) {
  for (const [logical, mapping] of Object.entries(api.store.state.mappings ?? {})) {
    for (const key of mapping.alternateKeys ?? []) {
      if (key.indexStatus !== undefined || key.builtIn || !(key.attributes ?? []).length || !include(logical, key))
        continue;
      const duplicates = keyDuplicates(api, logical, key);
      if (!duplicates.length) continue;
      key.indexStatus = 'Failed';
      diagnostic({
        code: 'ALTERNATE_KEY_DUPLICATES',
        severity: 'warning',
        entity: logical,
        key: key.name,
        attributes: [...key.attributes],
        duplicates: duplicates.slice(0, 20),
        message: `Alternate key ${key.name} of ${logical} is Failed: ${duplicates.length} value tuple(s) of ${key.attributes.join(', ')} repeat. Fix the rows and call ReactivateEntityKey.`,
      });
    }
  }
}

// Reapplying a Solution replaces imported key declarations, including their activation status. The
// organization is already installed on sibling startup and source reload. Check any newly seeded rows
// as at install. Otherwise visit only a key that is new and a failed one whose status was lost during composition.
export function recheckSeededKeys(state, previous) {
  const prior = new Set(previous.provenance?.datasetSlices);
  const added = state.provenance?.datasetSlices?.some((id) => !prior.has(id));
  const diagnostics = [];
  failDuplicateSeededKeys(
    { store: { state } },
    (entry) => diagnostics.push(entry),
    (logical, key) => {
      const old = previous.mappings[logical]?.alternateKeys?.find(({ name }) => name === key.name);
      return added || !old || old.indexStatus === 'Failed';
    },
  );
  return diagnostics;
}

// A table stored before its status columns were kept with it gets them when the organization starts.
function addMissingStateColumns(store) {
  for (const mapping of Object.values(store.state.mappings ?? {}))
    if (
      mapping.dataverseMetadata?.createdByMetadataApi === true &&
      mapping.dataverseMetadata.schemaName && // an intersect table has none, and no status
      !isElastic(mapping) &&
      !mapping.fields?.statecode
    )
      addStateColumns(mapping);
}

export async function install(api) {
  api.addRoute(
    (pathname, method) => method !== 'GET' && WRITE_PATH.test(pathname),
    (c) => handleMetadataWrite({ ...c, api }),
  );
  if (api.store)
    await api.store.transact(() => {
      addMissingStateColumns(api.store);
      failDuplicateSeededKeys(api, api.diagnostic);
    });
}

// Runs on every reseed (/_sim/ reset, state import) inside the change queue: the store only, never api.change.
// The custom columns are kept in state.dataverse.customColumns; a reset mapping gets them back from there, and its managed
// flags from the layer stacks.
export function reset(api) {
  return api.store.transact(() => {
    reapplyCustomColumns(api.store);
    addMissingStateColumns(api.store);
    projectManagedFlags(api);
    failDuplicateSeededKeys(api, api.diagnostic);
  });
}

/** The managed flags of an imported mapping, from the layer stacks. The columns this API created are back with the import. */
export function seedMappings(api) {
  if (Object.keys(api.store.state.dataverse?.managedLayers ?? {}).length) projectManagedFlags(api);
}

/** PublishXml and PublishAllXml (route.kind 'function'), in the caller's transaction: a plug-in's SDK Execute calls it too. */
export function handleMetadataPublish(c) {
  const { api, method, route } = c;
  if (!PUBLISH.has(route.name)) throw fail(`${route.name} is not a metadata action.`, 404, 'NotFound');
  if (method === 'POST') requireMetadataPrivilege(api, c, 'prvWriteEntity', route.name); // assumed: publishing needs the customizer write privilege
  return publish(c);
}

function dispatchTableWrite(c, api, method, segment, key, body, write) {
  if (segment || (!key && method !== 'POST')) return { matched: false };
  if (method === 'POST' && !key) return { matched: true, result: write(() => createTable(c, body)) };
  if (method === 'PUT' && key)
    return {
      matched: true,
      result: write(() => {
        const logical = tableNameOf(api, key);
        assertCustomizable(api, 'entity', logical, null, logical);
        return updateTable(c, key, body);
      }),
    };
  if (method === 'DELETE' && key) return { matched: true, result: write(() => deleteTable(c, key)) };
  return { matched: false };
}

function dispatchAttributeWrite(c, method, segment, key, segmentKey, body, write) {
  if (segment !== 'Attributes' || !key) return { matched: false };
  if (method === 'POST' && !segmentKey) return { matched: true, result: write(() => createColumn(c, key, body)) };
  if (method === 'PUT' && segmentKey)
    return { matched: true, result: write(() => updateColumn(c, key, segmentKey, body)) };
  if (method === 'DELETE' && segmentKey)
    return { matched: true, result: write(() => deleteColumn(c, key, segmentKey)) };
  return { matched: false };
}

function dispatchSimpleMetadataWrite(c, api, method, segment, key, { segmentKey, body, write }) {
  const table = dispatchTableWrite(c, api, method, segment, key, body, write);
  if (table.matched) return table;
  const attribute = dispatchAttributeWrite(c, method, segment, key, segmentKey, body, write);
  if (attribute.matched) return attribute;
  if (segment === 'Keys' && key && segmentKey && method === 'DELETE')
    return { matched: true, result: write(() => deleteKey(c, key, segmentKey)) };
  return { matched: false };
}

/** Dispatches one metadata write. The privilege is checked first; each change then runs in one store transaction. */
export async function handleMetadataWrite(c) {
  const { api, method, route } = c;
  if (route.kind === 'function') return api.change(() => api.store.transact(() => handleMetadataPublish(c)));
  if (route.set !== 'EntityDefinitions') throw fail(`${route.set} is not a metadata resource.`, 404, 'NotFound');
  if (c.body !== undefined && (typeof c.body !== 'object' || c.body === null || Array.isArray(c.body)))
    throw fail('The request body must be a JSON object.');
  const body = c.body ?? {};
  const { segment, key, segmentKey } = route;
  const privilege = privilegeFor(method, segment);
  if (privilege) requireMetadataPrivilege(api, c, privilege, 'EntityDefinitions');
  // Every write first re-applies the custom columns, so a mapping reset by a Solution reload gets them back.
  const write = (fn) =>
    api.change(() =>
      api.store.transact(() => {
        reapplyCustomColumns(api.store);
        return withSolutionMembership(api, solutionHeadersOf(c), fn, { updates: method === 'PUT' });
      }),
    );
  const dispatched = dispatchSimpleMetadataWrite(c, api, method, segment, key, { segmentKey, body, write });
  if (dispatched.matched) return echoedDefinition(c, await dispatched.result);

  if (segment === 'Keys' && key && !segmentKey && method === 'POST') {
    const result = await write(() => createKey(c, key, body));
    await activateKey(api, tableNameOf(api, key), lower(body.SchemaName).trim(), c.caller?.systemuserid ?? null);
    return result;
  }
  // A relationship is created at the service root, not below a table (live open54 relationship.table).
  if (method === 'POST' && key && !segmentKey && /^(?:OneToMany|ManyToOne|ManyToMany)Relationships$/.test(segment))
    throw new DataError(
      'Post on Navigation Property is only supported on Contained Entities.',
      405,
      'MethodNotAllowed',
      { innerCode: '0x80060888', httpStatus: 405, allow: 'GET,OPTIONS,GET,HEAD,POST' },
    );
  // PATCH on a table is refused by the metadata service, on a column by the router (live cov-operations-defs def-patch-*).
  if (method === 'PATCH' && key && !segment)
    throw new DataError('Operation not supported on EntityMetadata', 405, 'MethodNotAllowed', {
      innerCode: '0x80060888',
      httpStatus: 405,
      allow: 'GET,PUT,DELETE,OPTIONS,GET,HEAD,POST',
    });
  assertRouterVerbs(method, key, segment, segmentKey);
  assertKeyVerbs(method, key, segment, segmentKey);
  const segmentPath = segment ? '/' + segment : '';
  throw fail(`${method} is not supported for ${route.set}${segmentPath}.`, 405, 'MethodNotAllowed'); // other verbs are a guess
}

// Verbs the Web API router has no route for (live cov-operations-defs def-patch-column, cov12-operations 1797711799942
// r12-definition-other-verbs-guess .put-collection, .post-keyed-column and .patch-keyed-key): a PUT or PATCH of the table
// set and a PATCH of a column or key answer the router's text; a POST to one column or key names its path template.
const unsupportedVerb = (method) =>
  new DataError(`The requested resource does not support http method '${method}'.`, 405, 'MethodNotAllowed', {
    innerCode: '',
    httpStatus: 405,
    allow: 'POST,OPTIONS,GET,HEAD,POST',
  });
function assertRouterVerbs(method, key, segment, segmentKey) {
  const member = Boolean(key && segmentKey) && (segment === 'Attributes' || segment === 'Keys');
  if ((!key && (method === 'PUT' || method === 'PATCH')) || (member && method === 'PATCH'))
    throw unsupportedVerb(method);
  if (member && method === 'POST')
    throw new DataError(
      'Unmapped Request found, PathTemplate:~/entityset/key/navigation/key, HttpVerb:POST',
      405,
      'MethodNotAllowed',
      { innerCode: '0x80060888', httpStatus: 405, allow: 'GET,PUT,DELETE,OPTIONS,GET,HEAD,POST' },
    );
}

// Verbs the service routes nowhere: a key PUT, a POST on a table and a DELETE of the key list (live cov3-operations-defs

// 1797639826792 r3-def-other-verbs and its .post-table and .delete-keys steps).
function assertKeyVerbs(method, key, segment, segmentKey) {
  if (method === 'PUT' && key && segment === 'Keys' && segmentKey)
    throw new DataError('Request not supported UpdateEntityKey#api/data', 405, 'MethodNotAllowed', {
      innerCode: '0x80040315',
      httpStatus: 405,
    });
  if (method === 'POST' && key && !segment)
    throw new DataError(
      'Unmapped Request found, PathTemplate:~/entityset/key, HttpVerb:POST',
      405,
      'MethodNotAllowed',
      {
        innerCode: '0x80060888',
        httpStatus: 405,
        allow: 'GET,PUT,PATCH,DELETE,OPTIONS,GET,HEAD,POST',
      },
    );
  if (method === 'DELETE' && key && segment === 'Keys' && !segmentKey)
    throw new DataError("The requested resource does not support http method 'DELETE'.", 405, 'MethodNotAllowed', {
      innerCode: '',
      httpStatus: 405,
      allow: 'POST,OPTIONS,GET,HEAD,POST',
    });
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-metadata-tables',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'Table, column and key metadata writes over the Web API with their privileges; an unsupported column type answers 501.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
