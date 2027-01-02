// Metadata-only platform relationships of ordinary source-defined custom tables (back-references and platform lookups).
// Never install these declarations in DataStore relationships or the CRUD/cascade graph.
// Names and lookup columns follow the pinned standard relationship catalogue.
const REFERENCES = [
  ['SyncErrors', 'syncerror', 'regardingobjectid', 'Cascade'],
  ['AsyncOperations', 'asyncoperation', 'regardingobjectid', 'NoCascade'],
  ['MailboxTrackingFolders', 'mailboxtrackingfolder', 'regardingobjectid', 'Cascade'],
  ['UserEntityInstanceDatas', 'userentityinstancedata', 'objectid', 'Cascade'],
  ['ProcessSession', 'processsession', 'regardingobjectid', 'NoCascade'],
  ['BulkDeleteFailures', 'bulkdeletefailure', 'regardingobjectid', 'Cascade', false],
  ['PrincipalObjectAttributeAccesses', 'principalobjectattributeaccess', 'objectid', 'Cascade', false],
];
// The tables behind those relationships that the standard catalogue does not describe: a direct read finds no row in them.
const PLATFORM_TABLES = {
  // Its name column is read in an expansion (live cov-odata-query expand.limit.fifteen: <table>_SyncErrors($select=name)).
  syncerror: {
    entitySet: 'syncerrors',
    idColumn: 'syncerrorid',
    platformFields: { name: { dataverseType: 'nvarchar' } },
  },
  userentityinstancedata: { entitySet: 'userentityinstancedataset', idColumn: 'userentityinstancedataid' },
  fileattachment: { entitySet: 'fileattachments', idColumn: 'fileattachmentid' },
  imagedescriptor: { entitySet: 'imagedescriptors', idColumn: 'imagedescriptorid' },
};
/** The mapping of a platform table no Solution and no catalogue has, by its logical name; null for any other. */
export const platformTable = (logical) =>
  Object.hasOwn(PLATFORM_TABLES, logical)
    ? {
        logicalName: logical,
        ...PLATFORM_TABLES[logical],
        relationships: {},
        metadataAttributes: 'declared',
        tableType: 'Standard',
      }
    : null;
const typeOf = (field) =>
  String(field?.columnMetadata?.type ?? field?.dataverseType ?? field?.type ?? '').toLowerCase();

// A table the metadata Web API created in this simulation (dataverse-metadata-tables.mjs createTable).
export const createdThroughWebApi = (source) =>
  source.m?.dataverseOnly === true && source.m?.dataverseMetadata?.createdByMetadataApi === true;

// An ordinary custom table of a Solution export, or one created through the metadata Web API, whatever its ownership (user-
// and organization-owned tables both carry the platform relationships; live cov6-operations 1797653526063
// r6-second-parental-relationship-conflict.children lists them for a created user-owned table).
function ordinaryCustom(source) {
  const tableType =
    source.s?.tableType ??
    source.m?.tableType ??
    source.m?.dataverseMetadata?.TableType ??
    source.def?.tableType ??
    'Standard';
  return Boolean(
    (source.s || createdThroughWebApi(source)) &&
    !source.def &&
    /^[a-z0-9]+_/.test(source.logical) &&
    source.s?.isCustomEntity !== false &&
    !source.isVirtual &&
    !(source.isVirtual == null && tableType === 'Virtual') &&
    tableType !== 'Elastic' &&
    !source.s?.isIntersect &&
    !source.m?.intersect &&
    !(source.s?.isActivity ?? source.m?.dataverseMetadata?.IsActivity),
  );
}

// A table whose duplicate detection support is off (the export's IsDuplicateCheckSupported, as the mapping's
// IsDuplicateDetectionEnabled) has no duplicate-record relationships; unknown support keeps them.
function duplicateCheckOff(source) {
  const flag = source.m?.dataverseMetadata?.IsDuplicateDetectionEnabled;
  const enabled = flag !== null && typeof flag === 'object' ? flag.Value : flag;
  // A table created without naming it has it off: its rows link no duplicate records (recorded 2027-01-01, two runs).
  return enabled === false || (enabled == null && createdThroughWebApi(source));
}

/** Missing records in the normalized metadata relationship format. Source SchemaNames remain authoritative. */
export function implicitRelationships(source, { existing = [] } = {}) {
  if (!ordinaryCustom(source)) return [];
  const templates = [...REFERENCES];
  if (Object.values(source.fields ?? {}).some((field) => typeOf(field) === 'file'))
    templates.push(['FileAttachments', 'fileattachment', 'objectid', 'Cascade', true, '1.0.0.0', 2]); // NOSONAR: version string or loopback address, not a network target
  // Enabling duplicate detection later controls execution, not whether the platform back-reference schema exists.
  if (!duplicateCheckOff(source))
    templates.push(
      ['DuplicateMatchingRecord', 'duplicaterecord', 'duplicaterecordid', 'Cascade', true, '1.0'],
      ['DuplicateBaseRecord', 'duplicaterecord', 'baserecordid', 'Cascade', true, '1.0'],
    );
  const names = new Set(existing.map((name) => String(name).toLowerCase()));
  return templates
    .map(
      ([suffix, entity, attribute, deletion, advancedFind = true, version = '1.0.0.0', behavior = 0]) => /* NOSONAR */ {
        const name = `${source.logical}_${suffix}`;
        return {
          type: '1:N',
          schemaName: name,
          referencedEntity: source.logical,
          referencedAttribute: source.idColumn,
          referencingEntity: entity,
          referencingAttribute: attribute,
          referencedNav: name,
          referencingNav: `${attribute}_${source.logical}`,
          relationshipBehavior: behavior,
          cascade: { delete: deletion },
          isCustomRelationship: false,
          isValidForAdvancedFind: advancedFind,
          introducedVersion: version,
        };
      },
    )
    .filter((relationship) => !names.has(relationship.schemaName.toLowerCase()));
}

/**
 * The navigations those relationships and the image columns of a table give a direct read, in the platform's order, with
 * the mapping's relationship members: { name: relationship }.
 */
export function platformNavigations(source, images = []) {
  const navigations = implicitRelationships(source).map((rel) => [
    rel.referencedNav,
    {
      entity: rel.referencingEntity,
      from: rel.referencedAttribute,
      to: rel.referencingAttribute,
      many: true,
      platform: true,
    },
  ]);
  if (!ordinaryCustom(source)) return {};
  const descriptors = images.map((column) => [
    `${column}id_imagedescriptor`,
    { entity: 'imagedescriptor', from: `${column}id`, to: 'imagedescriptorid', many: false, platform: true },
  ]);
  const at = navigations.findIndex(([, rel]) => rel.entity === 'duplicaterecord');
  navigations.splice(at < 0 ? navigations.length : at, 0, ...descriptors);
  return Object.fromEntries(navigations);
}

// The platform lookups of an ordinary custom table (its many-to-one side): [column, SchemaName ({t} is the table),
// referenced table and column, delete/archive cascade, valid for Advanced Find].
const LOOKUPS = [
  ['createdby', 'lk_{t}_createdby', 'systemuser', 'systemuserid'],
  ['createdonbehalfby', 'lk_{t}_createdonbehalfby', 'systemuser', 'systemuserid'],
  ['modifiedby', 'lk_{t}_modifiedby', 'systemuser', 'systemuserid'],
  ['modifiedonbehalfby', 'lk_{t}_modifiedonbehalfby', 'systemuser', 'systemuserid'],
  ['owninguser', 'user_{t}', 'systemuser', 'systemuserid'],
  ['owningteam', 'team_{t}', 'team', 'teamid'],
  ['ownerid', 'owner_{t}', 'owner', 'ownerid'],
  ['owningbusinessunit', 'business_unit_{t}', 'businessunit', 'businessunitid', 'Restrict', false],
  ['organizationid', 'organization_{t}', 'organization', 'organizationid', 'NoCascade', false],
  ['transactioncurrencyid', 'TransactionCurrency_{t}', 'transactioncurrency', 'transactioncurrencyid', 'Restrict'],
];

export const PLATFORM_LOOKUPS = LOOKUPS.map(([name]) => name);
/** The many-to-one navigation a platform column of a table gives a direct read, with the mapping's relationship members. */
export function platformLookup(column) {
  const lookup = LOOKUPS.find(([name]) => name === column);
  if (!lookup) return null;
  const [, , entity, key] = lookup;
  // Both owner columns read the stored owner: its table decides which of them has a value.
  if (column === 'owninguser' || column === 'owningteam')
    return { entity, from: 'ownerid', to: key, many: false, secured: false };
  if (column === 'ownerid')
    return { entity: 'systemuser', from: 'ownerid', to: 'systemuserid', many: false, secured: false, principal: true };
  return { entity, from: column, to: key, many: false, secured: false };
}

/**
 * The platform relationships an ordinary custom table references through its platform columns, its file columns
 * (FileAttachment_<table>_<column>) and its image columns (ImageDescriptor_<table>_<column>), in the platform's order:
 * the fixed lookups first, then those of file and image columns. columns: the table's column logical names by type.
 */
export function implicitLookupRelationships(source, { columns = [], files = [], images = [], existing = [] } = {}) {
  if (!ordinaryCustom(source)) return [];
  const names = new Set(existing.map((name) => String(name).toLowerCase()));
  const present = new Set(columns);
  const record = (schemaName, entity, attribute, column, extra = {}) => ({
    type: '1:N',
    schemaName,
    referencedEntity: entity,
    referencedAttribute: attribute,
    referencingEntity: source.logical,
    referencingAttribute: column,
    referencedNav: schemaName,
    referencingNav: column,
    relationshipBehavior: 0,
    isCustomRelationship: false,
    isValidForAdvancedFind: true,
    introducedVersion: '1.0.0.0', // NOSONAR: version string, not a network target
    cascade: { delete: 'NoCascade' },
    ...extra,
  });
  const out = LOOKUPS.filter(([column]) => present.has(column)).map(
    ([column, pattern, entity, attribute, deletion = 'NoCascade', advancedFind = true]) =>
      record(pattern.replace('{t}', source.logical), entity, attribute, column, {
        isValidForAdvancedFind: advancedFind,
        cascade: { delete: deletion, archive: deletion },
      }),
  );
  for (const column of files)
    out.push(
      record(`FileAttachment_${source.logical}_${column}`, 'fileattachment', 'fileattachmentid', column, {
        isCustomRelationship: true,
        isValidForAdvancedFind: false,
        isCustomizable: false,
        cascade: { delete: 'RemoveLink', archive: 'RemoveLink' },
      }),
    );
  for (const column of images)
    out.push(
      record(`ImageDescriptor_${source.logical}_${column}`, 'imagedescriptor', 'imagedescriptorid', `${column}id`, {
        referencingNav: `${column}id_imagedescriptor`,
        isValidForAdvancedFind: false,
        isCustomizable: false,
      }),
    );
  return out.filter((relationship) => !names.has(relationship.schemaName.toLowerCase()));
}
