// Platform AttributeMetadata (Microsoft.Xrm.Sdk.Metadata.*AttributeMetadata, DataContract JSON)
// built from the exported column facts (solution-schema `columnMetadata`). The native grid
// services echo it on every record attribute. Values the platform generates per environment
// (MetadataId, ColumnNumber, CreatedOn/ModifiedOn of the definition) are not in an export and
// are emitted as null.

// dataverseType -> [AttributeType value, AttributeTypeName display name, @odata.type stem]. The AttributeTypeCode name
// (ATTRIBUTE_TYPE_NAMES) and the Web API metadata names derive from this one table.
const TYPES = {
  bit: [0, 'BooleanType', 'Boolean'],
  boolean: [0, 'BooleanType', 'Boolean'],
  customer: [1, 'CustomerType', 'Lookup'],
  datetime: [2, 'DateTimeType', 'DateTime'],
  decimal: [3, 'DecimalType', 'Decimal'],
  float: [4, 'DoubleType', 'Double'],
  double: [4, 'DoubleType', 'Double'],
  int: [5, 'IntegerType', 'Integer'],
  integer: [5, 'IntegerType', 'Integer'],
  lookup: [6, 'LookupType', 'Lookup'],
  memo: [7, 'MemoType', 'Memo'],
  ntext: [7, 'MemoType', 'Memo'],
  money: [8, 'MoneyType', 'Money'],
  owner: [9, 'OwnerType', 'Lookup'],
  partylist: [10, 'PartyListType', 'Lookup'],
  picklist: [11, 'PicklistType', 'Picklist'],
  state: [12, 'StateType', 'State'],
  status: [13, 'StatusType', 'Status'],
  nvarchar: [14, 'StringType', 'String'],
  string: [14, 'StringType', 'String'],
  primarykey: [15, 'UniqueidentifierType', 'UniqueIdentifier'],
  uniqueidentifier: [15, 'UniqueidentifierType', 'UniqueIdentifier'],
  // File, image and virtual columns report the Virtual code; they have no column facts of their own.
  file: [17, 'FileType', 'File'],
  image: [17, 'ImageType', 'Image'],
  virtual: [17, 'VirtualType', ''],
  multiselectpicklist: [17, 'MultiSelectPicklistType', 'MultiSelectPicklist'],
  bigint: [18, 'BigIntType', 'BigInt'],
  managedproperty: [19, 'ManagedPropertyType', 'ManagedProperty'],
  entityname: [20, 'EntityNameType', 'EntityName'],
};
// Display names whose AttributeTypeCode is Virtual: AttributeTypeCode has no member for them.
const VIRTUAL_DISPLAY_NAMES = new Set(['MultiSelectPicklistType', 'FileType', 'ImageType', 'VirtualType']);
/** The internal type's row in TYPES; unknown types are strings. */
function typeRow(dataverseType) {
  return TYPES[String(dataverseType ?? 'nvarchar').toLowerCase()] ?? TYPES.nvarchar;
}
/** The AttributeType value (the AttributeTypeCode number) of an internal type; unknown types are strings (14). */
export function attributeTypeNumber(dataverseType) {
  return typeRow(dataverseType)[0];
}
/** AttributeTypeDisplayName of an internal type (the metadata property AttributeTypeName); unknown types are strings. */
export function attributeTypeDisplayName(dataverseType) {
  return typeRow(dataverseType)[1];
}
/**
 * The AttributeTypeCode name of a display name: the name without its Type suffix, or Virtual for the display names
 * in VIRTUAL_DISPLAY_NAMES.
 */
export function attributeTypeCodeName(displayName) {
  if (displayName == null) return null;
  if (VIRTUAL_DISPLAY_NAMES.has(displayName)) return 'Virtual';
  return displayName.replace(/Type$/, '');
}
/** The names of every internal type, by dataverseType: [AttributeTypeCode name, @odata.type stem, AttributeTypeName]. */
export const ATTRIBUTE_TYPE_NAMES = Object.fromEntries(
  Object.entries(TYPES).map(([type, [, displayName, stem]]) => [
    type,
    [attributeTypeCodeName(displayName), stem, displayName],
  ]),
);
/** The Liquid attribute_type of an internal type: the AttributeTypeCode name of its display name. */
export function attributeTypeCode(dataverseType) {
  return dataverseType == null ? null : attributeTypeCodeName(attributeTypeDisplayName(dataverseType));
}
const REQUIRED = { none: 0, systemrequired: 1, applicationrequired: 2, required: 2, recommended: 3 };
const IME = { auto: 0, inactive: 1, active: 2, disabled: 3 };
// StringFormat values; json/richtext follow the enum order (a guess).
const STRING_FORMATS = [
  'email',
  'text',
  'textarea',
  'url',
  'tickersymbol',
  'phoneticguide',
  'versionnumber',
  'phone',
  'json',
  'richtext',
];
const FORMAT_NAMES = {
  email: 'Email',
  text: 'Text',
  textarea: 'TextArea',
  url: 'Url',
  tickersymbol: 'TickerSymbol',
  phoneticguide: 'PhoneticGuide',
  versionnumber: 'VersionNumber',
  phone: 'Phone',
  json: 'Json',
  richtext: 'RichText',
};
const INTEGER_FORMATS = { none: 0, duration: 1, timezone: 2, language: 3, locale: 4 };
const OPTION_SET_TYPES = { picklist: 0, state: 1, status: 2, bit: 3, boolean: 3 };
// Column types that can be calculated (FormulaDefinition/SourceTypeMask, SourceType); others report SourceType null.
const CALCULABLE = new Set([
  'nvarchar',
  'string',
  'int',
  'integer',
  'decimal',
  'float',
  'double',
  'money',
  'datetime',
  'bit',
  'boolean',
  'picklist',
  'multiselectpicklist',
]);

const label = (text, lcid, system = false) => ({
  Label: text,
  LanguageCode: Number(lcid),
  IsManaged: system,
  MetadataId: null,
  HasChanged: null,
  ExtensionData: {},
});
function labelSet(labels, lcid = 1033, system = false) {
  const entries = Object.entries(labels ?? {}).filter(([code]) => /^\d+$/.test(code));
  const user = entries.find(([code]) => Number(code) === lcid) ?? entries[0];
  return {
    LocalizedLabels: entries.map(([code, text]) => label(text, code, system)),
    UserLocalizedLabel: user ? label(user[1], user[0], system) : null,
    ExtensionData: {},
  };
}
const managed = (value, canBeChanged, name) => ({
  Value: value,
  CanBeChanged: canBeChanged,
  ManagedPropertyLogicalName: name,
  ExtensionData: {},
});
const flag = (mask, name) => new RegExp(String.raw`(?:^|\|)${name}(?:\||$)`, 'i').test(mask ?? '');

function option(o, extra, { externalValue }, lcid, system = false) {
  return {
    ...extra,
    Value: o.value,
    Label: labelSet(o.labels, lcid, system),
    Description: labelSet(o.descriptionLabels, lcid, system),
    Color: o.color ?? null,
    IsManaged: system,
    ExternalValue: externalValue === null ? null : (o.externalValue ?? ''),
    ParentValues: o.parentValues ?? null,
    Tag: null,
    ...(o.isHidden === undefined ? {} : { IsHidden: o.isHidden }),
    MetadataId: null,
    HasChanged: null,
    ExtensionData: {},
  };
}

function optionSetMetadata(set, type, custom, lcid, system = false) {
  let defaultKind = 'picklist';
  if (type === 'bit') defaultKind = 'bit';
  else if (type === 'state' || type === 'status') defaultKind = type;
  const kind = set.type ?? defaultKind;
  const base = {
    Description: labelSet(set.descriptionLabels, lcid, system),
    DisplayName: labelSet(set.displayLabels, lcid, system),
    IsCustomOptionSet: custom,
    IsGlobal: Boolean(set.isGlobal),
    IsManaged: system,
    IsCustomizable: managed(set.isCustomizable ?? true, !system, 'iscustomizable'),
    Name: set.name ?? null,
    ExternalTypeName: null,
    OptionSetType: OPTION_SET_TYPES[kind] ?? 0,
    IntroducedVersion: set.introducedVersion ?? null,
    MetadataId: null,
    HasChanged: null,
    ExtensionData: {},
  };
  if (kind === 'bit') {
    const of = (value) => (set.options ?? []).find((o) => o.value === value);
    return {
      TrueOption: of(1) ? option(of(1), {}, {}, lcid, system) : null,
      FalseOption: of(0) ? option(of(0), {}, {}, lcid, system) : null,
      ...base,
    };
  }
  let options;
  if (kind === 'state') {
    options = (set.states ?? []).map((o) =>
      option(
        o,
        { DefaultStatus: o.defaultStatus ?? null, InvariantName: o.invariantName ?? null },
        { externalValue: null },
        lcid,
        system,
      ),
    );
  } else if (kind === 'status') {
    options = (set.statuses ?? []).map((o) =>
      option(o, { State: o.state ?? null, TransitionData: null }, { externalValue: null }, lcid, system),
    );
  } else {
    options = (set.options ?? []).map((o) => option(o, {}, {}, lcid, system));
  }
  return { Options: options, ParentOptionSetName: null, ...base };
}

function stringAttributeMetadata(metadata, facts, formula, ime, format) {
  const name = FORMAT_NAMES[format] ?? 'Text';
  return Object.assign(
    metadata,
    {
      Format: Math.max(0, STRING_FORMATS.indexOf(name.toLowerCase())),
      FormatName: { Value: name, ExtensionData: {} },
      ImeMode: ime,
      MaxLength: facts.maxLength ?? null,
      YomiOf: null,
      IsLocalizable: facts.isLocalizable ?? false,
      DatabaseLength: facts.databaseLength ?? null,
    },
    formula,
  );
}

function memoAttributeMetadata(metadata, facts, ime, format) {
  const name = FORMAT_NAMES[format] ?? 'TextArea';
  return Object.assign(metadata, {
    Format: Math.max(0, STRING_FORMATS.indexOf(name.toLowerCase())),
    FormatName: { Value: name, ExtensionData: {} },
    ImeMode: ime,
    MaxLength: facts.maxLength ?? null,
    IsLocalizable: facts.isLocalizable ?? false,
  });
}

function integerAttributeMetadata(metadata, formula, format, range) {
  return Object.assign(metadata, { Format: INTEGER_FORMATS[format] ?? 0, ...range }, formula);
}

function decimalAttributeMetadata(metadata, facts, formula, ime, range) {
  return Object.assign(metadata, { ...range, Precision: facts.precision ?? null, ImeMode: ime }, formula);
}

function moneyAttributeMetadata(metadata, facts, formula, ime, range) {
  return Object.assign(
    metadata,
    {
      ImeMode: ime,
      ...range,
      Precision: facts.precision ?? null,
      PrecisionSource: facts.precisionSource ?? null,
      CalculationOf: null,
      IsBaseCurrency: false,
    },
    formula,
  );
}

function dateAttributeMetadata(metadata, field, facts, formula, ime, format) {
  return Object.assign(
    metadata,
    {
      Format: /^date(only)?$/.test(format) ? 0 : 1,
      ImeMode: ime,
      DateTimeBehavior: { Value: field.dateTimeBehavior ?? 'UserLocal', ExtensionData: {} },
      // The managed property name is a guess; shared with dataverse-soap-contracts.mjs.
      CanChangeDateTimeBehavior: managed(
        facts.canChangeDateTimeBehavior ?? true,
        facts.canChangeDateTimeBehavior ?? true,
        'canmodifybehavior',
      ),
    },
    formula,
  );
}

function lookupAttributeMetadata(metadata, field) {
  return Object.assign(metadata, { Targets: field.targets ?? [], Format: 0 });
}

function booleanAttributeMetadata(metadata, facts, formula, custom, lcid, system) {
  const set = facts.optionSet ?? {};
  return Object.assign(
    metadata,
    {
      DefaultValue: facts.appDefaultValue === '1',
      OptionSet: optionSetMetadata(set, 'bit', custom || facts.customTable, lcid, system),
    },
    formula,
  );
}

// A DefaultFormValue a PUT set reads back as stored, its null as -1 (dataverse-metadata-tables.mjs updateColumnFacts).
function picklistAttributeMetadata(metadata, facts, formula, custom, lcid, system) {
  const value = Number(facts.appDefaultValue);
  const exported = Number.isInteger(value) && value !== -1 && facts.appDefaultValue !== undefined ? value : null;
  return Object.assign(metadata, formula, {
    ParentPicklistLogicalName: null,
    ChildPicklistLogicalNames: null,
    DefaultFormValue: facts.defaultFormValue ?? exported,

    OptionSet: facts.optionSet
      ? optionSetMetadata(facts.optionSet, 'picklist', custom || facts.customTable, lcid, system)
      : null,
  });
}

function stateAttributeMetadata(metadata, facts, type, custom, lcid, system) {
  return Object.assign(metadata, {
    DefaultFormValue: null,
    OptionSet: facts.optionSet
      ? optionSetMetadata(facts.optionSet, type, custom || facts.customTable, lcid, system)
      : null,
  });
}

// The lookups of standard tables that column security can cover, as recorded on 2026-12-24. The other
// recorded ones cannot be secured: the owner, the users of a change, the currency, and the parents of an account and a contact.
const SECURABLE_STANDARD_LOOKUPS = {
  account: ['preferredsystemuserid', 'primarycontactid', 'slaid'],
  contact: ['preferredsystemuserid'],
  email: ['bcc', 'cc', 'from', 'to'],
  task: ['regardingobjectid'],
};
const LOOKUP_TYPES = new Set(['lookup', 'customer', 'partylist']);
/** Whether column security can cover a lookup column: every custom one, and the recorded ones of the standard tables. */
export const isSecurableLookup = (entity, attribute, type, custom) =>
  LOOKUP_TYPES.has(type) && (custom || SECURABLE_STANDARD_LOOKUPS[entity]?.includes(attribute) === true);

const portalDate = (at) => `/Date(${Date.parse(at)})/`;
/**
 * The AttributeMetadata of a list answer with the number, dates, version and form and grid flags of the column's
 * definition (recorded: contact and custom tables in hosted entity-grid-data answers, dates as /Date(ms)/).
 * columnFacts(table) answers them by column; a host without it leaves them out.
 */
export function withColumnFacts(metadata, columnFacts) {
  const facts = metadata && columnFacts?.(metadata.EntityLogicalName)?.[metadata.LogicalName];
  if (!facts) return metadata;
  const out = { ...metadata, ...facts };
  for (const key of ['CreatedOn', 'ModifiedOn']) if (facts[key]) out[key] = portalDate(facts[key]);
  return out;
}

/**
 * Full AttributeMetadata of one column, or null when the field carries no exported column
 * facts (callers then fall back to their compact shape).
 */
export function attributeMetadata(entity, attribute, field, { primaryName, lcid = 1033 } = {}) {
  const facts = field?.columnMetadata;
  if (!facts) return null;
  const type = String(facts.type ?? field.dataverseType ?? 'nvarchar').toLowerCase();
  const [attributeType, typeName] = TYPES[type] ?? TYPES.nvarchar;
  const mask = facts.displayMask;
  const custom = facts.isCustomField === true;
  // A system column of a system table lives in the platform's managed layer (IsManaged true with
  // managed labels, e.g. contact fullname/statecode); system columns of a table the unmanaged
  // solution created (statecode of a custom table) are unmanaged, like its custom columns.
  const system = !custom && facts.customTable === false;
  const isPrimaryName = attribute === primaryName || facts.isPrimaryName === true;
  const calculable = CALCULABLE.has(type);
  const securable = (custom && !isPrimaryName) || isSecurableLookup(entity, attribute, type, custom);
  const audit = facts.isAuditEnabled ?? false;
  const metadata = {
    AttributeOf: facts.attributeOf ?? null,
    AttributeType: attributeType,
    AttributeTypeName: { Value: typeName, ExtensionData: {} },
    ColumnNumber: null,
    Description: labelSet(facts.descriptionLabels, lcid, system),
    DisplayName: labelSet(facts.labels, lcid, system),
    DeprecatedVersion: null,
    IntroducedVersion: facts.introducedVersion ?? null,
    EntityLogicalName: entity,
    // Exports omit CanModifyAuditSettings; infer the managed audit lock from column kind and auditing state.
    IsAuditEnabled: managed(audit, custom || audit, 'canmodifyauditsettings'),
    IsCustomAttribute: custom,
    IsPrimaryId: type === 'primarykey',
    IsValidODataAttribute: true,
    IsPrimaryName: isPrimaryName,
    IsValidForCreate: facts.validForCreate ?? true,
    IsValidForRead: facts.validForRead ?? true,
    IsValidForUpdate: facts.validForUpdate ?? true,
    CanBeSecuredForRead: securable,
    CanBeSecuredForCreate: securable,
    CanBeSecuredForUpdate: securable,
    IsSecured: facts.isSecured ?? false,
    IsRetrievable: facts.isRetrievable ?? false,
    IsFilterable: facts.isFilterable ?? false,
    IsSearchable: facts.isSearchable ?? false,
    IsManaged: system,
    IsGlobalFilterEnabled: managed(
      facts.isGlobalFilterEnabled ?? false,
      facts.canModifyGlobalFilterSettings ?? true,
      'canmodifyglobalfiltersettings',
    ),
    IsSortableEnabled: managed(
      facts.isSortableEnabled ?? false,
      facts.canModifyIsSortableSettings ?? true,
      'canmodifyissortablesettings',
    ),
    LinkedAttributeId: null,
    LogicalName: attribute,
    // Managed-layer columns lock their managed properties and report an empty AutoNumberFormat and null
    // FormulaDefinition; unmanaged columns keep them changeable.
    IsCustomizable: managed(facts.isCustomizable ?? true, !system, 'iscustomizable'),
    IsRenameable: managed(facts.isRenameable ?? true, !system, 'isrenameable'),
    IsValidForAdvancedFind: managed(
      facts.isValidForAdvancedFind ?? flag(mask, 'ValidForAdvancedFind'),
      facts.canModifySearchSettings ?? true,
      'canmodifysearchsettings',
    ),
    IsValidForForm: flag(mask, 'ValidForForm'),
    IsRequiredForForm: flag(mask, 'RequiredForForm'),
    IsValidForGrid: flag(mask, 'ValidForGrid'),
    // A primary key, and a managed-layer system-required column, cannot change its requirement level
    // (contactid and contact.statecode cannot; the statecode of a custom table can).
    RequiredLevel: managed(
      REQUIRED[facts.requiredLevel] ?? 0,
      facts.canModifyRequirementLevelSettings ??
        !(type === 'primarykey' || (system && facts.requiredLevel === 'systemrequired')),
      'canmodifyrequirementlevelsettings',
    ),
    CanModifyAdditionalSettings: managed(
      facts.canModifyAdditionalSettings ?? true,
      !system,
      'canmodifyadditionalsettings',
    ),
    SchemaName: facts.schemaName ?? attribute,
    ExternalName: null,
    IsLogical: facts.isLogical ?? false,
    IsDataSourceSecret: facts.isDataSourceSecret ?? false,
    InheritsFrom: null,
    CreatedOn: null,
    ModifiedOn: null,
    SourceType: calculable ? (facts.sourceType ?? 0) : null,
    AutoNumberFormat: facts.autoNumberFormat ?? (system ? '' : null),
    Settings: null,
    MetadataId: null,
    HasChanged: null,
    ExtensionData: {},
  };
  const formula = calculable
    ? { FormulaDefinition: system ? null : (facts.formulaDefinition ?? ''), SourceTypeMask: 0 }
    : {};
  const ime = IME[facts.imeMode] ?? 0;
  const format = String(facts.format ?? '').toLowerCase();
  const range = { MaxValue: facts.maxValue ?? null, MinValue: facts.minValue ?? null };
  // Virtual (17) also names file and image columns, which have no option set: only a multi-select column takes the
  // picklist shape.
  if (type === 'multiselectpicklist') return picklistAttributeMetadata(metadata, facts, formula, custom, lcid, system);
  switch (attributeType) {
    case 14:
      return stringAttributeMetadata(metadata, facts, formula, ime, format);
    case 7:
      return memoAttributeMetadata(metadata, facts, ime, format);
    case 5:
      return integerAttributeMetadata(metadata, formula, format, range);
    case 18:
      return Object.assign(metadata, range);
    case 3:
    case 4:
      return decimalAttributeMetadata(metadata, facts, formula, ime, range);
    case 8:
      return moneyAttributeMetadata(metadata, facts, formula, ime, range);
    case 2:
      return dateAttributeMetadata(metadata, field, facts, formula, ime, format);
    case 1:
    case 6:
    case 9:
      return lookupAttributeMetadata(metadata, field);
    case 0: {
      return booleanAttributeMetadata(metadata, facts, formula, custom, lcid, system);
    }
    case 11: {
      return picklistAttributeMetadata(metadata, facts, formula, custom, lcid, system);
    }
    case 12:
    case 13:
      return stateAttributeMetadata(metadata, facts, type, custom, lcid, system);
    default:
      return metadata;
  }
}
