// Web API definitions of unmanaged custom tables beyond what a Solution export or mapping states: the platform's
// provisioning defaults for table properties, the platform system columns every custom table gets, and the companion
// columns the platform adds for some column types. Values follow the EntityDefinitions and Attributes of unmanaged
// custom tables created through the Web API (December 2026). Explicit source facts win over every value here.

const DATE_RANGE = { MinSupportedValue: '1753-01-01T00:00:00Z', MaxSupportedValue: '9999-12-30T23:59:59Z' };
// Edm.Int64 limits; the JSON writer spells them exactly (dataverse-metadata.mjs primitiveJson).
const BIGINT_RANGE = { MaxValue: 2 ** 63, MinValue: -(2 ** 63) };

/** A BooleanManagedProperty. */
export const managed = (name, value, canBeChanged = true) => ({
  Value: value,
  CanBeChanged: canBeChanged,
  ManagedPropertyLogicalName: name,
});

// Managed attribute properties by property name: [logical name, default value]. A plain boolean or [value, canBeChanged]
// in the tables below becomes this BooleanManagedProperty (RequiredLevel keeps its level name as the value).
const ATTRIBUTE_MANAGED = {
  IsAuditEnabled: 'canmodifyauditsettings',
  IsGlobalFilterEnabled: 'canmodifyglobalfiltersettings',
  IsSortableEnabled: 'canmodifyissortablesettings',
  IsCustomizable: 'iscustomizable',
  IsRenameable: 'isrenameable',
  IsValidForAdvancedFind: 'canmodifysearchsettings',
  RequiredLevel: 'canmodifyrequirementlevelsettings',
  CanModifyAdditionalSettings: 'canmodifyadditionalsettings',
  CanChangeDateTimeBehavior: 'canmodifybehavior',
};

function expand(facts) {
  const out = {};
  for (const [key, value] of Object.entries(facts)) {
    const name = ATTRIBUTE_MANAGED[key];
    if (!name || (value !== null && typeof value === 'object' && !Array.isArray(value))) out[key] = value;
    else if (Array.isArray(value)) out[key] = managed(name, value[0], value[1]);
    else out[key] = managed(name, value, true);
  }
  return out;
}

// System column properties shared by every type, then the deltas of each attribute type.
const SYSTEM_BASE = {
  AttributeOf: null,
  DeprecatedVersion: null,
  IsCustomAttribute: false,
  IsPrimaryId: false,
  IsValidODataAttribute: true,
  IsPrimaryName: false,
  IsValidForCreate: false,
  IsValidForRead: true,
  IsValidForUpdate: false,
  CanBeSecuredForRead: false,
  CanBeSecuredForCreate: false,
  CanBeSecuredForUpdate: false,
  IsSecured: false,
  IsRetrievable: false,
  IsFilterable: false,
  IsSearchable: false,
  IsManaged: false,
  LinkedAttributeId: null,
  IsValidForForm: false,
  IsRequiredForForm: false,
  IsValidForGrid: false,
  ExternalName: null,
  IsLogical: false,
  IsDataSourceSecret: false,
  InheritsFrom: null,
  SourceType: 0,
  AutoNumberFormat: null,
  IsAuditEnabled: [false, false],
  IsGlobalFilterEnabled: false,
  IsSortableEnabled: false,
  IsCustomizable: true,
  IsRenameable: true,
  IsValidForAdvancedFind: false,
  RequiredLevel: 'None',
  CanModifyAdditionalSettings: true,
  Settings: [],
};
const STRING = {
  Format: 'Text',
  ImeMode: 'Auto',
  MaxLength: 100,
  YomiOf: null,
  IsLocalizable: false,
  DatabaseLength: 200,
  FormulaDefinition: '',
  SourceTypeMask: 0,
  FormatName: { Value: 'Text' },
};
const SYSTEM_TYPES = {
  Lookup: {
    IsValidForForm: true,
    IsValidForGrid: true,
    SourceType: null,
    Format: 'None',
    IsValidForAdvancedFind: true,
  },
  String: {
    IsValidODataAttribute: false,
    IsLogical: true,
    IsAuditEnabled: false,
    RequiredLevel: 'SystemRequired',
    ...STRING,
  },
  DateTime: {
    IsRetrievable: true,
    IsFilterable: true,
    IsValidForForm: true,
    IsValidForGrid: true,
    Format: 'DateAndTime',
    ImeMode: 'Inactive',
    ...DATE_RANGE,
    DateTimeBehavior: { Value: 'UserLocal' },
    CanChangeDateTimeBehavior: [false, false],
    FormulaDefinition: '',
    SourceTypeMask: 0,
    IsValidForAdvancedFind: true,
  },
  Integer: {
    IsValidForCreate: true,
    IsValidForUpdate: true,
    Format: 'None',
    MaxValue: 2147483647,
    MinValue: -1,
    FormulaDefinition: '',
    SourceTypeMask: 0,
  },
  BigInt: { IsRetrievable: true, SourceType: null, ...BIGINT_RANGE },
  Decimal: {
    IsValidForForm: true,
    IsValidForGrid: true,
    MaxValue: 100000000000,
    MinValue: 1e-10,
    Precision: 12,
    ImeMode: 'Disabled',
    FormulaDefinition: null,
    SourceTypeMask: 0,
    IsAuditEnabled: true,
    IsValidForAdvancedFind: true,
  },
  EntityName: {
    IsValidODataAttribute: false,
    IsValidForCreate: true,
    IsValidForUpdate: true,
    SourceType: null,
    IsAuditEnabled: true,
    RequiredLevel: 'SystemRequired',
    DefaultFormValue: null,
    IsEntityReferenceStored: true,
  },
  Virtual: { IsValidODataAttribute: false, IsLogical: true, SourceType: null, IsAuditEnabled: false },
  State: {
    IsValidForUpdate: true,
    IsFilterable: true,
    IsValidForForm: true,
    IsValidForGrid: true,
    SourceType: null,
    IsAuditEnabled: true,
    IsValidForAdvancedFind: true,
    RequiredLevel: 'SystemRequired',
    DefaultFormValue: null,
  },
  Status: {
    IsValidForCreate: true,
    IsValidForUpdate: true,
    IsValidForForm: true,
    IsValidForGrid: true,
    SourceType: null,
    IsAuditEnabled: true,
    IsValidForAdvancedFind: true,
    DefaultFormValue: null,
  },
  Uniqueidentifier: {
    IsPrimaryId: true,
    IsValidForCreate: true,
    IsRetrievable: true,
    IsFilterable: true,
    SourceType: null,
    IsValidForAdvancedFind: true,
    RequiredLevel: ['SystemRequired', false],
  },
};
SYSTEM_TYPES.Owner = SYSTEM_TYPES.Lookup;

const USER = 'user';
// The system columns of a custom table: [logical name ({id} is the primary key), type, SchemaName ({schema} is the
// table's), column number on a user-owned table, column number on an organization-owned table, display label,
// description ({label} is the table's display name), deltas]. Money columns bring the currency columns, whose column
// numbers follow the column that brought them.
const SYSTEM = [
  ['{id}', 'Uniqueidentifier', '{schema}Id', 1, 1, '{label}', 'Unique identifier for entity instances'],
  ['createdon', 'DateTime', 'CreatedOn', 2, 2, 'Created On', 'Date and time when the record was created.'],
  ['createdby', 'Lookup', 'CreatedBy', 3, 3, 'Created By', 'Unique identifier of the user who created the record.'],
  ['modifiedon', 'DateTime', 'ModifiedOn', 4, 4, 'Modified On', 'Date and time when the record was modified.'],
  ['modifiedby', 'Lookup', 'ModifiedBy', 5, 5, 'Modified By', 'Unique identifier of the user who modified the record.'],
  [
    'createdonbehalfby',
    'Lookup',
    'CreatedOnBehalfBy',
    6,
    6,
    'Created By (Delegate)',
    'Unique identifier of the delegate user who created the record.',
  ],
  [
    'modifiedonbehalfby',
    'Lookup',
    'ModifiedOnBehalfBy',
    7,
    7,
    'Modified By (Delegate)',
    'Unique identifier of the delegate user who modified the record.',
  ],
  ['createdbyname', 'String', 'CreatedByName', 8, 8, null, null, { AttributeOf: 'createdby', RequiredLevel: 'None' }],
  [
    'createdbyyominame',
    'String',
    'CreatedByYomiName',
    9,
    9,
    null,
    null,
    { AttributeOf: 'createdby', YomiOf: 'createdbyname' },
  ],
  [
    'createdonbehalfbyname',
    'String',
    'CreatedOnBehalfByName',
    10,
    10,
    null,
    null,
    { AttributeOf: 'createdonbehalfby', RequiredLevel: 'None' },
  ],
  [
    'createdonbehalfbyyominame',
    'String',
    'CreatedOnBehalfByYomiName',
    11,
    11,
    null,
    null,
    { AttributeOf: 'createdonbehalfby', YomiOf: 'createdonbehalfbyname' },
  ],
  [
    'modifiedbyname',
    'String',
    'ModifiedByName',
    12,
    12,
    null,
    null,
    { AttributeOf: 'modifiedby', RequiredLevel: 'None' },
  ],
  [
    'modifiedbyyominame',
    'String',
    'ModifiedByYomiName',
    13,
    13,
    null,
    null,
    { AttributeOf: 'modifiedby', YomiOf: 'modifiedbyname' },
  ],
  [
    'modifiedonbehalfbyname',
    'String',
    'ModifiedOnBehalfByName',
    14,
    14,
    null,
    null,
    { AttributeOf: 'modifiedonbehalfby', RequiredLevel: 'None' },
  ],
  [
    'modifiedonbehalfbyyominame',
    'String',
    'ModifiedOnBehalfByYomiName',
    15,
    15,
    null,
    null,
    { AttributeOf: 'modifiedonbehalfby', YomiOf: 'modifiedonbehalfbyname' },
  ],
  [
    'ownerid',
    'Owner',
    'OwnerId',
    16,
    null,
    'Owner',
    'Owner Id',
    {
      IsValidForCreate: true,
      IsValidForUpdate: true,
      IsFilterable: true,
      IsRequiredForForm: true,
      IsAuditEnabled: true,
      RequiredLevel: 'SystemRequired',
    },
  ],
  ['owneridtype', 'EntityName', 'OwnerIdType', 17, null, null, 'Owner Id Type', { AttributeOf: 'ownerid' }],
  ['owneridname', 'String', 'OwnerIdName', 18, null, null, 'Name of the owner', { AttributeOf: 'ownerid' }],
  [
    'owneridyominame',
    'String',
    'OwnerIdYomiName',
    19,
    null,
    null,
    'Yomi name of the owner',
    { AttributeOf: 'ownerid', YomiOf: 'owneridname' },
  ],
  [
    'owningbusinessunit',
    'Lookup',
    'OwningBusinessUnit',
    21,
    null,
    'Owning Business Unit',
    'Unique identifier for the business unit that owns the record',
    { IsFilterable: true, IsAuditEnabled: true },
  ],
  [
    'owninguser',
    'Lookup',
    'OwningUser',
    22,
    null,
    'Owning User',
    'Unique identifier for the user that owns the record.',
    { IsValidForForm: false, IsValidForGrid: false, IsLogical: true, IsValidForAdvancedFind: false },
  ],
  [
    'owningteam',
    'Lookup',
    'OwningTeam',
    23,
    null,
    'Owning Team',
    'Unique identifier for the team that owns the record.',
    { IsValidForForm: false, IsValidForGrid: false, IsLogical: true, IsValidForAdvancedFind: false },
  ],
  [
    'owningbusinessunitname',
    'String',
    'OwningBusinessUnitName',
    24,
    null,
    null,
    null,
    { AttributeOf: 'owningbusinessunit', IsAuditEnabled: true },
  ],
  [
    'organizationid',
    'Lookup',
    'OrganizationId',
    null,
    16,
    'Organization Id',
    'Unique identifier for the organization',
    { IsValidForForm: false, IsValidForGrid: false, IsAuditEnabled: true, IsValidForAdvancedFind: false },
  ],
  [
    'organizationidname',
    'String',
    'OrganizationIdName',
    null,
    17,
    null,
    null,
    { AttributeOf: 'organizationid', IsAuditEnabled: true },
  ],
  ['statecode', 'State', 'statecode', 25, 18, 'Status', 'Status of the {label}'],
  ['statecodename', 'Virtual', 'statecodeName', 26, 19, null, null, { AttributeOf: 'statecode' }],
  ['statuscode', 'Status', 'statuscode', 27, 20, 'Status Reason', 'Reason for the status of the {label}'],
  ['statuscodename', 'Virtual', 'statuscodeName', 28, 21, null, null, { AttributeOf: 'statuscode' }],
  ['versionnumber', 'BigInt', 'VersionNumber', 29, 22, 'Version Number', 'Version Number'],
  [
    'importsequencenumber',
    'Integer',
    'ImportSequenceNumber',
    30,
    23,
    'Import Sequence Number',
    'Sequence number of the import that created this record.',
    { IsValidForUpdate: false, MinValue: -2147483648, IsAuditEnabled: true, IsValidForAdvancedFind: true },
  ],
  [
    'overriddencreatedon',
    'DateTime',
    'OverriddenCreatedOn',
    31,
    24,
    'Record Created On',
    'Date and time that the record was migrated.',
    {
      IsValidForCreate: true,
      IsRetrievable: false,
      IsFilterable: false,
      IsValidForForm: false,
      Format: 'DateOnly',
      IsAuditEnabled: true,
    },
  ],
  [
    'timezoneruleversionnumber',
    'Integer',
    'TimeZoneRuleVersionNumber',
    32,
    25,
    'Time Zone Rule Version Number',
    'For internal use only.',
  ],
  [
    'utcconversiontimezonecode',
    'Integer',
    'UTCConversionTimeZoneCode',
    33,
    26,
    'UTC Conversion Time Zone Code',
    'Time zone code that was in use when the record was created.',
  ],
  [
    'transactioncurrencyid',
    'Lookup',
    'TransactionCurrencyId',
    null,
    null,
    'Currency',
    'Unique identifier of the currency associated with the entity.',
    { IsValidForCreate: true, IsValidForUpdate: true, IsAuditEnabled: true },
  ],
  [
    'transactioncurrencyidname',
    'String',
    'TransactionCurrencyIdName',
    null,
    null,
    null,
    null,
    { AttributeOf: 'transactioncurrencyid', IsAuditEnabled: true, RequiredLevel: 'None' },
  ],
  [
    'exchangerate',
    'Decimal',
    'ExchangeRate',
    null,
    null,
    'Exchange Rate',
    'Exchange rate for the currency associated with the entity with respect to the base currency.',
  ],
];
// The platform's own columns of a standard table, as hosted list answers and definitions recorded them (2026-12-24, three
// equal reads): column number and whether forms and grids take the column. The other columns are not recorded.
const RECORDED_COLUMNS = {
  account: { accountid: [1, false], name: [22, true], emailaddress1: [35, true] },
  contact: {
    contactid: [1, false],
    accountid: [14, false, { IsLogical: true }],
    jobtitle: [18, true],
    fullname: [26, true],
    emailaddress1: [42, true],
    statecode: [76, true],
    statuscode: [78, true],
  },
};
/** The recorded creation facts of a platform column of a standard table, or null. */
export function recordedColumn(logical, name) {
  const [ColumnNumber, shown, more] = RECORDED_COLUMNS[logical]?.[name] ?? [];
  if (ColumnNumber === undefined) return null;
  return {
    ColumnNumber,
    CreatedOn: '1900-01-01T00:00:00Z',
    ModifiedOn: '1900-01-01T00:00:00Z',
    IntroducedVersion: '5.0.0.0', // NOSONAR: a solution version, not an address
    IsValidForForm: shown,
    IsValidForGrid: shown,
    ...more,
  };
}
const SYSTEM_BY_NAME = new Map(SYSTEM.map((row) => [row[0], row]));
/** The highest column number of a custom table's system columns: 'user' (or UserOwned) or organization ownership. */
export const lastSystemColumnNumber = (ownership) => {
  const user = ownership === USER || ownership === 'UserOwned';
  return Math.max(...SYSTEM.map((row) => (user ? row[3] : row[4]) ?? 0));
};

const fill = (text, table) =>
  text == null ? null : text.replaceAll('{schema}', table.schemaName).replaceAll('{label}', table.label ?? '');

/**
 * The platform definition of a system column of a custom table (null for another column): its properties, with
 * DisplayName and Description as label text (null for none) and the column number of the table's ownership.
 * table: { idColumn, schemaName, label, ownership: 'user' | 'org' }.
 */
export function systemColumn(name, table) {
  const row = SYSTEM_BY_NAME.get(name === table.idColumn ? '{id}' : name);
  if (!row) return null;
  const [, type, schemaName, userNumber, orgNumber, display, description, deltas = {}] = row;
  return {
    type,
    labels: { DisplayName: fill(display, table), Description: fill(description, table) },
    columnNumber: table.ownership === USER ? userNumber : orgNumber,
    facts: expand({ ...SYSTEM_BASE, ...SYSTEM_TYPES[type], ...deltas, SchemaName: fill(schemaName, table) }),
  };
}

// File and image companions: locked to the column that owns them.
const LOCKED = {
  IsAuditEnabled: [false, false],
  IsCustomizable: [false, true],
  IsRenameable: [false, true],
  IsValidForAdvancedFind: [false, false],
  RequiredLevel: ['None', false],
  CanModifyAdditionalSettings: [false, true],
};
const LOCKED_TEXT = { ...STRING, ImeMode: 'Disabled', DatabaseLength: 400, FormulaDefinition: null };

const isType = (attribute, stem) => attribute?.['@odata.type'] === `#Microsoft.Dynamics.CRM.${stem}AttributeMetadata`;
const CHOICE_STEMS = ['Boolean', 'Picklist', 'MultiSelectPicklist', 'State', 'Status'];

/**
 * The definition of a platform companion column, derived from the column it belongs to: the name of a choice or lookup
 * (<column>name, <column>yominame), a file's name (<column>_name), an image's id, URL and timestamp (<column>id,
 * <column>_url, <column>_timestamp). Null for another column. column(name) answers a column of the same table;
 * targetNameLength(lookup) the MaxLength of the lookup target's primary name.
 */
export function companionColumn(name, column, { targetNameLength = () => null } = {}) {
  const owned = (suffix) => (name.endsWith(suffix) ? column(name.slice(0, -suffix.length)) : null);
  const own = (parent, facts) => ({
    ...SYSTEM_BASE,
    IsCustomAttribute: parent.IsCustomAttribute,
    AttributeOf: parent.LogicalName,
    ...facts,
  });
  const choice = owned('name');
  if (choice && CHOICE_STEMS.some((stem) => isType(choice, stem)))
    return companion('Virtual', own(choice, { ...SYSTEM_TYPES.Virtual, SchemaName: `${choice.SchemaName}Name` }));
  const lookup = owned('yominame') ?? owned('name');
  if (lookup && isType(lookup, 'Lookup')) {
    const length = targetNameLength(lookup) ?? STRING.MaxLength;
    const yomi = name.endsWith('yominame');
    return companion(
      'String',
      own(lookup, {
        ...SYSTEM_TYPES.String,
        SchemaName: `${lookup.SchemaName}${yomi ? 'YomiName' : 'Name'}`,
        MaxLength: length,
        DatabaseLength: 2 * length,
        YomiOf: yomi ? `${lookup.LogicalName}name` : null,
        IsAuditEnabled: lookup.IsAuditEnabled?.Value ?? false,
        RequiredLevel: 'None',
      }),
    );
  }
  const file = owned('_name');
  if (isType(file, 'File'))
    return companion(
      'String',
      own(file, {
        ...SYSTEM_TYPES.String,
        ...LOCKED_TEXT,
        ...LOCKED,
        MaxLength: 200,
        IsValidODataAttribute: true,
        SchemaName: `${file.SchemaName}_Name`,
      }),
    );
  const image = owned('id');
  if (isType(image, 'Image'))
    return companion('Uniqueidentifier', {
      ...own(image, { ...SYSTEM_TYPES.Virtual, ...LOCKED }),
      AttributeOf: null,
      IsLogical: false,
      IsValidODataAttribute: true,
      SchemaName: `${image.SchemaName}Id`,
    });
  const url = owned('_url');
  if (isType(url, 'Image'))
    return companion(
      'String',
      own(url, {
        ...SYSTEM_TYPES.String,
        ...LOCKED_TEXT,
        ...LOCKED,
        AttributeOf: `${url.LogicalName}id`,
        IsValidODataAttribute: true,
        MaxLength: 200,
        Format: 'Url',
        FormatName: { Value: 'Url' },
        SchemaName: `${url.SchemaName}_URL`,
      }),
    );
  const stamp = owned('_timestamp');
  if (isType(stamp, 'Image'))
    return companion(
      'BigInt',
      own(stamp, {
        ...SYSTEM_TYPES.Virtual,
        ...BIGINT_RANGE,
        ...LOCKED,
        AttributeOf: `${stamp.LogicalName}id`,
        IsValidODataAttribute: true,
        SchemaName: `${stamp.SchemaName}_Timestamp`,
      }),
    );
  return null;
}

const companion = (type, facts) => ({ type, labels: { DisplayName: null, Description: null }, facts: expand(facts) });

// Custom column properties a Solution export does not carry, by the type that declares them.
export const CUSTOM_COLUMN_DEFAULTS = {
  AttributeMetadata: expand({
    DeprecatedVersion: null,
    CanBeSecuredForRead: false,
    CanBeSecuredForCreate: false,
    CanBeSecuredForUpdate: false,
    LinkedAttributeId: null,
    IsValidForForm: true,
    IsRequiredForForm: false,
    IsValidForGrid: true,
    ExternalName: null,
    IsDataSourceSecret: false,
    InheritsFrom: null,
    IsRetrievable: false,
    IsFilterable: false,
    IsSearchable: false,
    SourceType: null,
    AutoNumberFormat: null,
    Settings: [],
  }),
  StringAttributeMetadata: { FormulaDefinition: '', SourceTypeMask: 0 },
  MemoAttributeMetadata: { FormulaDefinition: '', SourceTypeMask: 0 },
  DateTimeAttributeMetadata: DATE_RANGE,
  BigIntAttributeMetadata: BIGINT_RANGE,
  ImageAttributeMetadata: { MaxHeight: 144, MaxWidth: 144 },
  EnumAttributeMetadata: { DefaultFormValue: null },
  PicklistAttributeMetadata: { ParentPicklistLogicalName: null, ChildPicklistLogicalNames: [] },
};

/** File and image columns: secured, on forms and grids, and only as searchable as the export says. */
export const MEDIA_COLUMN = expand({
  CanBeSecuredForRead: true,
  CanBeSecuredForCreate: true,
  CanBeSecuredForUpdate: true,
  IsValidForForm: true,
  IsValidForGrid: true,
  SourceType: null,
  IsValidForAdvancedFind: false,
});

/** The base-currency companion of a money column (<column>_base). */
export const BASE_CURRENCY = {
  CanBeSecuredForRead: false,
  CanBeSecuredForCreate: false,
  CanBeSecuredForUpdate: false,
  FormulaDefinition: null,
  IsBaseCurrency: true,
};

// Table properties of a custom table created through the Web API that its Solution export does not carry.
export const CUSTOM_TABLE_DEFAULTS = {
  ActivityTypeMask: 0,
  AutoRouteToOwnerQueue: false,
  CanTriggerWorkflow: true,
  EntityHelpUrlEnabled: false,
  EntityHelpUrl: null,
  IsDocumentManagementEnabled: false,
  IsOneNoteIntegrationEnabled: false,
  IsInteractionCentricEnabled: false,
  IsKnowledgeManagementEnabled: false,
  IsSLAEnabled: false,
  IsBPFEntity: false,
  IsDocumentRecommendationsEnabled: false,
  IsMSTeamsIntegrationEnabled: false,
  SettingOf: null,
  AutoCreateAccessTeams: false,
  IsActivityParty: false,
  IsRetrieveAuditEnabled: false,
  IsRetrieveMultipleAuditEnabled: false,
  IsArchivalEnabled: false,
  IsRetentionEnabled: false,
  CanChangeClusterMode: true,
  AutoReplicateClusterRecords: false,
  DefaultToLocalPartition: false,
  IsAvailableOffline: false,
  IsChildEntity: false,
  IsAIRUpdated: false,
  IconLargeName: null,
  IconMediumName: null,
  IconSmallName: null,
  IconVectorName: null,
  IsBusinessProcessEnabled: false,
  SyncToExternalSearchIndex: false,
  IsImportable: true,
  IsEnabledForCharts: true,
  IsEnabledForTrace: false,
  DaysSinceRecordLastModified: 0,
  MobileOfflineFilters: '',
  IsReadingPaneEnabled: true,
  IsQuickCreateEnabled: false,
  PrimaryImageAttribute: null,
  RecurrenceBaseEntityLogicalName: null,
  IsStateModelAware: true,
  EnforceStateTransitions: false,
  ExternalName: null,
  EntityColor: null,
  PrimaryKey: [],
  ExternalCollectionName: null,
  IsEnabledForExternalChannels: false,
  UsesBusinessDataLabelTable: false,
  IsLogicalEntity: false,
  HasNotes: false,
  HasActivities: false,
  HasFeedback: false,
  IsSolutionAware: false,
  HasEmailAddresses: false,
  OwnerId: null,
  OwnerIdType: 8,
  OwningBusinessUnit: null,
  IsValidForQueue: managed('canmodifyqueuesettings', false),
  IsConnectionsEnabled: managed('canmodifyconnectionsettings', false),
  IsRenameable: managed('isrenameable', true),
  IsMappable: managed('ismappable', true, false),
  IsDuplicateDetectionEnabled: managed('canmodifyduplicatedetectionsettings', false),
  CanCreateAttributes: managed('cancreateattributes', true, false),
  CanCreateForms: managed('cancreateforms', true),
  CanCreateViews: managed('cancreateviews', true),
  CanCreateCharts: managed('cancreatecharts', true),
  CanBeRelatedEntityInRelationship: managed('canberelatedentityinrelationship', true),
  CanBePrimaryEntityInRelationship: managed('canbeprimaryentityinrelationship', true),
  CanBeInManyToMany: managed('canbeinmanytomany', true),
  CanBeInCustomEntityAssociation: managed('canbeincustomentityassociation', true),
  CanEnableSyncToExternalSearchIndex: managed('canenablesynctoexternalsearchindex', true),
  CanModifyAdditionalSettings: managed('canmodifyadditionalsettings', true),
  CanChangeHierarchicalRelationship: managed('canchangehierarchicalrelationship', true),
  CanChangeTrackingBeEnabled: managed('canchangetrackingbeenabled', true),
  IsMailMergeEnabled: managed('canmodifymailmergesettings', false),
  IsVisibleInMobile: managed('canmodifymobilevisibility', false),
  IsVisibleInMobileClient: managed('canmodifymobileclientvisibility', false),
  IsReadOnlyInMobileClient: managed('canmodifymobileclientreadonly', false),
  IsOfflineInMobileClient: managed('canmodifymobileclientoffline', false),
  Settings: [],
};

/** The collection SchemaName: the table SchemaName with the collection's suffix (LogicalCollectionName lowercased). */
export function collectionSchemaName(schemaName, logical, logicalCollectionName) {
  const collection = String(logicalCollectionName ?? '');
  return collection.startsWith(logical) ? schemaName + collection.slice(logical.length) : collection;
}
